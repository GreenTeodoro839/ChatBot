package com.chatbot.android.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import java.io.File

/**
 * 生产环境的 [DataStore]：文件放在应用私有目录的 `datastore/` 下。
 *
 * 与 [ServerConfigStore] 分开，是为了让 Store 本身不依赖 Android Context，可以在
 * 纯 JVM 单测里用内存实现替换。
 */
fun serverConfigDataStore(
    context: Context,
    fileName: String = "server_config.preferences_pb",
): DataStore<Preferences> = PreferenceDataStoreFactory.create(
    produceFile = { File(context.filesDir, "datastore/$fileName") },
)
