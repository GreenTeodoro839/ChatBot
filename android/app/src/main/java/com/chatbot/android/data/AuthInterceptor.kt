package com.chatbot.android.data

import okhttp3.Interceptor
import okhttp3.Response

/**
 * 给除登录外的请求加 `Authorization: Bearer <token>`，并在受保护接口返回 401 时
 * 回调统一处理（清除登录态、回到登录页）。
 *
 * - `/api/status` 也要带令牌：后端据此返回 `loggedIn: true`；但它自己的 401 不触发
 *   [onUnauthorized]，否则「未登录」的正常查询会被当成令牌失效。
 * - `/api/auth/login` 不带令牌，它的 401 是口令错误，由登录页自行提示。
 * - 令牌只写进请求头，不进入任何日志。
 */
class AuthInterceptor(
    private val tokenProvider: () -> String?,
    private val onUnauthorized: () -> Unit,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val path = request.url.encodedPath
        val isLogin = path.endsWith(LOGIN_PATH)
        val isStatus = path.endsWith(STATUS_PATH)
        val token = tokenProvider()?.takeIf { it.isNotBlank() }

        val outgoing = if (!isLogin && token != null) {
            request.newBuilder()
                .header(AUTHORIZATION, "Bearer $token")
                .build()
        } else {
            request
        }

        val response = chain.proceed(outgoing)
        if (response.code == HTTP_UNAUTHORIZED && !isLogin && !isStatus) {
            onUnauthorized()
        }
        return response
    }

    companion object {
        const val LOGIN_PATH = "/api/auth/login"
        const val STATUS_PATH = "/api/status"

        private const val AUTHORIZATION = "Authorization"
        private const val HTTP_UNAUTHORIZED = 401
    }
}
