package com.chatbot.android.data.cache

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface SessionCacheDao {
    @Query("SELECT * FROM session_summaries ORDER BY updatedAt DESC")
    suspend fun summaries(): List<SessionSummaryEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertSummaries(summaries: List<SessionSummaryEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertSummary(summary: SessionSummaryEntity)

    @Query("DELETE FROM session_summaries")
    suspend fun clearSummaries()

    @Query("DELETE FROM session_summaries WHERE id = :sessionId")
    suspend fun deleteSummary(sessionId: String)

    @Query("SELECT * FROM session_snapshots WHERE id = :sessionId")
    suspend fun snapshot(sessionId: String): SessionSnapshotEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun putSnapshot(snapshot: SessionSnapshotEntity)

    @Query("DELETE FROM session_snapshots WHERE id = :sessionId")
    suspend fun deleteSnapshot(sessionId: String)

    @Query("SELECT id FROM session_snapshots ORDER BY lastOpenedAt DESC LIMIT 1")
    suspend fun mostRecentSessionId(): String?

    @Query(
        "DELETE FROM session_snapshots WHERE id NOT IN " +
            "(SELECT id FROM session_snapshots ORDER BY lastOpenedAt DESC LIMIT :keep)",
    )
    suspend fun pruneSnapshots(keep: Int)

    @Query("DELETE FROM session_snapshots")
    suspend fun clearSnapshots()
}
