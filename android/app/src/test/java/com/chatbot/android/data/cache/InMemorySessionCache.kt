package com.chatbot.android.data.cache

import com.chatbot.android.domain.SessionSummary
import kotlinx.serialization.json.JsonObject

/** 纯 JVM 的内存缓存，字段语义与 [SessionCache] 的 Room 实现一致。 */
class InMemorySessionCache : SessionCache {
    private val summaries = linkedMapOf<String, SessionSummary>()
    private val snapshots = linkedMapOf<String, Stored>()

    private data class Stored(val json: JsonObject, val lastOpenedAt: Long)

    override suspend fun getSummaries(): List<SessionSummary> =
        summaries.values.sortedByDescending { it.updatedAt }

    override suspend fun replaceSummaries(summaries: List<SessionSummary>) {
        this.summaries.clear()
        for (summary in summaries) {
            this.summaries[summary.id] = summary
        }
    }

    override suspend fun upsertSummary(summary: SessionSummary) {
        summaries[summary.id] = summary
    }

    override suspend fun deleteSummary(sessionId: String) {
        summaries.remove(sessionId)
    }

    override suspend fun getSnapshot(sessionId: String): JsonObject? =
        snapshots[sessionId]?.json

    override suspend fun saveSnapshot(
        sessionId: String,
        sessionJson: JsonObject,
        savedAt: Long,
    ) {
        snapshots[sessionId] = Stored(sessionJson, savedAt)
    }

    override suspend fun deleteSnapshot(sessionId: String) {
        snapshots.remove(sessionId)
    }

    override suspend fun getMostRecentSessionId(): String? =
        snapshots.maxByOrNull { it.value.lastOpenedAt }?.key

    override suspend fun clear() {
        summaries.clear()
        snapshots.clear()
    }
}
