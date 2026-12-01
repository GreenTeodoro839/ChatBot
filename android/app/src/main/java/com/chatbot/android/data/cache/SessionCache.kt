package com.chatbot.android.data.cache

import com.chatbot.android.domain.SessionSummary
import kotlinx.serialization.json.JsonObject

/**
 * 会话列表与最近会话详情的本地缓存。
 *
 * 接口只依赖纯 Kotlin 类型，生产实现是 Room，单测用内存实现；冷启动和切换会话时
 * 先同步出缓存内容，再由 `ChatSessionController` 在后台静默刷新。
 *
 * 快照保存的是服务端 `Session` 的完整 JSON（规范化之后），与服务端同构，
 * 不另设一套字段。
 */
interface SessionCache {
    suspend fun getSummaries(): List<SessionSummary>

    suspend fun replaceSummaries(summaries: List<SessionSummary>)

    suspend fun upsertSummary(summary: SessionSummary)

    suspend fun deleteSummary(sessionId: String)

    suspend fun getSnapshot(sessionId: String): JsonObject?

    suspend fun saveSnapshot(sessionId: String, sessionJson: JsonObject, savedAt: Long)

    suspend fun deleteSnapshot(sessionId: String)

    /** 最近一次打开（或同步）的会话 id，用于冷启动直接还原对话。 */
    suspend fun getMostRecentSessionId(): String?

    suspend fun clear()
}

/** 默认实现：不缓存任何东西。测试和未接入缓存的场景用它保持行为不变。 */
object NoOpSessionCache : SessionCache {
    override suspend fun getSummaries(): List<SessionSummary> = emptyList()

    override suspend fun replaceSummaries(summaries: List<SessionSummary>) = Unit

    override suspend fun upsertSummary(summary: SessionSummary) = Unit

    override suspend fun deleteSummary(sessionId: String) = Unit

    override suspend fun getSnapshot(sessionId: String): JsonObject? = null

    override suspend fun saveSnapshot(sessionId: String, sessionJson: JsonObject, savedAt: Long) = Unit

    override suspend fun deleteSnapshot(sessionId: String) = Unit

    override suspend fun getMostRecentSessionId(): String? = null

    override suspend fun clear() = Unit
}
