package com.chatbot.android

import android.content.Context
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.chatbot.android.data.AndroidKeystoreCipher
import com.chatbot.android.data.AttachmentHelper
import com.chatbot.android.data.ApiException
import com.chatbot.android.data.AuthInterceptor
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.OkHttpChatApiClient
import com.chatbot.android.data.ServerConfig
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.normalizeServerUrl
import com.chatbot.android.data.serverConfigDataStore
import com.chatbot.android.data.cache.NoOpSessionCache
import com.chatbot.android.data.cache.RoomSessionCache
import com.chatbot.android.data.cache.SessionCache
import com.chatbot.android.data.cache.SessionCacheDatabase
import com.chatbot.android.domain.ChatSessionController
import com.chatbot.android.ui.theme.ThemeMode
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

/** 冷启动与登录流程的三个顶层界面状态。 */
sealed interface AuthGateState {
    /** 正在读取本地配置并探测服务器。 */
    data object Checking : AuthGateState

    /** 需要用户填写服务器地址或口令。 */
    data class SetupLogin(
        val initialUrl: String,
        val needsPassword: Boolean,
        val notice: String? = null,
    ) : AuthGateState

    /** 已连接且通过鉴权，可以进入聊天页。 */
    data object Ready : AuthGateState
}

/** 「连接」按钮的探测结果。 */
sealed interface ProbeResult {
    /** 不需要口令，已经直接进入聊天页。 */
    data object Ready : ProbeResult

    /** 服务器需要口令，界面展开密码输入。 */
    data class NeedsPassword(val baseUrl: String) : ProbeResult

    /** 地址无效或服务器不可达。 */
    data class Error(val message: String) : ProbeResult
}

/** 口令登录结果。 */
sealed interface LoginResult {
    data object Success : LoginResult

    data class WrongPassword(val message: String) : LoginResult

    data class Error(val message: String) : LoginResult
}

/**
 * 鉴权状态机。只依赖 [ChatApi]、[ServerConfigStore] 与注入的协程作用域，不碰 Android
 * SDK，因此冷启动、401 与登出迁移都能在纯 JVM 单测里覆盖。
 *
 * 口令与令牌只在内存和请求体/请求头里出现，任何提示文案都不包含它们。
 */
class AppCoordinator(
    private val configStore: ServerConfigStore,
    private val api: ChatApi,
    private val scope: CoroutineScope,
    private val onAuthenticated: (offlineHint: Boolean) -> Unit = {},
    private val onSessionReset: () -> Unit = {},
    private val cache: SessionCache = NoOpSessionCache,
) {
    private val _gate = MutableStateFlow<AuthGateState>(AuthGateState.Checking)
    val gate: StateFlow<AuthGateState> = _gate.asStateFlow()

    /** 并发的多个 401 只处理一次，避免重复清登录态、重复跳转。 */
    private val unauthorizedHandled = AtomicBoolean(false)

    /** 冷启动：读本地配置，有地址就探测一次；失败时留在登录页并给出温和提示。 */
    fun bootstrap() {
        scope.launch {
            _gate.value = AuthGateState.Checking
            try {
                configStore.load()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // 本地配置损坏时不要把界面卡在加载页，退回地址输入。
                _gate.value = AuthGateState.SetupLogin(initialUrl = "", needsPassword = false)
                return@launch
            }
            val baseUrl = configStore.current.baseUrl
            if (baseUrl == null) {
                _gate.value = AuthGateState.SetupLogin(initialUrl = "", needsPassword = false)
                return@launch
            }
            val status = try {
                api.getStatus()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // 断网但本地有登录态或会话缓存时直接进聊天页，先看缓存再等联网同步。
                if (e is ApiException.Network && hasLocalData()) {
                    enterReady(offlineHint = true)
                    return@launch
                }
                _gate.value = AuthGateState.SetupLogin(
                    initialUrl = baseUrl,
                    needsPassword = false,
                    notice = STARTUP_NOTICE,
                )
                return@launch
            }
            if (!status.authRequired || status.loggedIn) {
                enterReady()
            } else {
                // 服务器说当前令牌已失效：令牌和缓存都属于上一个人，一起清掉再要求口令。
                clearTokenAndCacheQuietly()
                _gate.value = AuthGateState.SetupLogin(
                    initialUrl = baseUrl,
                    needsPassword = true,
                )
            }
        }
    }

    /** 探测用户输入的地址；成功时保存地址，并按是否需要口令决定下一步。 */
    suspend fun probeServer(rawUrl: String): ProbeResult {
        val normalized = normalizeServerUrl(rawUrl)
            ?: return ProbeResult.Error("请输入有效的服务器地址")
        if (configStore.current.baseUrl != normalized) {
            // 不要把旧服务器的令牌或会话缓存带给另一个地址。
            clearTokenQuietly()
            clearCacheQuietly()
        }
        val status = try {
            api.getStatus(normalized)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return ProbeResult.Error(probeMessage(e))
        }
        configStore.setServerUrl(normalized)
        return if (!status.authRequired || status.loggedIn) {
            enterReady()
            ProbeResult.Ready
        } else {
            // 同一个服务器上令牌已失效：令牌和缓存一起清掉，离线冷启动不会再进入旧会话。
            clearTokenAndCacheQuietly()
            ProbeResult.NeedsPassword(normalized)
        }
    }

    /** 口令登录并加密保存令牌；成功后直接进入聊天页。 */
    suspend fun loginWithPassword(rawUrl: String, password: String): LoginResult {
        val normalized = normalizeServerUrl(rawUrl)
            ?: return LoginResult.Error("请输入有效的服务器地址")
        if (password.isBlank()) {
            return LoginResult.Error("请输入口令")
        }
        return try {
            val response = api.login(password, normalized)
            val token = response.token?.takeIf { it.isNotBlank() }
                ?: return LoginResult.Error("服务器没有返回登录凭证")
            // 登录成功可能是换了一个人：上一个人的会话缓存不能带进聊天页。
            clearCacheQuietly()
            configStore.setServerUrl(normalized)
            configStore.setToken(token, response.expiresAt)
            enterReady()
            LoginResult.Success
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException.Unauthorized) {
            LoginResult.WrongPassword("口令错误，请重试")
        } catch (e: ApiException.RateLimited) {
            LoginResult.Error("失败次数过多，请稍后再试")
        } catch (e: ApiException.Network) {
            LoginResult.Error(STARTUP_NOTICE)
        } catch (e: ApiException) {
            LoginResult.Error(probeMessage(e))
        } catch (e: Exception) {
            LoginResult.Error(e.message ?: "登录失败，请稍后重试")
        }
    }

    /**
     * 任意受保护接口返回 401 时调用：清令牌、清会话状态，回到当前服务器的口令页。
     * 可能从 OkHttp 线程进来，统一切回注入的作用域（生产环境是主线程）。
     */
    fun handleUnauthorized() {
        if (!unauthorizedHandled.compareAndSet(false, true)) {
            return
        }
        scope.launch {
            clearTokenAndCacheQuietly()
            onSessionReset()
            val baseUrl = configStore.current.baseUrl.orEmpty()
            _gate.value = AuthGateState.SetupLogin(
                initialUrl = baseUrl,
                needsPassword = true,
                notice = UNAUTHORIZED_NOTICE,
            )
        }
    }

    /** 抽屉里的退出登录 / 切换服务器。切换服务器会清掉全部本地配置。 */
    fun logoutOrSwitchServer(clearServerUrl: Boolean) {
        scope.launch {
            if (clearServerUrl) {
                clearAllQuietly()
            } else {
                clearTokenQuietly()
            }
            clearCacheQuietly()
            onSessionReset()
            unauthorizedHandled.set(false)
            val baseUrl = if (clearServerUrl) null else configStore.current.baseUrl
            _gate.value = if (baseUrl == null) {
                AuthGateState.SetupLogin(initialUrl = "", needsPassword = false)
            } else {
                AuthGateState.SetupLogin(initialUrl = baseUrl, needsPassword = true)
            }
        }
    }

    private fun enterReady(offlineHint: Boolean = false) {
        unauthorizedHandled.set(false)
        _gate.value = AuthGateState.Ready
        onAuthenticated(offlineHint)
    }

    /** 断网时是否值得直接进聊天页：有登录态或缓存里已经有会话。 */
    private suspend fun hasLocalData(): Boolean {
        if (configStore.current.hasToken) {
            return true
        }
        return runCatching { cache.getSummaries().isNotEmpty() }.getOrDefault(false)
    }

    private suspend fun clearTokenQuietly() {
        try {
            configStore.clearToken()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // 本地清不掉时仍然让界面回到登录页，下一次成功登录会覆盖令牌。
        }
    }

    /** 令牌没了，缓存也不能留：否则换人登录后、离线冷启动时会先显示上一个人的会话。 */
    private suspend fun clearTokenAndCacheQuietly() {
        clearTokenQuietly()
        clearCacheQuietly()
    }

    private suspend fun clearAllQuietly() {
        try {
            configStore.clearAll()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // 同上，不因本地存储异常卡在聊天页。
        }
    }

    private suspend fun clearCacheQuietly() {
        try {
            cache.clear()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // 缓存清不掉不影响退出登录。
        }
    }

    private fun probeMessage(error: Throwable): String = when (error) {
        is ApiException.Network -> STARTUP_NOTICE
        is ApiException.NotConfigured -> "请输入有效的服务器地址"
        is ApiException.NotFound -> "服务器地址不正确"
        is ApiException.Unauthorized -> "服务器拒绝了请求（HTTP 401）"
        is ApiException.RateLimited -> "请求过于频繁，请稍后再试"
        is ApiException.Conflict -> "服务器返回冲突（HTTP 409）"
        is ApiException.Http -> "服务器返回错误（HTTP ${error.statusCode}）"
        else -> error.message ?: STARTUP_NOTICE
    }

    companion object {
        const val STARTUP_NOTICE = "无法连接服务器，请检查地址或网络后重试"
        const val UNAUTHORIZED_NOTICE = "登录态已失效，请重新输入口令"
    }
}

/**
 * 应用级依赖容器：DataStore、Keystore、OkHttp、接口客户端与会话控制器都只创建一次。
 *
 * 构造时即开始冷启动探测；界面订阅 [gate] 与 [config] 即可。
 */
class AppContainer(context: Context) {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val configStore = ServerConfigStore(
        dataStore = serverConfigDataStore(context),
        cipher = AndroidKeystoreCipher(),
    )

    private lateinit var coordinator: AppCoordinator

    private val authInterceptor = AuthInterceptor(
        tokenProvider = { configStore.current.token },
        onUnauthorized = {
            if (this::coordinator.isInitialized) {
                coordinator.handleUnauthorized()
            }
        },
        // 令牌只发给这个服务器。同一个 OkHttpClient 还要给 Coil 加载第三方站点图标和外链图片。
        baseUrlProvider = { configStore.current.baseUrl },
    )

    private val okHttpClient: OkHttpClient = OkHttpClient.Builder()
        .addInterceptor(authInterceptor)
        .connectTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    /** 界面通过它取附件和工作区文件的地址、下载产出文件。 */
    val api: ChatApi = OkHttpChatApiClient(configStore, okHttpClient)

    /**
     * 全应用共用的图片加载器（`ChatBotApplication` 把它交给 Coil 的单例）。
     * 网络请求走上面那个带鉴权的 OkHttpClient：服务器上的图片自动带令牌，
     * 第三方地址（站点图标、外链图片）原样请求，不会带上令牌。
     */
    val imageLoader: ImageLoader = ImageLoader.Builder(context)
        .components {
            add(OkHttpNetworkFetcherFactory(callFactory = { okHttpClient }))
        }
        .build()

    private val cacheDatabase = SessionCacheDatabase.build(context)

    private val sessionCache: SessionCache = RoomSessionCache(cacheDatabase)

    val controller = ChatSessionController(
        api = api,
        configStore = configStore,
        scope = appScope,
        cache = sessionCache,
    )

    init {
        coordinator = AppCoordinator(
            configStore = configStore,
            api = api,
            scope = appScope,
            onAuthenticated = { offlineHint -> controller.initialize(offlineHint = offlineHint) },
            onSessionReset = {
                controller.reset()
                clearImageCache()
            },
            cache = sessionCache,
        )
        // 草稿不跨启动保留，上一次留下的暂存文件用不着了。
        runCatching { AttachmentHelper.clearCache(context) }
        coordinator.bootstrap()
    }

    /** 退出登录或切换服务器时把缓存的图片也清掉：它们属于上一个账号或服务器。 */
    private fun clearImageCache() {
        appScope.launch(Dispatchers.IO) {
            imageLoader.memoryCache?.clear()
            imageLoader.diskCache?.clear()
        }
    }

    val gate: StateFlow<AuthGateState> get() = coordinator.gate

    val config: StateFlow<ServerConfig> get() = configStore.config

    fun setThemeMode(mode: ThemeMode) {
        appScope.launch {
            try {
                configStore.setThemeMode(mode)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // 主题写入失败不影响当前会话。
            }
        }
    }

    suspend fun probeServer(rawUrl: String): ProbeResult = coordinator.probeServer(rawUrl)

    suspend fun loginWithPassword(rawUrl: String, password: String): LoginResult =
        coordinator.loginWithPassword(rawUrl, password)

    fun logout() = coordinator.logoutOrSwitchServer(clearServerUrl = false)

    fun switchServer() = coordinator.logoutOrSwitchServer(clearServerUrl = true)
}
