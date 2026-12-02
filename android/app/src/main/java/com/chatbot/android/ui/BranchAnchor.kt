package com.chatbot.android.ui

import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.UserMessage

/**
 * 用户点了版本切换之后、等新版本排好的那一下：
 * [messageId] 是要切到的版本；[switcherTop] 是点下去时切换器顶边离屏幕顶边多少像素；
 * [placement] 是切换前目标版本切换器被摆放过的次数，用来等它换上新内容后重新摆好。
 * [switcherTop] 量不到时为 null，这时只保证不贴底，不补滚动量。
 */
internal data class PendingBranchAnchor(
    val messageId: String,
    val switcherTop: Int?,
    val placement: Int = 0,
)

/**
 * 切换后列表要补的滚动量，也就是 Web 的 `scroll.scrollTop += switcher.top - anchor.top`：
 * 新版本比旧版本长，切换器被推下去了，列表跟着往下滚同样的距离；更短时往回滚。
 * 正数往下滚，负数往上滚；前后有一个位置量不到时为 null。
 * 两个位置都是同一个切换器相对屏幕顶边的高度，切换前后各量一次。
 */
internal fun branchScrollDelta(anchorTop: Int?, switcherTop: Int?): Int? {
    if (anchorTop == null || switcherTop == null) {
        return null
    }
    return switcherTop - anchorTop
}

/**
 * 「什么时候贴底」的规则，对应 Web `MessageList.tsx` 里那段 `useLayoutEffect`：
 * 会话或最后一条提问变了（发出新消息、编辑提问、切换会话）就恢复贴底并跳到底部；
 * 但用户切换版本时不跳——哪怕换掉的就是最后一条提问，选择器也要留在原位。
 * 不依赖 Compose，可以在纯 JVM 里测试。
 */
internal class JumpTracker {
    /** 已经处理过的贴底时机。 */
    private var appliedKey: Pair<String?, String?>? = null

    /**
     * 列表内容变了。[key] 是会话 id 与最后一条提问的 id（见 [jumpKey]），
     * [branchSwitchPending] 表示这次变化是用户在切换版本。
     * 返回 true 表示要恢复贴底并跳到底部。
     */
    fun onContentChanged(key: Pair<String?, String?>, branchSwitchPending: Boolean): Boolean {
        val changed = appliedKey != key
        appliedKey = key
        return changed && !branchSwitchPending
    }
}

/** 贴底的触发时机：会话 id 与最后一条提问的 id。 */
internal fun jumpKey(state: ChatUiState): Pair<String?, String?> =
    state.activeSessionId to state.messages.lastOrNull { it is UserMessage }?.id
