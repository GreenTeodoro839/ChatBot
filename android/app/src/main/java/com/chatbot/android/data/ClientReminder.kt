package com.chatbot.android.data

import com.chatbot.android.domain.ClientSettings
import java.time.ZonedDateTime
import java.time.format.TextStyle
import java.util.Locale

/**
 * `client.reminder` 的 Android 版，格式对齐 Web 的 `createLatestReminder()`：
 *
 * `日期,星期,位置,平台,语言`
 *
 * 例如 `2026-12-01,星期二,,Android,中文`。位置在原生端没有采集，留空，和 Web
 * 拿不到定位时一致；平台固定 `Android`，后端只把它原样放进系统提示词。
 *
 * 纯 Kotlin/Java 实现，不碰 Android SDK，可在 JVM 单测里固定时间和时区验证。
 */
object ClientReminder {
    const val PLATFORM = "Android"

    fun create(
        now: ZonedDateTime = ZonedDateTime.now(),
        locale: Locale = Locale.getDefault(),
        location: String = "",
    ): ClientSettings = ClientSettings(
        timeZone = now.zone.id,
        locale = locale.toLanguageTag(),
        reminder = listOf(
            formatDate(now),
            now.dayOfWeek.getDisplayName(TextStyle.FULL, locale),
            location,
            PLATFORM,
            languageLabel(locale),
        ).joinToString(","),
    )

    private fun formatDate(now: ZonedDateTime): String =
        "${now.year.toString().padStart(4, '0')}-" +
            "${now.monthValue.toString().padStart(2, '0')}-" +
            now.dayOfMonth.toString().padStart(2, '0')

    private fun languageLabel(locale: Locale): String =
        if (locale.language == "zh") "中文" else "English"
}
