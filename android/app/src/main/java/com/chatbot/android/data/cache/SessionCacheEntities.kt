package com.chatbot.android.data.cache

import androidx.room.Entity
import androidx.room.PrimaryKey
import com.chatbot.android.domain.SessionSummary

/** 抽屉里的会话摘要；字段与 `SessionSummary` 一致。 */
@Entity(tableName = "session_summaries")
data class SessionSummaryEntity(
    @PrimaryKey val id: String,
    val title: String,
    val createdAt: Long,
    val updatedAt: Long,
)

/**
 * 最近打开会话的完整 JSON。[json] 是规范化后的服务端 `Session` 原文，
 * [savedAt] 记录写入时间，[lastOpenedAt] 用于找出冷启动要还原的会话。
 */
@Entity(tableName = "session_snapshots")
data class SessionSnapshotEntity(
    @PrimaryKey val id: String,
    val json: String,
    val savedAt: Long,
    val lastOpenedAt: Long,
)

fun SessionSummaryEntity.toSummary(): SessionSummary =
    SessionSummary(id = id, title = title, createdAt = createdAt, updatedAt = updatedAt)

fun SessionSummary.toEntity(): SessionSummaryEntity =
    SessionSummaryEntity(
        id = id,
        title = title,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )
