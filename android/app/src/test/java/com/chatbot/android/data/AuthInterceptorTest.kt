package com.chatbot.android.data

import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Connection
import okhttp3.Interceptor
import okhttp3.OkHttpClient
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

    private val server = "https://chat.example.com"

    private fun interceptor(token: String?, baseUrl: String? = server) = AuthInterceptor(
        tokenProvider = { token },
        onUnauthorized = { unauthorizedCalls += Unit },
        baseUrlProvider = { baseUrl },
    )

    private fun request(path: String) =
        Request.Builder().url("$server$path").build()

    private fun chain(path: String, statusCode: Int = 200): FakeChain =
        FakeChain(request(path), statusCode)

    /** 请求发往别的主机（站点图标、外链图片这类第三方资源）。 */
    private fun thirdPartyChain(url: String, statusCode: Int = 200): FakeChain =
        FakeChain(Request.Builder().url(url).build(), statusCode)

    // -----------------------------------------------------------------------
    // 令牌只发给当前服务器
    // -----------------------------------------------------------------------

    @Test
    fun `third party favicon hosts never receive the bearer token`() {
        val urls = listOf(
            "https://www.google.com/s2/favicons?domain=example.com&sz=64",
            "https://kotlinlang.org/favicon.ico",
            "http://www.gstatic.com/images/branding/searchlogo/ico/launch_glyph.png",
            "https://unpkg.com/@primer/octicons/build/svg/mark-github-16.svg",
        )
        urls.forEach { url ->
            val chain = thirdPartyChain(url)
            interceptor("tok").intercept(chain)
            assertNull("令牌泄漏给了 $url", chain.proceeded?.header("Authorization"))
        }
    }

    @Test
    fun `third party requests are passed through untouched`() {
        val chain = thirdPartyChain("https://www.google.com/s2/favicons?domain=example.com")
        interceptor("tok").intercept(chain)
        assertSame("第三方请求不应被改写", chain.request(), chain.proceeded)
    }

    @Test
    fun `look alike hosts and other ports or schemes do not receive the token`() {
        listOf(
            "https://chat.example.com.evil.com/api/files/f1",
            "https://chat.example.com:8443/api/files/f1",
            "http://chat.example.com/api/files/f1",
            "https://evil-chat.example.com/api/files/f1",
            "https://chat.example.com@evil.com/api/files/f1",
        ).forEach { url ->
            val chain = thirdPartyChain(url)
            interceptor("tok").intercept(chain)
            assertNull("令牌泄漏给了 $url", chain.proceeded?.header("Authorization"))
        }
    }

    @Test
    fun `same host on the same port is the same server however it is written`() {
        val chain = thirdPartyChain("https://CHAT.Example.com:443/api/files/f1")
        interceptor("tok", baseUrl = "https://chat.example.com").intercept(chain)
        assertEquals("Bearer tok", chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `image and workspace file urls of the server carry the token`() {
        listOf("/api/files/abc123", "/api/workspaces/s1/file?path=out.png").forEach { path ->
            val chain = chain(path)
            interceptor("tok").intercept(chain)
            assertEquals("Bearer tok", chain.proceeded?.header("Authorization"))
        }
    }

    @Test
    fun `no server configured means no token for anyone`() {
        val chain = chain("/api/models")
        interceptor("tok", baseUrl = null).intercept(chain)
        assertNull(chain.proceeded?.header("Authorization"))
    }

    @Test
    fun `401 from a third party host does not log the user out`() {
        interceptor("tok").intercept(
            thirdPartyChain("https://www.google.com/s2/favicons?domain=example.com", statusCode = 401),
        )
        assertTrue(unauthorizedCalls.isEmpty())
    }

    @Test
    fun `401 after a redirect to another host does not log the user out`() {
        // 请求发给了服务器，被重定向到别的主机后在那里得到 401。
        val chain = FakeChain(request("/api/files/f1"), statusCode = 401)
        chain.redirectTo("https://cdn.example.net/api/files/f1")
        interceptor("tok").intercept(chain)
        assertEquals("Bearer tok", chain.proceeded?.header("Authorization"))
        assertTrue(unauthorizedCalls.isEmpty())
    }

    // 下面两个走真的 OkHttpClient 和本地 HTTP 服务：重定向之后 OkHttp 还带不带请求头，由它自己决定。

    @Test
    fun `a redirect to another origin never forwards the token`() {
        val origin = TestHttpServer()
        val elsewhere = TestHttpServer()
        try {
            var authorizationElsewhere: String? = "还没请求"
            elsewhere.handle("/api/files/f1") { exchange ->
                authorizationElsewhere = exchange.header("Authorization")
                exchange.respondEmpty(401)
            }
            origin.handle("/api/files/f1") { exchange ->
                exchange.respondRedirect("${elsewhere.baseUrl}/api/files/f1")
            }

            val response = realClient(origin.baseUrl, "tok")
                .newCall(Request.Builder().url("${origin.baseUrl}/api/files/f1").build())
                .execute()
            response.use { assertEquals(401, it.code) }

            assertNull("令牌被带到了另一个源", authorizationElsewhere)
            assertTrue(unauthorizedCalls.isEmpty())
        } finally {
            origin.close()
            elsewhere.close()
        }
    }

    @Test
    fun `a redirect inside the server keeps the token`() {
        val origin = TestHttpServer()
        try {
            var authorization: String? = null
            origin.handle("/api/files/old") { exchange ->
                exchange.respondRedirect("${origin.baseUrl}/api/files/f1")
            }
            origin.handle("/api/files/f1") { exchange ->
                authorization = exchange.header("Authorization")
                exchange.respondEmpty(200)
            }

            val response = realClient(origin.baseUrl, "tok")
                .newCall(Request.Builder().url("${origin.baseUrl}/api/files/old").build())
                .execute()
            response.use { assertEquals(200, it.code) }

            assertEquals("Bearer tok", authorization)
        } finally {
            origin.close()
        }
    }

    private fun realClient(baseUrl: String, token: String?): OkHttpClient =
        OkHttpClient.Builder()
            .addInterceptor(interceptor(token, baseUrl = baseUrl))
            .readTimeout(10, TimeUnit.SECONDS)
            .build()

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

    /**
     * 只实现拦截器用到的方法；请求经过拦截器后返回固定状态码。
     * 调过 [redirectTo] 时，响应挂在另一个地址上，相当于请求被重定向了过去。
     */
    private class FakeChain(
        private val request: Request,
        private val statusCode: Int,
    ) : Interceptor.Chain {
        var proceeded: Request? = null
            private set

        var lastResponse: Response? = null
            private set

        private var finalRequest: Request? = null

        override fun request(): Request = request

        fun redirectTo(url: String) {
            finalRequest = Request.Builder().url(url).build()
        }

        override fun proceed(request: Request): Response {
            proceeded = request
            val response = Response.Builder()
                .request(finalRequest ?: request)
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
