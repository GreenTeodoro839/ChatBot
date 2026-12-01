package com.chatbot.android.domain

/**
 * `src/services/chat/describe.ts` 的移植：回复出错或未正常结束时展示的提示。
 * 文案与 `src/i18n/zh.ts` 完全一致。
 */
data class ReplyNotice(
    val text: String,
    /** 模板答复按正文样式显示；其余统一为红色错误提示。 */
    val response: Boolean = false,
)

private fun templateText(reply: AssistantMessage): String {
    val builder = StringBuilder()
    for (block in reply.blocks) {
        if (block is TextPart && block.isTemplate == true) {
            builder.append(block.text)
        }
    }
    return builder.toString()
}

/** 每种错误给出下一步能做什么；这个站的用户就是管理员，可以直接提示检查服务器配置。 */
private fun errorText(kind: ReplyErrorKind, status: Int?): String = when (kind) {
    ReplyErrorKind.MODEL_NOT_FOUND -> "找不到所选模型，请检查服务器上的模型配置"
    ReplyErrorKind.PROVIDER_UNCONFIGURED -> "模型供应商尚未配置，请检查服务器上的配置"
    ReplyErrorKind.PROVIDER_AUTH -> "模型供应商鉴权失败，请检查服务器上的密钥配置"
    ReplyErrorKind.RATE_LIMITED -> "请求过于频繁，请稍后再试"
    ReplyErrorKind.PROVIDER_ERROR -> "模型服务出错，请稍后再试或检查服务器日志"
    ReplyErrorKind.NETWORK -> "网络异常，请检查网络或服务器状态"
    ReplyErrorKind.CONTEXT_OVERFLOW -> "对话超出模型的上下文长度，请新建对话后重试"
    ReplyErrorKind.BAD_REQUEST -> "请求无效，请刷新页面后重试"
    ReplyErrorKind.SANDBOX_UNAVAILABLE -> "沙箱不可用，请检查服务器上的配置"
    ReplyErrorKind.SEARCH_UNAVAILABLE -> "搜索暂不可用，请检查服务器上的配置"
    ReplyErrorKind.INTERNAL -> "服务器内部错误，请稍后再试"
    ReplyErrorKind.DISCONNECTED -> "连接中断，回答可能不完整，请重试"
    ReplyErrorKind.PROTOCOL -> "服务器返回了无法识别的内容，请检查前后端版本是否一致"
    ReplyErrorKind.HTTP -> when (status) {
        401 -> "登录已失效，请重新登录"
        413 -> "内容过大，请精简后重试"
        429 -> "请求过于频繁，请稍后再试"
        else -> "请求失败，请稍后再试"
    }
}

private const val REFUSED_REPLY = "你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。"

/** 回复出错或未正常结束时展示的提示；正常结束的回复没有提示。 */
fun describeReply(reply: AssistantMessage): ReplyNotice? {
    val error = reply.error
    if (reply.status == ReplyStatus.ERROR && error != null) {
        // 界面只有中文，没有文案表可以还原旧版本保存的 key，直接按错误种类说明。
        return errorText(error.kind, error.status)?.let { ReplyNotice(it) }
            ?: error.message.takeIf { it.isNotEmpty() }?.let { ReplyNotice(it) }
    }
    val template = templateText(reply)
    // 导入的历史不带结构化错误，错误文案保存在模板中，仍按错误提示展示。
    if (reply.status == ReplyStatus.ERROR && template.isNotEmpty()) {
        return ReplyNotice(template)
    }
    if (reply.stopReason == ReplyStopReason.REFUSAL) {
        // 导入的拒绝回复优先展示归档中的模板。
        return ReplyNotice(template.ifEmpty { REFUSED_REPLY }, response = true)
    }
    return template.takeIf { it.isNotEmpty() }?.let { ReplyNotice(it, response = true) }
}
