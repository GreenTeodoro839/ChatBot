package com.chatbot.android.data.cache

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase

@Database(
    entities = [SessionSummaryEntity::class, SessionSnapshotEntity::class],
    version = 1,
    exportSchema = false,
)
abstract class SessionCacheDatabase : RoomDatabase() {
    abstract fun sessionCacheDao(): SessionCacheDao

    companion object {
        private const val DATABASE_NAME = "session-cache.db"

        fun build(context: Context): SessionCacheDatabase =
            Room.databaseBuilder(
                context.applicationContext,
                SessionCacheDatabase::class.java,
                DATABASE_NAME,
            ).build()
    }
}
