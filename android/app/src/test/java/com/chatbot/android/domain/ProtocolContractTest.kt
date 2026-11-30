package com.chatbot.android.domain

import java.io.File
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 协议契约：conformance/protocol-manifest.json 是 shared/ 与 server 路由的规范化快照，
 * 这里断言 Kotlin 侧覆盖清单里的全部 9 组字面量和 28 条路由，不多不少。
 */
class ProtocolContractTest {
    private val manifest: Manifest = ProtocolJson.lenient.decodeFromJsonElement(
        Manifest.serializer(),
        ProtocolJson.lenient.parseToJsonElement(conformanceFile("protocol-manifest.json")),
    )

    @Test
    fun `manifest has exactly the nine literal groups`() {
        assertEquals(
            setOf(
                "ChatCommand.op",
                "ChatErrorKind",
                "ChatEvent.type",
                "MemoryClearScope",
                "ReasoningLevel",
                "ReplyBlock.type",
                "ReplyStatus",
                "ReplyStopReason",
                "ToolStatus",
            ),
            manifest.enums.keys,
        )
    }

    @Test
    fun `kotlin protocol literals match the manifest exactly`() {
        val actual = mapOf(
            "ChatEvent.type" to
                (sealedSerialNames(ChatEvent.serializer()) - UNKNOWN_EVENT_SERIAL_NAME),
            "ChatCommand.op" to sealedSerialNames(ChatCommand.serializer()),
            "ReplyBlock.type" to sealedSerialNames(ReplyBlock.serializer()),
            "ChatErrorKind" to enumSerialNames(ChatErrorKind.serializer()),
            "MemoryClearScope" to enumSerialNames(MemoryClearScope.serializer()),
            "ReasoningLevel" to enumSerialNames(ReasoningLevel.serializer()),
            "ReplyStatus" to enumSerialNames(ReplyStatus.serializer()),
            "ReplyStopReason" to enumSerialNames(ReplyStopReason.serializer()),
            "ToolStatus" to enumSerialNames(ToolStatus.serializer()),
        )
        assertEquals(manifest.enums.keys, actual.keys)
        for ((group, values) in actual) {
            assertEquals(
                "$group 与 conformance/protocol-manifest.json 不一致",
                manifest.enums.getValue(group).toSet(),
                values,
            )
        }
    }

    @Test
    fun `android routes plus web-only routes cover the server exactly`() {
        val manifestRoutes = manifest.routes.map { "${it.method} ${it.path}" }.toSet()
        val supported = ApiRoutes.supported.map { it.toString() }.toSet()
        val webOnly = ApiRoutes.webOnly.map { it.toString() }.toSet()

        assertEquals(28, manifestRoutes.size)
        assertEquals(23, ApiRoutes.supported.size)
        assertEquals(5, ApiRoutes.webOnly.size)
        assertEquals("supported 与 webOnly 不应重叠", emptySet<String>(), supported intersect webOnly)
        assertEquals("支持集合 ∪ Web-only 集合必须等于清单路由", manifestRoutes, supported + webOnly)
        assertTrue(
            "Web-only 路由应全部是导入接口",
            ApiRoutes.webOnly.all { it.path.startsWith("/api/imports") },
        )
    }

    @Test
    fun `lenient json turns unknown event types into the unknown subtype`() {
        val event = ProtocolJson.lenient.decodeFromString(
            ChatEvent.serializer(),
            """{"type":"future_event","index":0,"delta":"未来协议"}""",
        )
        assertSame(ChatEvent.Unknown, event)
    }

    @Test
    fun `strict json rejects unknown event types`() {
        assertThrows(SerializationException::class.java) {
            ProtocolJson.strict.decodeFromString(
                ChatEvent.serializer(),
                """{"type":"future_event","index":0}""",
            )
        }
    }

    @Test
    fun `strict json rejects unknown fields on known events`() {
        assertThrows(SerializationException::class.java) {
            ProtocolJson.strict.decodeFromString(
                ChatEvent.serializer(),
                """{"type":"text_delta","index":0,"delta":"x","future":true}""",
            )
        }
    }

    @Test
    fun `lenient json ignores unknown fields on known events`() {
        val event = ProtocolJson.lenient.decodeFromString(
            ChatEvent.serializer(),
            """{"type":"text_delta","index":3,"delta":"x","future":true}""",
        )
        assertEquals(ChatEvent.TextDelta(index = 3, delta = "x"), event)
    }

    @Test
    fun `messages and commands use their wire fields`() {
        val user = ProtocolJson.strict.decodeFromString(
            UserMessage.serializer(),
            """{"id":"u1","role":"user","content":"你好","files":[],"createdAt":1}""",
        )
        assertEquals("user", user.role)

        val message = ProtocolJson.strict.decodeFromString(
            Message.serializer(),
            """{"id":"a1","role":"assistant","createdAt":2,"model":null,""" +
                """"status":"done","blocks":[{"type":"text","text":"hi"}],"replay":null}""",
        )
        assertTrue(message is AssistantMessage)

        val command = ProtocolJson.strict.decodeFromString(
            ChatCommand.serializer(),
            """{"op":"send","sessionId":"s1","replyId":"r1",""" +
                """"model":{"provider":"DeepSeek","name":"DeepSeek V4.1 Flash"},""" +
                """"reasoning":"off","tools":{"web":false},""" +
                """"client":{"timeZone":"Asia/Shanghai","locale":"zh-CN","reminder":""},""" +
                """"question":{"id":"u1","role":"user","content":"你好","files":[],"createdAt":1}}""",
        )
        assertTrue(command is ChatCommand.Send)
        val encoded = ProtocolJson.strict.encodeToString(ChatCommand.serializer(), command)
        assertTrue("命令必须带 op 判别字段：$encoded", encoded.contains("\"op\":\"send\""))
        assertTrue("提问必须带 role 字段：$encoded", encoded.contains("\"role\":\"user\""))
    }

    private fun sealedSerialNames(serializer: KSerializer<*>): Set<String> {
        val descriptor = serializer.descriptor
        val valueIndex = descriptor.getElementIndex("value")
        check(valueIndex >= 0) { "sealed 描述符缺少 value 元素：${descriptor.serialName}" }
        val value = descriptor.getElementDescriptor(valueIndex)
        return (0 until value.elementsCount).map { value.getElementName(it) }.toSet()
    }

    private fun enumSerialNames(serializer: KSerializer<*>): Set<String> {
        val descriptor = serializer.descriptor
        return (0 until descriptor.elementsCount).map { descriptor.getElementName(it) }.toSet()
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
    private data class Manifest(
        val version: Int,
        val enums: Map<String, List<String>>,
        val routes: List<Route>,
    )

    @Serializable
    private data class Route(val method: String, val path: String)

    private companion object {
        const val UNKNOWN_EVENT_SERIAL_NAME = "__unknown__"
    }
}
