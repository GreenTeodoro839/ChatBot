package com.chatbot.android.data

import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Test

class ClientReminderTest {
    private val now = ZonedDateTime.of(2026, 12, 1, 9, 30, 0, 0, ZoneId.of("Asia/Shanghai"))

    @Test
    fun `matches the web format in chinese`() {
        val settings = ClientReminder.create(now = now, locale = Locale.SIMPLIFIED_CHINESE)
        assertEquals("Asia/Shanghai", settings.timeZone)
        assertEquals("zh-CN", settings.locale)
        assertEquals("2026-12-01,星期二,,Android,中文", settings.reminder)
    }

    @Test
    fun `matches the web format in english`() {
        val settings = ClientReminder.create(now = now, locale = Locale.US)
        assertEquals("en-US", settings.locale)
        assertEquals("2026-12-01,Tuesday,,Android,English", settings.reminder)
    }

    @Test
    fun `includes a location when one is supplied`() {
        val settings = ClientReminder.create(
            now = now,
            locale = Locale.SIMPLIFIED_CHINESE,
            location = "上海",
        )
        assertEquals("2026-12-01,星期二,上海,Android,中文", settings.reminder)
    }
}
