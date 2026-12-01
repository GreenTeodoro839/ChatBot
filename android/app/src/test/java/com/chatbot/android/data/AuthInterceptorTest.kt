package com.chatbot.android.data

import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Connection
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthInterceptorTest {
    private val unauthorizedCalls = mutableListOf<Unit>()

    private fun interceptor(token: String?) = AuthInterceptor(
        tokenProvider = { token },
        onUnauthorized = { unauthorizedCalls += Unit },
    )

    private fun request(path: String) =
        Request.Builder().url("https://chat.example.com$path").build()

    private fun chain(path: String, statusCode: Int = 200): FakeChain =
        FakeChain(request(path), statusCode)

    @Test
    fun `adds bearer token to protected requests`() {
        val chain = chain("/api/models")
        interceptor("tok").intercept(chain)
        assertEquals("Bearer tok", chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `adds bearer token to status so the backend reports logged in`() {
        val chain = chain("/api/status")
        interceptor("tok").intercept(chain)
        assertEquals("Bearer tok", chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `skips the login request even when a token is stored`() {
        val chain = chain("/api/auth/login")
        interceptor("tok").intercept(chain)
        assertNull(chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `omits the header when no token is stored`() {
        val chain = chain("/api/models")
        interceptor(null).intercept(chain)
        assertNull(chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `omits the header when the token is blank`() {
        val chain = chain("/api/models")
        interceptor("   ").intercept(chain)
        assertNull(chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `401 on a protected endpoint triggers the unauthorized callback`() {
        interceptor("tok").intercept(chain("/api/sessions", statusCode = 401))
        assertEquals(1, unauthorizedCalls.size)
    }

    @Test
    fun `401 on login is a wrong password and does not trigger the callback`() {
        interceptor("tok").intercept(chain("/api/auth/login", statusCode = 401))
        assertTrue(unauthorizedCalls.isEmpty())
    }

    @Test
    fun `401 on status does not trigger the callback`() {
        interceptor("tok").intercept(chain("/api/status", statusCode = 401))
        assertTrue(unauthorizedCalls.isEmpty())
    }

    @Test
    fun `other status codes do not trigger the callback`() {
        interceptor("tok").intercept(chain("/api/models", statusCode = 500))
        assertTrue(unauthorizedCalls.isEmpty())
    }

    @Test
    fun `returns the original response unchanged`() {
        val chain = chain("/api/models")
        val response = interceptor("tok").intercept(chain)
        assertEquals(200, response.code)
        assertSame(chain.lastResponse, response)
        assertTrue(response.isSuccessful)
    }

    /** 只实现拦截器用到的方法；请求经过拦截器后返回固定状态码。 */
    private class FakeChain(
        private val request: Request,
        private val statusCode: Int,
    ) : Interceptor.Chain {
        var proceeded: Request? = null
            private set

        var lastResponse: Response? = null
            private set

        override fun request(): Request = request

        override fun proceed(request: Request): Response {
            proceeded = request
            val response = Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(statusCode)
                .message("test")
                .body("".toResponseBody(null))
                .build()
            lastResponse = response
            return response
        }

        override fun connection(): Connection? = null

        override fun call(): Call = throw UnsupportedOperationException("不在拦截器单测里使用")

        override fun connectTimeoutMillis(): Int = 0

        override fun withConnectTimeout(timeout: Int, unit: TimeUnit): Interceptor.Chain = this

        override fun readTimeoutMillis(): Int = 0

        override fun withReadTimeout(timeout: Int, unit: TimeUnit): Interceptor.Chain = this

        override fun writeTimeoutMillis(): Int = 0

        override fun withWriteTimeout(timeout: Int, unit: TimeUnit): Interceptor.Chain = this
    }
}
