package com.chatbot.android.domain

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class BranchesTest {
    @Test
    fun `linear session without rootMessageId treats every message as its own version`() {
        val session = rawSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant"),
        )

        val versions = computeMessageVersions(session)

        assertEquals(listOf("u1", "a1"), versions.keys.toList())
        assertEquals(MessageVersions(listOf("u1"), 0), versions["u1"])
        assertEquals(MessageVersions(listOf("a1"), 0), versions["a1"])
    }

    @Test
    fun `normalized single branch has no sibling versions`() {
        val session = normalizedLinear(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant"),
        )

        val versions = computeMessageVersions(session)

        assertEquals(MessageVersions(listOf("u1"), 0), versions["u1"])
        assertEquals(MessageVersions(listOf("a1"), 0), versions["a1"])
    }

    @Test
    fun `regenerated assistant shares a version group with its sibling`() {
        val session = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
            message(id = "a2", role = "assistant", parent = "u1"),
        )

        val versions = computeMessageVersions(session)

        assertEquals(MessageVersions(listOf("a1", "a2"), 0), versions["a1"])
        assertEquals(MessageVersions(listOf("a1", "a2"), 1), versions["a2"])
        assertEquals(MessageVersions(listOf("u1"), 0), versions["u1"])
    }

    @Test
    fun `edited user message becomes a root-level sibling`() {
        val session = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
            message(id = "u2", role = "user"),
            message(id = "a2", role = "assistant", parent = "u2"),
        )

        val versions = computeMessageVersions(session)

        assertEquals(MessageVersions(listOf("u1", "u2"), 0), versions["u1"])
        assertEquals(MessageVersions(listOf("u1", "u2"), 1), versions["u2"])
        assertEquals(MessageVersions(listOf("a1"), 0), versions["a1"])
        assertEquals(MessageVersions(listOf("a2"), 0), versions["a2"])
    }

    @Test
    fun `nested branches keep their own sibling groups`() {
        val session = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
            message(id = "b1", role = "user", parent = "a1"),
            message(id = "a2", role = "assistant", parent = "u1"),
            message(id = "b2", role = "user", parent = "a2"),
        )

        val versions = computeMessageVersions(session)

        assertEquals(MessageVersions(listOf("a1", "a2"), 0), versions["a1"])
        assertEquals(MessageVersions(listOf("a1", "a2"), 1), versions["a2"])
        assertEquals(MessageVersions(listOf("b1"), 0), versions["b1"])
        assertEquals(MessageVersions(listOf("b2"), 0), versions["b2"])
        assertEquals(MessageVersions(listOf("u1"), 0), versions["u1"])
    }

    @Test
    fun `unchanged session reuses the previous map and version objects`() {
        val session = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
            message(id = "a2", role = "assistant", parent = "u1"),
        )
        val first = computeMessageVersions(session)

        val second = computeMessageVersions(session, first)

        assertSame(first, second)
        assertSame(first["a1"], second["a1"])
    }

    @Test
    fun `changing one group returns a new map and keeps stable siblings`() {
        val session = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
        )
        val first = computeMessageVersions(session)
        val grown = branchedSession(
            message(id = "u1", role = "user"),
            message(id = "a1", role = "assistant", parent = "u1"),
            message(id = "a2", role = "assistant", parent = "u1"),
        )

        val second = computeMessageVersions(grown, first)

        assertEquals(MessageVersions(listOf("a1", "a2"), 0), second["a1"])
        assertEquals(MessageVersions(listOf("a1", "a2"), 1), second["a2"])
    }

    // -----------------------------------------------------------------------

    private fun message(
        id: String,
        role: String,
        parent: String? = null,
    ): JsonObject = buildJsonObject {
        put("id", JsonPrimitive(id))
        put("role", JsonPrimitive(role))
        put("content", JsonPrimitive(id))
        put("createdAt", JsonPrimitive(0))
        if (role == "assistant") {
            put("status", JsonPrimitive("done"))
            put("blocks", JsonArray(emptyList()))
        } else {
            put("files", JsonArray(emptyList()))
        }
        if (parent == null) {
            put("parentId", JsonNull)
        } else {
            put("parentId", JsonPrimitive(parent))
        }
    }

    /** 没有 `rootMessageId` 的线性会话，原样交给 computeMessageVersions。 */
    private fun rawSession(vararg messages: JsonObject): JsonObject = buildJsonObject {
        put("id", JsonPrimitive("s1"))
        put("title", JsonPrimitive("t"))
        put("createdAt", JsonPrimitive(0))
        put("updatedAt", JsonPrimitive(0))
        put("messages", JsonArray(messages.toList()))
    }

    /**
     * 用 [SessionTree.normalizeSession] 生成规范化的线性会话：parentId 与
     * selectedChildId 都按顺序串起来，rootMessageId 指向第一条。
     */
    private fun normalizedLinear(vararg messages: JsonObject): JsonObject =
        SessionTree.normalizeSession(rawSession(*messages))

    /** 顺序给出根节点和兄弟节点，父节点关系由 parent 指定。 */
    private fun branchedSession(vararg messages: JsonObject): JsonObject = buildJsonObject {
        put("id", JsonPrimitive("s1"))
        put("title", JsonPrimitive("t"))
        put("createdAt", JsonPrimitive(0))
        put("updatedAt", JsonPrimitive(0))
        put("rootMessageId", messages.first().getValue("id"))
        put("messages", JsonArray(messages.toList()))
    }
}
