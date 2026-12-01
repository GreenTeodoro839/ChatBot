package com.chatbot.android.data

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Response

/**
 * 给发往当前服务器的请求加 `Authorization: Bearer <token>`，并在受保护接口返回 401 时
 * 回调统一处理（清除登录态、回到登录页）。
 *
 * - 令牌只发给配置的服务器本身：协议、主机、端口都要与 [baseUrlProvider] 给出的地址一致。
 *   同一个 OkHttpClient 还被 Coil 用来加载站点图标、正文里的外链图片等第三方资源，
 *   那些请求原样发出，绝不带令牌；它们的 401 也不当成登录态失效。
 * - `/api/status` 也要带令牌：后端据此返回 `loggedIn: true`；但它自己的 401 不触发
 *   [onUnauthorized]，否则「未登录」的正常查询会被当成令牌失效。
 * - `/api/auth/login` 不带令牌，它的 401 是口令错误，由登录页自行提示。
 * - 令牌只写进请求头，不进入任何日志。
 */
class AuthInterceptor(
    private val tokenProvider: () -> String?,
    private val onUnauthorized: () -> Unit,
    private val baseUrlProvider: () -> String?,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val token = tokenProvider()?.takeIf { it.isNotBlank() }
        val server = baseUrlProvider()?.toHttpUrlOrNull()

        val outgoing = if (server != null && token != null && isServerUrl(server, request.url) &&
                !request.url.encodedPath.endsWith(LOGIN_PATH)
        ) {
            request.newBuilder()
                .header(AUTHORIZATION, "Bearer $token")
                .build()
        } else {
            request
        }

        val response = chain.proceed(outgoing)
        // 看的是最终响应的地址：请求被重定向到别的主机后（OkHttp 自己会去掉 Authorization），
        // 那边的 401 与登录态无关。
        val finalUrl = response.request.url
        val finalPath = finalUrl.encodedPath
        if (response.code == HTTP_UNAUTHORIZED && server != null && isServerUrl(server, finalUrl) &&
            !finalPath.endsWith(LOGIN_PATH) && !finalPath.endsWith(STATUS_PATH)
        ) {
            onUnauthorized()
        }
        return response
    }

    companion object {
        const val LOGIN_PATH = "/api/auth/login"
        const val STATUS_PATH = "/api/status"

        private const val AUTHORIZATION = "Authorization"
        private const val HTTP_UNAUTHORIZED = 401

        /** 与配置的服务器是同一个源：协议、主机、端口都相同。路径不限，接口都挂在它下面。 */
        private fun isServerUrl(server: HttpUrl, url: HttpUrl): Boolean =
            url.scheme == server.scheme && url.host == server.host && url.port == server.port
    }
}
