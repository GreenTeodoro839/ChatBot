package com.chatbot.android.data.cache

import androidx.room.withTransaction
import com.chatbot.android.domain.ProtocolJson
import com.chatbot.android.domain.SessionSummary
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** Room 实现：摘要整表替换，快照按会话 id 覆盖并只保留最近 [MAX_SNAPSHOTS] 份。 */
class RoomSessionCache(
    private val database: SessionCacheDatabase,
    private val dao: SessionCacheDao = database.sessionCacheDao(),
) : SessionCache {
    override suspend fun getSummaries(): List<SessionSummary> =
        dao.summaries().map { it.toSummary() }

    override suspend fun replaceSummaries(summaries: List<SessionSummary>) {
        database.withTransaction {
            dao.clearSummaries()
            dao.insertSummaries(summaries.map { it.toEntity() })
        }
    }

    override suspend fun upsertSummary(summary: SessionSummary) {
        dao.upsertSummary(summary.toEntity())
    }

    override suspend fun deleteSummary(sessionId: String) {
        dao.deleteSummary(sessionId)
    }

    override suspend fun getSnapshot(sessionId: String): JsonObject? {
        val stored = dao.snapshot(sessionId) ?: return null
        return runCatching {
            ProtocolJson.lenient.parseToJsonElement(stored.json).jsonObject
        }.getOrNull()
    }

    override suspend fun saveSnapshot(
        sessionId: String,
        sessionJson: JsonObject,
        savedAt: Long,
    ) {
        dao.putSnapshot(
            SessionSnapshotEntity(
                id = sessionId,
                json = sessionJson.toString(),
                savedAt = savedAt,
                lastOpenedAt = savedAt,
            ),
        )
        dao.pruneSnapshots(MAX_SNAPSHOTS)
    }

    override suspend fun deleteSnapshot(sessionId: String) {
        dao.deleteSnapshot(sessionId)
    }

    override suspend fun getMostRecentSessionId(): String? = dao.mostRecentSessionId()

    override suspend fun clear() {
        database.withTransaction {
            dao.clearSummaries()
            dao.clearSnapshots()
        }
    }

    private companion object {
        const val MAX_SNAPSHOTS = 50
    }
}
