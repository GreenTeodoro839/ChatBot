package com.chatbot.android

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.FakePreferencesDataStore
import com.chatbot.android.data.FakeSecretCipher
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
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
        val coordinator = AppCoordinator(store, FakeApi(), this)

        coordinator.logoutOrSwitchServer(clearServerUrl = true)
        advanceUntilIdle()

        assertEquals(
            AuthGateState.SetupLogin(initialUrl = "", needsPassword = false),
            coordinator.gate.value,
        )
        assertNull(store.current.baseUrl)
        assertNull(store.current.token)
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

        override suspend fun renameSession(sessionId: String, title: String) = error("unused")

        override suspend fun deleteSession(sessionId: String) = error("unused")

        override suspend fun stopTurn(turnId: String) = error("unused")

        override fun streamChat(command: ChatCommand): Flow<SseStreamItem> = emptyFlow()

        override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> = emptyFlow()
    }
}
