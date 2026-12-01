package com.chatbot.android.domain

import java.time.Instant
import java.time.ZoneId
import kotlin.math.floor

/** 当前会话的流状态，与 conformance/fsm-model.ts 的 StreamState 一一对应。 */
enum class StreamState { Idle, Sending, Streaming, Reconnecting }

/** 草稿附件的上传状态；只有全部 [AttachmentUploadState.Done] 才能发送。 */
sealed interface AttachmentUploadState {
    data object Uploading : AttachmentUploadState

    data object Done : AttachmentUploadState

    data class Failed(
        val message: String,
        val retryable: Boolean = true,
    ) : AttachmentUploadState
}

/**
 * 还没发送的附件。[id] 同时是上传到 `/api/files/:id` 的文件 id；
 * [localPreviewPath] 是端侧准备好的本地文件：图片压缩后就是它，界面直接拿它预览；
 * 非图片附件也记着它，附件从草稿里删掉时把这个文件清掉。
 */
data class DraftAttachment(
    val id: String,
    val name: String,
    val size: Long,
    val isImage: Boolean,
    val mimeType: String,
    val localPreviewPath: String? = null,
    val uploadState: AttachmentUploadState = AttachmentUploadState.Uploading,
)

/**
 * `ChatScreen` 订阅的唯一状态快照。`ChatSessionController` 只通过替换这个
 * 不可变对象来更新界面，界面不直接持有会话 JSON。
 */
data class ChatUiState(
    val sessions: List<SessionSummary> = emptyList(),
    val sessionsLoading: Boolean = false,
    val drawerSearchQuery: String = "",
    /** null 表示还没落盘的新对话。 */
    val activeSessionId: String? = null,
    val activeSessionTitle: String = "",
    /** 当前分支上的可见消息，用户消息与助手回复按顺序排列。 */
    val messages: List<Message> = emptyList(),
    /** 当前会话里每条消息的兄弟版本信息，键是消息 id。 */
    val messageVersions: Map<String, MessageVersions> = emptyMap(),
    val streamState: StreamState = StreamState.Idle,
    val activeTurnId: String? = null,
    val activeReplyId: String? = null,
    val draftText: String = "",
    val draftAttachments: List<DraftAttachment> = emptyList(),
    val models: ModelsResponse? = null,
    val selectedModel: ModelRef? = null,
    val reasoningLevel: ReasoningLevel = ReasoningLevel.OFF,
    val webSearchEnabled: Boolean = false,
    /** 最近一次请求因断网失败；恢复联网后任何成功的请求都会清掉它。 */
    val isOffline: Boolean = false,
    val errorBanner: String? = null,
) {
    val isBusy: Boolean get() = streamState != StreamState.Idle

    val hasAvailableModel: Boolean
        get() = models?.providers?.any { provider -> provider.models.any { it.available } } == true

    val selectedModelInfo: ModelInfo?
        get() {
            val selected = selectedModel ?: return null
            return models?.providers
                ?.firstOrNull { it.name == selected.provider }
                ?.models
                ?.firstOrNull { it.name == selected.name }
        }

    /** 有文字或至少一个附件即可发送，但所有附件必须已经上传成功。 */
    val canSend: Boolean
        get() = !isBusy &&
            selectedModelInfo?.available == true &&
            (draftText.isNotBlank() || draftAttachments.isNotEmpty()) &&
            draftAttachments.all { it.uploadState == AttachmentUploadState.Done }

    val filteredSessions: List<SessionSummary>
        get() {
            val query = drawerSearchQuery.trim()
            return if (query.isEmpty()) {
                sessions
            } else {
                sessions.filter { it.title.contains(query, ignoreCase = true) }
            }
        }
}

/** 抽屉里的时间分组，标签与 Web 端 sessionGroups.ts 一致。 */
data class SessionTimeGroup(val label: String, val sessions: List<SessionSummary>)

private const val DAY_MS = 86_400_000.0

/**
 * 按 `updatedAt` 降序分成「今天 / 昨天 / 7 天内 / 30 天内 / YYYY-MM」。
 *
 * 判定方式与 Web 的 `groupSessions()` 一致：用本地时区的当天零点计算相差天数，
 * 超过 30 天的会话按本地年月分组。输入会先按 `updatedAt` 降序排序。
 */
fun groupSessionsByTime(
    sessions: List<SessionSummary>,
    nowMs: Long,
    zoneId: ZoneId = ZoneId.systemDefault(),
): List<SessionTimeGroup> {
    val groups = mutableListOf<SessionTimeGroup>()
    for (session in sessions.sortedByDescending { it.updatedAt }) {
        val date = Instant.ofEpochMilli(session.updatedAt).atZone(zoneId).toLocalDate()
        val startOfDay = date.atStartOfDay(zoneId).toInstant().toEpochMilli()
        val diff = floor((nowMs - startOfDay) / DAY_MS).toLong()
        val label = when {
            diff <= 0 -> "今天"
            diff <= 1 -> "昨天"
            diff < 7 -> "7 天内"
            diff < 30 -> "30 天内"
            else -> monthKey(date.year, date.monthValue)
        }
        val last = groups.lastOrNull()
        if (last != null && last.label == label) {
            groups[groups.size - 1] = last.copy(sessions = last.sessions + session)
        } else {
            groups += SessionTimeGroup(label = label, sessions = listOf(session))
        }
    }
    return groups
}

private fun monthKey(year: Int, month: Int): String =
    "${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}"
