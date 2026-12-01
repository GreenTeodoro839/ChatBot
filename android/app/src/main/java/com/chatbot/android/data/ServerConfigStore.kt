package com.chatbot.android.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReasoningLevel
import com.chatbot.android.ui.theme.ThemeMode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * 把用户输入的服务器地址整理成可直接拼接口的形态：
 * - 去掉首尾空白；
 * - 缺协议时补 `https://`；
 * - 去掉末尾的 `/`（根路径也去掉，得到 `https://host` 而不是 `https://host/`）；
 * - 只接受 http/https，且不接受查询串、片段和用户信息。
 *
 * 输入为空或无法解析时返回 null，交给界面提示而不是静默保存一个坏地址。
 */
fun normalizeServerUrl(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) {
        return null
    }
    val candidate = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val url = candidate.toHttpUrlOrNull() ?: return null
    if (url.query != null || url.fragment != null) {
        return null
    }
    if (url.username.isNotEmpty() || url.password.isNotEmpty()) {
        return null
    }
    return url.toString().trimEnd('/')
}

/** 地址是明文 HTTP 时返回 true；界面据此给出温和提示，但不拦截。 */
fun isPlainHttp(url: String): Boolean {
    val trimmed = url.trim()
    if (trimmed.isEmpty()) {
        return false
    }
    val candidate = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    return candidate.toHttpUrlOrNull()?.scheme == "http"
}

/**
 * 本地保存的服务器与偏好配置。
 *
 * [token] 是解密后的明文，只存在于内存和请求头里；[toString] 永远把它替换成
 * `<redacted>`，防止日志、崩溃栈或调试输出泄漏。
 */
data class ServerConfig(
    val baseUrl: String? = null,
    val token: String? = null,
    val tokenExpiresAt: Long? = null,
    val themeMode: ThemeMode = ThemeMode.System,
    val selectedModel: ModelRef? = null,
    val reasoningLevel: ReasoningLevel? = null,
    val webSearchEnabled: Boolean = false,
) {
    val hasToken: Boolean get() = !token.isNullOrBlank()

    val isConfigured: Boolean get() = baseUrl != null

    override fun toString(): String =
        "ServerConfig(" +
            "baseUrl=$baseUrl, " +
            "token=${if (token == null) "null" else "<redacted>"}, " +
            "tokenExpiresAt=$tokenExpiresAt, " +
            "themeMode=$themeMode, " +
            "selectedModel=$selectedModel, " +
            "reasoningLevel=$reasoningLevel, " +
            "webSearchEnabled=$webSearchEnabled" +
            ")"
}

/**
 * DataStore 之上的配置存取。
 *
 * 构造时注入 [DataStore] 和 [SecretCipher]，因此单测可以用内存 DataStore 和假
 * 加密器在纯 JVM 里跑；生产环境用 `serverConfigDataStore(context)` 和
 * [AndroidKeystoreCipher]。
 *
 * [config] 是可同步读取的快照（[StateFlow]），但初始值只是默认值。启动时调用一次
 * [load] 把已持久化的配置读进内存；之后所有写入端（[setServerUrl] 等）都会同时
 * 更新 DataStore 和快照。
 */
class ServerConfigStore(
    private val dataStore: DataStore<Preferences>,
    private val cipher: SecretCipher,
) {
    private val state = MutableStateFlow(ServerConfig())

    @Volatile
    private var loaded = false

    /** 当前配置的同步快照，供 OkHttp 拦截器与接口客户端直接读取。 */
    val config: StateFlow<ServerConfig> = state.asStateFlow()

    val current: ServerConfig get() = state.value

    /** 从持久化存储读入配置。可重复调用，只有第一次真正读盘。 */
    suspend fun load() {
        if (loaded) {
            return
        }
        state.value = decode(dataStore.data.first())
        loaded = true
    }

    suspend fun setServerUrl(raw: String) {
        val normalized = normalizeServerUrl(raw)
        mutate { preferences ->
            if (normalized == null) {
                preferences.remove(KEY_BASE_URL)
            } else {
                preferences[KEY_BASE_URL] = normalized
            }
        }
    }

    /** 写入加密后的令牌；[expiresAt] 为 null 时清掉旧的过期时间。 */
    suspend fun setToken(token: String, expiresAt: Long? = null) {
        require(token.isNotBlank()) { "token 不能为空" }
        val encrypted = cipher.encrypt(token)
        mutate { preferences ->
            preferences[KEY_TOKEN] = encrypted
            if (expiresAt == null) {
                preferences.remove(KEY_TOKEN_EXPIRES_AT)
            } else {
                preferences[KEY_TOKEN_EXPIRES_AT] = expiresAt
            }
        }
    }

    /** 只清登录态，保留服务器地址和界面偏好。 */
    suspend fun clearToken() {
        mutate { preferences ->
            preferences.remove(KEY_TOKEN)
            preferences.remove(KEY_TOKEN_EXPIRES_AT)
        }
    }

    /** 退出登录或彻底断开服务器时清空全部配置。 */
    suspend fun clearAll() {
        mutate { preferences -> preferences.clear() }
    }

    suspend fun setThemeMode(mode: ThemeMode) {
        mutate { preferences -> preferences[KEY_THEME_MODE] = mode.name }
    }

    suspend fun setSelectedModel(model: ModelRef?) {
        mutate { preferences ->
            if (model == null) {
                preferences.remove(KEY_MODEL_PROVIDER)
                preferences.remove(KEY_MODEL_NAME)
            } else {
                preferences[KEY_MODEL_PROVIDER] = model.provider
                preferences[KEY_MODEL_NAME] = model.name
            }
        }
    }

    suspend fun setReasoningLevel(level: ReasoningLevel?) {
        mutate { preferences ->
            if (level == null) {
                preferences.remove(KEY_REASONING_LEVEL)
            } else {
                preferences[KEY_REASONING_LEVEL] = level.name
            }
        }
    }

    suspend fun setWebSearchEnabled(enabled: Boolean) {
        mutate { preferences -> preferences[KEY_WEB_SEARCH] = enabled }
    }

    private suspend fun mutate(transform: suspend (MutablePreferences) -> Unit) {
        val preferences = dataStore.edit(transform)
        state.value = decode(preferences)
        loaded = true
    }

    private fun decode(preferences: Preferences): ServerConfig {
        val provider = preferences[KEY_MODEL_PROVIDER]
        val modelName = preferences[KEY_MODEL_NAME]
        return ServerConfig(
            baseUrl = preferences[KEY_BASE_URL],
            token = preferences[KEY_TOKEN]?.let(cipher::decrypt),
            tokenExpiresAt = preferences[KEY_TOKEN_EXPIRES_AT],
            themeMode = preferences[KEY_THEME_MODE].toEnum(ThemeMode.System),
            selectedModel = if (provider != null && modelName != null) {
                ModelRef(provider = provider, name = modelName)
            } else {
                null
            },
            reasoningLevel = preferences[KEY_REASONING_LEVEL]?.let { name ->
                ReasoningLevel.entries.firstOrNull { it.name == name }
            },
            webSearchEnabled = preferences[KEY_WEB_SEARCH] ?: false,
        )
    }

    private inline fun <reified T : Enum<T>> String?.toEnum(default: T): T =
        this?.let { name -> enumValues<T>().firstOrNull { it.name == name } } ?: default

    companion object {
        private val KEY_BASE_URL = stringPreferencesKey("base_url")
        private val KEY_TOKEN = stringPreferencesKey("token")
        private val KEY_TOKEN_EXPIRES_AT = longPreferencesKey("token_expires_at")
        private val KEY_THEME_MODE = stringPreferencesKey("theme_mode")
        private val KEY_MODEL_PROVIDER = stringPreferencesKey("model_provider")
        private val KEY_MODEL_NAME = stringPreferencesKey("model_name")
        private val KEY_REASONING_LEVEL = stringPreferencesKey("reasoning_level")
        private val KEY_WEB_SEARCH = booleanPreferencesKey("web_search_enabled")
    }
}
