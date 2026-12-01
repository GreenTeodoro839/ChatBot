package com.chatbot.android.ui.markdown

import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.CommandStatus
import com.chatbot.android.domain.ReplyStep
import com.chatbot.android.domain.ReplyView
import com.chatbot.android.domain.ReplyViewBuilder
import com.chatbot.android.domain.StepStatus
import com.chatbot.android.domain.isDeepSearchKind
import com.chatbot.android.domain.isImageSearchKind
import java.util.Locale

/**
 * 一条助手回复在界面上用到的只读数据。不依赖 Compose，可在纯 JVM 里测试。
 *
 * @property view 由 [ReplyViewBuilder] 推导的时间线、正文与来源
 * @property answerBlocks 正文切好的 Markdown 块；生成中为 null，因为正文跟着打字机逐帧变化
 */
class AssistantReply(
    val message: AssistantMessage,
    val view: ReplyView,
    val answerBlocks: List<MarkdownBlock>?,
)

/**
 * 按消息缓存的 [AssistantReply]。消息列表每来一次状态都会整份重建条目，
 * 已经结束的回复在这里命中缓存，不会因为最后一条在流式输出而重新推导、重新切分。
 * 生成中的回复在消息对象变化时重新推导。
 */
class ReplyModelCache {
    private val replies = HashMap<String, AssistantReply>()

    fun get(message: AssistantMessage, streaming: Boolean): AssistantReply {
        val cached = replies[message.id]
        if (cached !== null && cached.message === message && (cached.answerBlocks == null) == streaming) {
            return cached
        }
        val view = ReplyViewBuilder.build(message, streaming)
        val reply = AssistantReply(
            message = message,
            view = view,
            answerBlocks = if (streaming) {
                null
            } else {
                MarkdownBlockSplitter.split(view.answer?.markdown.orEmpty(), isStreaming = false)
            },
        )
        replies[message.id] = reply
        return reply
    }
}

// ---------------------------------------------------------------------------
// 步骤行的文案（与 src/i18n/zh.ts 一致）
// ---------------------------------------------------------------------------

/** 搜索步骤一行里显示的内容。 */
sealed interface SearchStepText {
    /** 「搜索」加轮播的查询词；没有查询词的图搜只显示「图像搜索...」。 */
    data class Searching(val queries: List<String>, val image: Boolean) : SearchStepText

    /** 整条回复被停止时还没返回的搜索。 */
    data object Stopped : SearchStepText

    data object Failed : SearchStepText

    data class NoResult(val deep: Boolean) : SearchStepText

    /** 普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」。 */
    data class Results(val count: Int, val deep: Boolean) : SearchStepText
}

/**
 * 普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」。
 * [replyStopped] 为 true 表示整条回复是被停止的，此时没返回的搜索显示为「搜索已停止」。
 */
fun searchStepText(step: ReplyStep.Search, streaming: Boolean, replyStopped: Boolean): SearchStepText {
    val failed = step.status == StepStatus.FAILED
    return when {
        step.status == StepStatus.WIP ->
            SearchStepText.Searching(step.queries, isImageSearchKind(step.kind))

        failed && !streaming && replyStopped -> SearchStepText.Stopped
        failed -> SearchStepText.Failed
        step.results.isEmpty() -> SearchStepText.NoResult(isDeepSearchKind(step.kind))
        else -> SearchStepText.Results(step.results.size, isDeepSearchKind(step.kind))
    }
}

const val SEARCH_INTRO: String = "搜索"
const val IMAGE_SEARCHING: String = "图像搜索..."
const val SEARCHING: String = "搜索中..."
const val SEARCH_FAILED: String = "联网搜索暂不可用"

fun searchNoResultLabel(deep: Boolean): String =
    if (deep) "未搜索到合适内容" else "未搜索到相关内容"

fun searchResultsLabel(count: Int, deep: Boolean): String = when {
    deep && count == 1 -> "搜索到 1 个网页"
    deep -> "搜索到 $count 个网页"
    count == 1 -> "已阅读 1 个网页"
    else -> "已阅读 $count 个网页"
}

const val OPEN_FAILED: String = "浏览页面失败"
const val VIEW_ALL: String = "查看全部"
const val FIND_INTRO: String = "查找关键词"
const val FIND_FAILED: String = "查找失败"
const val READING_LINK: String = "正在阅读"
const val SANDBOX_STEP: String = "创建沙箱"

/** 边想边搜打开的网页里最多直接列出的页面数，多出的收进「查看全部」。 */
const val OPEN_ROW_PAGE_LIMIT: Int = 5

fun openPagesLabel(count: Int): String = if (count == 1) "浏览 1 个页面" else "浏览 $count 个页面"

/** 命令结束后的状态说明；运行中或正常结束时为 null。 */
sealed interface CommandOutcome {
    data object TimedOut : CommandOutcome
    data object Stopped : CommandOutcome

    /** 退出码不为 0。 */
    data class ExitCode(val code: Int) : CommandOutcome
    data object Failed : CommandOutcome
}

fun commandOutcome(step: ReplyStep.Command): CommandOutcome? = when {
    step.status == CommandStatus.WIP -> null
    step.status == CommandStatus.TIMEOUT -> CommandOutcome.TimedOut
    step.status == CommandStatus.STOPPED -> CommandOutcome.Stopped
    step.exitCode != null && step.exitCode != 0 -> CommandOutcome.ExitCode(step.exitCode)
    step.status == CommandStatus.FAILED -> CommandOutcome.Failed
    else -> null
}

fun commandOutcomeLabel(outcome: CommandOutcome): String = when (outcome) {
    CommandOutcome.TimedOut -> "已超时"
    CommandOutcome.Stopped -> "已停止"
    is CommandOutcome.ExitCode -> "退出码 ${outcome.code}"
    CommandOutcome.Failed -> "执行失败"
}

private val COMMAND_LINE_BREAKS = Regex("\\s*[\\r\\n]+\\s*")

/** 标题在一行里显示完整命令：换行连同两侧缩进合成一个空格，制表符换成空格。 */
fun commandTitle(command: String): String =
    COMMAND_LINE_BREAKS.replace(command, " ").replace('\t', ' ')

/** 用时：不足一秒按毫秒，超过按秒保留一位小数。 */
fun formatDuration(ms: Long): String =
    if (ms < 1000) "${ms}ms" else String.format(Locale.ROOT, "%.1fs", ms / 1000.0)
