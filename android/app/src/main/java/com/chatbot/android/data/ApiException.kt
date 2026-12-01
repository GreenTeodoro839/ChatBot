package com.chatbot.android.data

import com.chatbot.android.domain.ChatErrorKind

/**
 * 接口层统一抛出的异常。调用方按类型区分处理：
 * - [Unauthorized]：令牌失效，清登录态回登录页；
 * - [RateLimited]：口令错误次数过多；
 * - [Conflict]：会话已有一轮在生成；
 * - [NotFound]：会话不存在；
 * - [Http]：其余非 2xx；
 * - [Network]：请求没到后端（连接失败、超时、DNS 等）；
 * - [NotConfigured]：还没配置服务器地址。
 *
 * 异常信息里不包含请求体，登录口令不会出现在异常或日志中。
 */
sealed class ApiException(
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause) {
    class Http(
        val statusCode: Int,
        val kind: ChatErrorKind?,
        message: String,
    ) : ApiException(message)

    class Unauthorized(message: String = "登录已失效") : ApiException(message)

    class RateLimited(message: String = "尝试次数过多，请稍后再试") : ApiException(message)

    class Conflict(message: String = "这个会话正在生成") : ApiException(message)

    class NotFound(message: String = "内容不存在") : ApiException(message)

    class Network(cause: Throwable) : ApiException(cause.message ?: "网络请求失败", cause)

    class NotConfigured : ApiException("还没有配置服务器地址")
}
