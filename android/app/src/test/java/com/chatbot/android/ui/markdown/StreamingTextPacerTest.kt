package com.chatbot.android.ui.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.roundToLong

/**
 * 打字机节奏的纯逻辑：小积压时的稳定速度、大积压时的追赶、目标的缩短，
 * 以及不拆开 UTF-16 代理对。
 */
class StreamingTextPacerTest {

    /**
     * 模拟一段流式输出：目标每 [arriveMs] 来一个字，界面每 [frameMs] 走一帧，
     * 每帧的零头留到下一帧。返回最终的显示进度和过程中最大的落后量。
     */
    private fun simulate(totalChars: Int, arriveMs: Int, frameMs: Int): Pair<Int, Int> {
        var displayed = 0
        var credit = 0.0
        var maxLag = 0
        var time = 0L
        val targetLength = totalChars
        while (displayed < targetLength) {
            time += frameMs
            val target = (time / arriveMs).toInt().coerceAtMost(targetLength)
            credit += frameMs
            val next = nextTypewriterLength(displayed, target, credit.roundToLong())
            if (next != displayed) {
                credit -= typewriterElapsedMs(displayed, next, target)
                displayed = next
            } else if (displayed == target) {
                credit = 0.0
            }
            maxLag = maxOf(maxLag, target - displayed)
        }
        return displayed to maxLag
    }

    @Test
    fun `never passes the target and returns it at once when overshooting`() {
        assertEquals(10, nextTypewriterLength(10, 10, dtMs = 1_000))
        assertEquals(3, nextTypewriterLength(50, 3, dtMs = 16))
        assertEquals(1_000, nextTypewriterLength(0, 1_000, dtMs = 10_000))
    }

    @Test(timeout = 10_000)
    fun `small backlog streams at the base speed regardless of refresh rate`() {
        // 每秒 55 个字：18ms 后出第一个字，36ms 还是 1 个，37ms 出第二个。
        assertEquals(0, nextTypewriterLength(0, 5, dtMs = 17))
        assertEquals(1, nextTypewriterLength(0, 5, dtMs = 19))
        assertEquals(1, nextTypewriterLength(0, 5, dtMs = 36))
        assertEquals(2, nextTypewriterLength(0, 5, dtMs = 37))
        assertEquals(55.0, typewriterCharsPerSecond(0, 5), 1e-9)

        // 模型每 40ms 出一个字：60Hz 和 120Hz 都跟得上，最多落后 2 个字。
        for (frameMs in listOf(8, 17)) {
            val (displayed, maxLag) = simulate(totalChars = 100, arriveMs = 40, frameMs = frameMs)
            assertEquals(100, displayed)
            assertTrue("frame $frameMs lag $maxLag", maxLag <= 2)
        }
    }

    @Test(timeout = 10_000)
    fun `a fast model is followed with a small steady lag on 60Hz and 120Hz`() {
        // 模型每 10ms 出一个字（每秒 100 个）：界面不会越落越远，落后量停在十几个字以内。
        val (at120, lag120) = simulate(totalChars = 200, arriveMs = 10, frameMs = 8)
        val (at60, lag60) = simulate(totalChars = 200, arriveMs = 10, frameMs = 17)
        assertEquals(200, at120)
        assertEquals(200, at60)
        assertTrue("lag $lag120 / $lag60", lag120 <= 16 && lag60 <= 16)
    }

    @Test
    fun `large backlog is revealed faster than a small one`() {
        val huge = nextTypewriterLength(0, 5_000, dtMs = 16)
        val medium = nextTypewriterLength(0, 300, dtMs = 16)
        assertEquals(1, nextTypewriterLength(0, 10, dtMs = 16))
        assertTrue(medium > 10)
        assertTrue(huge > medium)
        // 追赶是越追越慢的：积压变小之后，同一帧里放出的字也变少。
        val nextFrame = nextTypewriterLength(huge, 5_000, dtMs = 16) - huge
        assertTrue(nextFrame in 1 until huge)
        // 速度是积压的 8.5 倍，不低于每秒 55 个字。
        assertEquals(850.0, typewriterCharsPerSecond(0, 100), 1e-9)
        assertEquals(55.0, typewriterCharsPerSecond(0, 4), 1e-9)
    }

    @Test(timeout = 10_000)
    fun `a burst is spread out instead of shown at once`() {
        // 一次性到齐 500 个字：160ms 时已放出大半，不到 0.7 秒全部放完。
        var length = 0
        var credit = 0.0
        var elapsed = 0
        var revealedAt160 = 0
        while (length < 500) {
            credit += 16
            val next = nextTypewriterLength(length, 500, credit.roundToLong())
            credit -= typewriterElapsedMs(length, next, 500)
            length = next
            elapsed += 16
            if (elapsed <= 160) {
                revealedAt160 = length
            }
        }
        assertTrue("revealed $revealedAt160 at 160ms", revealedAt160 > 250)
        assertTrue("took ${elapsed}ms", elapsed < 700)
    }

    @Test
    fun `shrinking target resets the displayed length immediately`() {
        // 重连回放后文本变短：直接跟上，不再逐字回退。
        assertEquals(40, nextTypewriterLength("a".repeat(40), 120, dtMs = 16))
        assertEquals(0, nextTypewriterLength("", 120, dtMs = 16))
        assertEquals(7, nextTypewriterLength("1234567", -3, dtMs = 1_000))
    }

    @Test
    fun `surrogate pairs are never split`() {
        // 「𝕏」占两个 UTF-16 单元：只显示到高代理时，连同低代理一起放出。
        val target = "a𝕏b"
        assertEquals(4, target.length)
        assertEquals(0, nextTypewriterLength(target, 0, dtMs = 5))
        assertEquals(1, nextTypewriterLength(target, 0, dtMs = 19))
        assertEquals(3, nextTypewriterLength(target, 1, dtMs = 19))
        assertEquals(4, nextTypewriterLength(target, 3, dtMs = 19))
        // 只按字符数算会停在 2，把代理对拆开；带文本的版本不会。
        assertEquals(2, nextTypewriterLength(1, 4, dtMs = 19))
    }

    @Test
    fun `elapsed time accounts for the characters just revealed`() {
        val periods = listOf(0, 1, 2).sumOf { typewriterPeriodMs(it, 10) }
        assertEquals(periods, typewriterElapsedMs(0, 3, 10), 1e-9)
        assertEquals(0.0, typewriterElapsedMs(5, 5, 10), 0.0)
        // 没有积压时不需要等。
        assertEquals(0.0, typewriterPeriodMs(10, 10), 0.0)
    }
}
