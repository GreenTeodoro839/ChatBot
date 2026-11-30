package com.chatbot.android.domain

import java.io.File
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * 跨语言一致性：conformance/vectors.json 由 TypeScript 参考实现生成，
 * 这里逐条执行 Kotlin 实现，把结果序列化成规范 JSON 与预期逐字段比对。
 * 所有 78 组用例都必须跑，不允许跳过。
 */
class ConformanceVectorTest {
    private val vectors: Vectors = ProtocolJson.lenient.decodeFromJsonElement(
        Vectors.serializer(),
        ProtocolJson.lenient.parseToJsonElement(conformanceFile("vectors.json")),
    )

    @Test
    fun `vector counts match the generator`() {
        val counts = vectors.counts
        assertEquals(35, counts.applyEvent)
        assertEquals(35, vectors.applyEvent.cases.size)
        assertEquals(30, counts.applyEventFuzz)
        assertEquals(30, vectors.applyEvent.cases.count { it.seed != null })
        assertEquals(5, counts.settleReply)
        assertEquals(5, vectors.settleReply.cases.size)
        assertEquals(3, counts.normalizeSession)
        assertEquals(3, vectors.sessionTree.normalizeSession.cases.size)
        assertEquals(4, counts.getVisibleMessages)
        assertEquals(4, vectors.sessionTree.getVisibleMessages.cases.size)
        assertEquals(4, counts.appendBranch)
        assertEquals(4, vectors.sessionTree.appendBranch.cases.size)
        assertEquals(6, counts.selectVersion)
        assertEquals(6, vectors.sessionTree.selectVersion.cases.size)
        assertEquals(21, counts.textTrimming)
        assertEquals(21, vectors.textTrimming.cases.size)
        assertEquals(
            78,
            counts.applyEvent +
                counts.settleReply +
                counts.normalizeSession +
                counts.getVisibleMessages +
                counts.appendBranch +
                counts.selectVersion +
                counts.textTrimming,
        )
    }

    @Test
    fun `applyEvent matches the typescript reference for every step`() {
        var executed = 0
        for (case in vectors.applyEvent.cases) {
            assertEquals(
                "${case.name} 的 events 与 steps 数量不一致",
                case.events.size,
                case.steps.size,
            )
            val blockIndexes = mutableMapOf<Int, Int>()
            for (pair in case.blockIndexes) {
                assertEquals("${case.name} 的 blockIndexes 项应为 [index, block]", 2, pair.size)
                blockIndexes[pair[0]] = pair[1]
            }
            var current = case.initial
            case.events.forEachIndexed { stepIndex, step ->
                current = ReplyReducer.applyEvent(current, step.event, step.now, blockIndexes)
                val expected = case.steps[stepIndex].expected
                assertJsonEquals(
                    "applyEvent/${case.name} 第 $stepIndex 步（${step.event::class.simpleName}）",
                    expected,
                    ReplyJson.encode(current),
                )
            }
            assertJsonEquals(
                "applyEvent/${case.name} 最终结果",
                case.expected,
                ReplyJson.encode(current),
            )
            val actualIndexes = blockIndexes.entries
                .sortedBy { it.key }
                .map { listOf(it.key, it.value) }
            assertEquals(
                "applyEvent/${case.name} 的 blockIndexes",
                case.expectedBlockIndexes,
                actualIndexes,
            )
            executed += 1
        }
        assertEquals(35, executed)
    }

    @Test
    fun `settleReply matches the typescript reference`() {
        var executed = 0
        for (case in vectors.settleReply.cases) {
            val actual = ReplyReducer.settleReply(
                reply = case.reply,
                status = settleStatus(case.status),
                now = case.now,
                error = case.error,
            )
            assertJsonEquals("settleReply/${case.name}", case.expected, ReplyJson.encode(actual))
            executed += 1
        }
        assertEquals(5, executed)
    }

    @Test
    fun `session tree matches the typescript reference`() {
        var executed = 0
        for (case in vectors.sessionTree.normalizeSession.cases) {
            assertJsonEquals(
                "normalizeSession/${case.name}",
                case.expected,
                SessionTree.normalizeSession(case.input.jsonObject),
            )
            executed += 1
        }
        for (case in vectors.sessionTree.getVisibleMessages.cases) {
            assertJsonEquals(
                "getVisibleMessages/${case.name}",
                case.expected,
                JsonArray(SessionTree.getVisibleMessages(case.input.jsonObject)),
            )
            executed += 1
        }
        for (case in vectors.sessionTree.appendBranch.cases) {
            val messages = case.messages.jsonArray.map { it.jsonObject }
            assertJsonEquals(
                "appendBranch/${case.name}",
                case.expected,
                SessionTree.appendBranch(case.input.jsonObject, case.parentId, messages),
            )
            executed += 1
        }
        for (case in vectors.sessionTree.selectVersion.cases) {
            assertJsonEquals(
                "selectVersion/${case.name}",
                case.expected,
                SessionTree.selectVersion(case.input.jsonObject, case.messageId),
            )
            executed += 1
        }
        assertEquals(17, executed)
    }

    @Test
    fun `text trimming matches the typescript reference`() {
        var executed = 0
        for (case in vectors.textTrimming.cases) {
            val actual = when (case.operation) {
                "stripCitations" -> stripCitations(case.input)
                "stripCitationMentions" -> stripCitationMentions(case.input)
                "stripPartialCitation" -> stripPartialCitation(case.input)
                else -> throw AssertionError("未知的文本操作：${case.operation}")
            }
            assertEquals("textTrimming/${case.name}", case.expected, actual)
            executed += 1
        }
        assertEquals(21, executed)
    }

    private fun settleStatus(value: String): ReplyStatus = when (value) {
        "done" -> ReplyStatus.DONE
        "stopped" -> ReplyStatus.STOPPED
        "error" -> ReplyStatus.ERROR
        else -> throw AssertionError("未知的 settleReply 状态：$value")
    }

    private fun assertJsonEquals(context: String, expected: JsonElement, actual: JsonElement) {
        if (expected == actual) {
            return
        }
        fail(
            "$context 不一致：${firstDifference(expected, actual, "$")}\n" +
                "预期：$expected\n实际：$actual",
        )
    }

    private fun firstDifference(expected: JsonElement, actual: JsonElement, path: String): String {
        if (expected is JsonObject && actual is JsonObject) {
            for (key in (expected.keys + actual.keys).sorted()) {
                if (!expected.containsKey(key)) {
                    return "$path.$key 多出"
                }
                if (!actual.containsKey(key)) {
                    return "$path.$key 缺失"
                }
                val difference = firstDifference(expected.getValue(key), actual.getValue(key), "$path.$key")
                if (difference.isNotEmpty()) {
                    return difference
                }
            }
            return if (expected == actual) "" else "$path 对象内容不同"
        }
        if (expected is JsonArray && actual is JsonArray) {
            if (expected.size != actual.size) {
                return "$path 长度 ${expected.size} != ${actual.size}"
            }
            for (index in expected.indices) {
                val difference = firstDifference(expected[index], actual[index], "$path[$index]")
                if (difference.isNotEmpty()) {
                    return difference
                }
            }
            return if (expected == actual) "" else "$path 数组内容不同"
        }
        return if (expected == actual) "" else "$path 值 $expected != $actual"
    }

    private fun conformanceFile(name: String): String {
        val file = File("../../conformance/$name")
        assertTrue(
            "找不到 ${file.absolutePath}；单测工作目录是 ${File(".").absolutePath}",
            file.isFile,
        )
        return file.readText()
    }

    @Serializable
    private data class Vectors(
        val version: Int,
        val counts: Counts,
        val applyEvent: ApplyEventSection,
        val settleReply: SettleSection,
        val sessionTree: SessionTreeSection,
        val textTrimming: TextSection,
    )

    @Serializable
    private data class Counts(
        val applyEvent: Int,
        val applyEventFuzz: Int,
        val settleReply: Int,
        val normalizeSession: Int,
        val getVisibleMessages: Int,
        val appendBranch: Int,
        val selectVersion: Int,
        val textTrimming: Int,
    )

    @Serializable
    private data class ApplyEventSection(val cases: List<ApplyEventCase>)

    @Serializable
    private data class ApplyEventCase(
        val name: String,
        val seed: Int? = null,
        val initial: AssistantMessage,
        val blockIndexes: List<List<Int>>,
        val events: List<EventStep>,
        val steps: List<StepExpected>,
        val expected: JsonElement,
        val expectedBlockIndexes: List<List<Int>>,
    )

    @Serializable
    private data class EventStep(val event: ChatEvent, val now: Long)

    @Serializable
    private data class StepExpected(val expected: JsonElement)

    @Serializable
    private data class SettleSection(val cases: List<SettleCase>)

    @Serializable
    private data class SettleCase(
        val name: String,
        val reply: AssistantMessage,
        val status: String,
        val now: Long,
        val error: ReplyError? = null,
        val expected: JsonElement,
    )

    @Serializable
    private data class SessionTreeSection(
        val normalizeSession: NormalizeSection,
        val getVisibleMessages: VisibleSection,
        val appendBranch: AppendSection,
        val selectVersion: SelectSection,
    )

    @Serializable
    private data class NormalizeSection(val cases: List<NormalizeCase>)

    @Serializable
    private data class NormalizeCase(
        val name: String,
        val input: JsonElement,
        val expected: JsonElement,
    )

    @Serializable
    private data class VisibleSection(val cases: List<VisibleCase>)

    @Serializable
    private data class VisibleCase(
        val name: String,
        val input: JsonElement,
        val expected: JsonElement,
    )

    @Serializable
    private data class AppendSection(val cases: List<AppendCase>)

    @Serializable
    private data class AppendCase(
        val name: String,
        val input: JsonElement,
        val parentId: String?,
        val messages: JsonElement,
        val expected: JsonElement,
    )

    @Serializable
    private data class SelectSection(val cases: List<SelectCase>)

    @Serializable
    private data class SelectCase(
        val name: String,
        val input: JsonElement,
        val messageId: String,
        val expected: JsonElement,
    )

    @Serializable
    private data class TextSection(val cases: List<TextCase>)

    @Serializable
    private data class TextCase(
        val name: String,
        val operation: String,
        val input: String,
        val expected: String,
    )
}
