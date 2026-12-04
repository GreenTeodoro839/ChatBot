package com.chatbot.android

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.FakePreferencesDataStore
import com.chatbot.android.data.FakeSecretCipher
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
import com.chatbot.android.data.cache.InMemorySessionCache
import com.chatbot.android.domain.ChatCommand
import com.chatbot.android.domain.LoginTokenResponse
import com.chatbot.android.domain.ModelsResponse
import com.chatbot.android.domain.SessionSummary
import com.chatbot.android.domain.StatusResponse
import java.io.IOException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * 冷启动、401 与登出迁移的纯 JVM 测试。用内存 DataStore 与假接口驱动
 * [AppCoordinator]，不依赖 Android SDK。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AppCoordinatorTest {
    private val server = "https://chat.example.com"

    @Test
    fun `cold start without server goes to setup without probing`() = runTest {
        val store = store()
        val api = FakeApi()
        val coordinator = AppCoordinator(store, api, this)

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(AuthGateState.SetupLogin("", needsPassword = false), coordinator.gate.value)
        assertEquals(0, api.statusCalls)
    }

    @Test
    fun `cold start with saved server and no auth goes ready`() = runTest {
        val store = store()
        store.setServerUrl(server)
        val api = FakeApi(status = StatusResponse(authRequired = false, loggedIn = false))
        var authenticated = 0
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onAuthenticated = { authenticated += 1 },
        )

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(AuthGateState.Ready, coordinator.gate.value)
        assertEquals(1, authenticated)
        assertNull(api.lastStatusBaseUrl)
    }

    @Test
    fun `cold start requiring password opens password setup`() = runTest {
        val store = store()
        store.setServerUrl(server)
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = false))
        val coordinator = AppCoordinator(store, api, this)

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(server, needsPassword = true),
            coordinator.gate.value,
        )
    }

    @Test
    fun `cold start with valid token goes ready`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = true))
        val coordinator = AppCoordinator(store, api, this)

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(AuthGateState.Ready, coordinator.gate.value)
    }

    @Test
    fun `cold start network error stays on setup with a notice`() = runTest {
        val store = store()
        store.setServerUrl(server)
        val api = FakeApi(statusError = ApiException.Network(IOException("offline")))
        val coordinator = AppCoordinator(store, api, this)

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(
                initialUrl = server,
                needsPassword = false,
                notice = AppCoordinator.STARTUP_NOTICE,
            ),
            coordinator.gate.value,
        )
    }

    @Test
    fun `cold start offline with a saved token goes ready with an offline hint`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val api = FakeApi(statusError = ApiException.Network(IOException("offline")))
        var offlineHint = false
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onAuthenticated = { offlineHint = it },
            cache = InMemorySessionCache(),
        )

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(AuthGateState.Ready, coordinator.gate.value)
        assertEquals(true, offlineHint)
    }

    @Test
    fun `cold start offline with cached sessions goes ready with an offline hint`() = runTest {
        val store = store()
        store.setServerUrl(server)
        val api = FakeApi(statusError = ApiException.Network(IOException("offline")))
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "缓存", 0, 1)))
        var offlineHint = false
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onAuthenticated = { offlineHint = it },
            cache = cache,
        )

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(AuthGateState.Ready, coordinator.gate.value)
        assertEquals(true, offlineHint)
    }

    @Test
    fun `logout clears the local session cache`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "缓存", 0, 1)))
        val coordinator = AppCoordinator(
            configStore = store,
            api = FakeApi(),
            scope = this,
            cache = cache,
        )

        coordinator.logoutOrSwitchServer(clearServerUrl = false)
        advanceUntilIdle()

        assertEquals(emptyList<SessionSummary>(), cache.getSummaries())
    }

    @Test
    fun `unauthorized clears token resets session and returns to password setup`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = true))
        var resets = 0
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onSessionReset = { resets += 1 },
        )
        coordinator.bootstrap()
        advanceUntilIdle()

        coordinator.handleUnauthorized()
        coordinator.handleUnauthorized()
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(
                initialUrl = server,
                needsPassword = true,
                notice = AppCoordinator.UNAUTHORIZED_NOTICE,
            ),
            coordinator.gate.value,
        )
        assertNull(store.current.token)
        assertEquals(server, store.current.baseUrl)
        assertEquals(1, resets)
    }

    @Test
    fun `logout keeps server address and clears token`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val coordinator = AppCoordinator(store, FakeApi(), this)

        coordinator.logoutOrSwitchServer(clearServerUrl = false)
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(initialUrl = server, needsPassword = true),
            coordinator.gate.value,
        )
        assertNull(store.current.token)
        assertEquals(server, store.current.baseUrl)
    }

    @Test
    fun `switch server clears everything`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "缓存", 0, 1)))
        val coordinator = AppCoordinator(
            configStore = store,
            api = FakeApi(),
            scope = this,
            cache = cache,
        )

        coordinator.logoutOrSwitchServer(clearServerUrl = true)
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(initialUrl = "", needsPassword = false),
            coordinator.gate.value,
        )
        assertNull(store.current.baseUrl)
        assertNull(store.current.token)
        assertEquals(emptyList<SessionSummary>(), cache.getSummaries())
    }

    @Test
    fun `probing a different server clears the local session cache`() = runTest {
        val store = store()
        store.setServerUrl("https://old.example.com")
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "旧服务器", 0, 1)))
        val api = FakeApi(status = StatusResponse(authRequired = false, loggedIn = false))
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            cache = cache,
        )

        coordinator.probeServer("https://new.example.com")
        advanceUntilIdle()

        assertEquals("https://new.example.com", store.current.baseUrl)
        assertEquals(emptyList<SessionSummary>(), cache.getSummaries())
    }

    @Test
    fun `probe without auth saves normalized address and goes ready`() = runTest {
        val store = store()
        val api = FakeApi(status = StatusResponse(authRequired = false, loggedIn = false))
        var authenticated = 0
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onAuthenticated = { authenticated += 1 },
        )

        val result = coordinator.probeServer("http://127.0.0.1:8790/")

        assertEquals(ProbeResult.Ready, result)
        assertEquals("http://127.0.0.1:8790", api.lastStatusBaseUrl)
        assertEquals("http://127.0.0.1:8790", store.current.baseUrl)
        assertEquals(AuthGateState.Ready, coordinator.gate.value)
        assertEquals(1, authenticated)
    }

    @Test
    fun `probe requiring auth reports needs password`() = runTest {
        val store = store()
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = false))
        val coordinator = AppCoordinator(store, api, this)

        val result = coordinator.probeServer("chat.example.com")

        assertEquals(ProbeResult.NeedsPassword(server), result)
        assertEquals(server, store.current.baseUrl)
    }

    @Test
    fun `login success stores token and goes ready`() = runTest {
        val store = store()
        val api = FakeApi(loginResponse = LoginTokenResponse("secret-token", 1_234L))
        var authenticated = 0
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            onAuthenticated = { authenticated += 1 },
        )

        val result = coordinator.loginWithPassword(server, "correct horse")

        assertEquals(LoginResult.Success, result)
        assertEquals("secret-token", store.current.token)
        assertEquals(1_234L, store.current.tokenExpiresAt)
        assertEquals(server, store.current.baseUrl)
        assertEquals(AuthGateState.Ready, coordinator.gate.value)
        assertEquals(1, authenticated)
    }

    @Test
    fun `login wrong password and rate limit map to friendly results`() = runTest {
        val store = store()
        val api = FakeApi(loginError = ApiException.Unauthorized())
        val coordinator = AppCoordinator(store, api, this)

        assertEquals(
            LoginResult.WrongPassword("口令错误，请重试"),
            coordinator.loginWithPassword(server, "wrong"),
        )
        assertNull(store.current.token)

        api.loginError = ApiException.RateLimited()
        assertEquals(
            LoginResult.Error("失败次数过多，请稍后再试"),
            coordinator.loginWithPassword(server, "wrong"),
        )
    }

    @Test
    fun `login network error does not leave a token behind`() = runTest {
        val store = store()
        val api = FakeApi(loginError = ApiException.Network(IOException("offline")))
        val coordinator = AppCoordinator(store, api, this)

        assertEquals(
            LoginResult.Error(AppCoordinator.STARTUP_NOTICE),
            coordinator.loginWithPassword(server, "password"),
        )
        assertNull(store.current.token)
        assertNull(store.current.baseUrl)
    }

    @Test
    fun `unauthorized clears token and the cached sessions`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("token")
        val cache = cachedSessions()
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = true))
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            cache = cache,
        )
        coordinator.bootstrap()
        advanceUntilIdle()

        coordinator.handleUnauthorized()
        advanceUntilIdle()

        assertNull(store.current.token)
        assertCacheCleared(cache)
    }

    @Test
    fun `cold start with an invalid token clears the cached sessions`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("stale-token")
        val cache = cachedSessions()
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = false))
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            cache = cache,
        )

        coordinator.bootstrap()
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(initialUrl = server, needsPassword = true),
            coordinator.gate.value,
        )
        assertNull(store.current.token)
        assertCacheCleared(cache)
    }

    @Test
    fun `probing the same server with an invalid token clears the cached sessions`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("stale-token")
        val cache = cachedSessions()
        val api = FakeApi(status = StatusResponse(authRequired = true, loggedIn = false))
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            cache = cache,
        )

        val result = coordinator.probeServer(server)

        assertEquals(ProbeResult.NeedsPassword(server), result)
        assertNull(store.current.token)
        assertCacheCleared(cache)
    }

    @Test
    fun `login on the same server clears the previous cached sessions`() = runTest {
        val store = store()
        store.setServerUrl(server)
        store.setToken("old-token")
        val cache = cachedSessions()
        val api = FakeApi(loginResponse = LoginTokenResponse("new-token", null))
        val coordinator = AppCoordinator(
            configStore = store,
            api = api,
            scope = this,
            cache = cache,
        )

        val result = coordinator.loginWithPassword(server, "another password")

        assertEquals(LoginResult.Success, result)
        assertEquals("new-token", store.current.token)
        assertCacheCleared(cache)
    }

    private suspend fun cachedSessions(): InMemorySessionCache =
        InMemorySessionCache().apply {
            // clear() 会同时丢掉摘要和详情快照，两个都要预先放进去才能证明都清了。
            replaceSummaries(listOf(SessionSummary("s1", "上一个人", 0, 1)))
            saveSnapshot("s1", JsonObject(emptyMap()), 1L)
        }

    private suspend fun assertCacheCleared(cache: InMemorySessionCache) {
        assertEquals(emptyList<SessionSummary>(), cache.getSummaries())
        assertNull(cache.getSnapshot("s1"))
        assertNull(cache.getMostRecentSessionId())
    }

    private fun store(): ServerConfigStore =
        ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher())

    private class FakeApi(
        var status: StatusResponse = StatusResponse(authRequired = false, loggedIn = false),
        var statusError: Throwable? = null,
        var loginResponse: LoginTokenResponse = LoginTokenResponse("token", null),
        var loginError: Throwable? = null,
    ) : ChatApi {
        var statusCalls = 0
        var lastStatusBaseUrl: String? = null
        var loginCalls = 0
        var lastLoginBaseUrl: String? = null

        override suspend fun getStatus(baseUrlOverride: String?): StatusResponse {
            statusCalls += 1
            lastStatusBaseUrl = baseUrlOverride
            statusError?.let { throw it }
            return status
        }

        override suspend fun login(
            password: String,
            baseUrlOverride: String?,
        ): LoginTokenResponse {
            loginCalls += 1
            lastLoginBaseUrl = baseUrlOverride
            loginError?.let { throw it }
            return loginResponse
        }

        override suspend fun getModels(): ModelsResponse = error("unused")

        override suspend fun listSessions(): List<SessionSummary> = error("unused")

        override suspend fun getSession(sessionId: String): JsonObject = error("unused")

        override suspend fun selectVersion(sessionId: String, messageId: String): JsonObject =
            error("unused")

        override suspend fun renameSession(sessionId: String, title: String) = error("unused")

        override suspend fun deleteSession(sessionId: String) = error("unused")

        override suspend fun uploadFile(
            fileId: String,
            name: String,
            bytes: ByteArray,
            mimeType: String,
        ) = error("unused")

        override suspend fun downloadWorkspaceFile(
            sessionId: String,
            path: String,
        ): ByteArray = error("unused")

        override suspend fun downloadFile(fileId: String): ByteArray = error("unused")


        override fun fileUrl(fileId: String): String? = null

        override fun workspaceFileUrl(sessionId: String, path: String): String? = null

        override suspend fun stopTurn(turnId: String) = error("unused")

        override fun streamChat(command: ChatCommand): Flow<SseStreamItem> = emptyFlow()

        override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> = emptyFlow()
    }
}
