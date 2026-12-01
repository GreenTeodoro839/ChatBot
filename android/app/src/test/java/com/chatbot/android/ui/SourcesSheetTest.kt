package com.chatbot.android.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.ZoneOffset
import java.util.TimeZone

/** 来源日期的显示：YYYY/MM/DD，解析不了的原样显示。 */
class SourcesSheetTest {

    @Test
    fun `rfc 3339 dates use the local calendar day`() {
        withZone(ZoneOffset.ofHours(8)) {
            assertEquals("2024/01/02", formatPublishedAt("2024-01-02T23:30:00+08:00"))
            // UTC 的下午四点半，在东八区已经是午夜过后。
            assertEquals("2024/01/03", formatPublishedAt("2024-01-02T16:30:00Z"))
            // UTC 的 1 月 2 日深夜，在东八区已经是 3 日。
            assertEquals("2024/01/03", formatPublishedAt("2024-01-02T17:00:00Z"))
        }
        withZone(ZoneOffset.UTC) {
            assertEquals("2024/01/02", formatPublishedAt("2024-01-02T17:00:00Z"))
            assertEquals("2024/01/02", formatPublishedAt("2024-01-02T23:30:00+08:00"))
        }
    }

    @Test
    fun `date-only values and unparseable text`() {
        withZone(ZoneOffset.UTC) {
            assertEquals("2024/01/02", formatPublishedAt(" 2024-01-02 "))
        }
        // 爬虫提取的原始日期解析不了：原样显示。
        assertEquals("2 hours ago", formatPublishedAt("2 hours ago"))
        assertEquals("2024年1月", formatPublishedAt("2024年1月"))
        assertEquals("", formatPublishedAt(null))
        assertEquals("", formatPublishedAt("   "))
    }

    private fun withZone(zone: ZoneOffset, block: () -> Unit) {
        val previous = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone(zone))
        try {
            block()
        } finally {
            TimeZone.setDefault(previous)
        }
    }
}
