package com.chatbot.android.domain

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** 同一条父消息下的兄弟版本，以及当前消息在其中的下标。 */
data class MessageVersions(val ids: List<String>, val index: Int)

/**
 * `src/services/chat/branches.ts` 的 1:1 移植。
 *
 * 一次遍历收集兄弟版本；版本列表没有变化时复用 [previous] 里的对象与下标，
 * 避免流式正文更新时重绘历史消息。输入应是规范化后的会话 JSON：没有
 * `rootMessageId` 键时按线性列表处理，每条消息自成一个版本组。
 */
fun computeMessageVersions(
    session: JsonObject,
    previous: Map<String, MessageVersions> = emptyMap(),
): Map<String, MessageVersions> {
    val rawMessages = session["messages"] as? JsonArray ?: JsonArray(emptyList())
    val linear = !session.containsKey("rootMessageId")
    val groups = LinkedHashMap<String?, MutableList<String>>()
    for (element in rawMessages) {
        val message = element as? JsonObject ?: continue
        val id = message.string("id") ?: continue
        val key = if (linear) id else message.parentKey()
        groups.getOrPut(key) { mutableListOf() } += id
    }

    val versions = LinkedHashMap<String, MessageVersions>()
    var unchanged = previous.size == rawMessages.size
    for (ids in groups.values) {
        val cachedIds = previous[ids.first()]?.ids
        val stableIds = if (
            cachedIds != null &&
            cachedIds.size == ids.size &&
            ids.indices.all { ids[it] == cachedIds[it] }
        ) {
            cachedIds
        } else {
            ids
        }
        ids.forEachIndexed { index, id ->
            val cached = previous[id]
            val version = if (cached != null && cached.ids === stableIds && cached.index == index) {
                cached
            } else {
                MessageVersions(ids = stableIds, index = index)
            }
            versions[id] = version
            if (version !== cached) {
                unchanged = false
            }
        }
    }
    return if (unchanged) previous else versions
}

private fun JsonObject.string(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

/** `parentId` 缺省与 null 都表示没有父节点，与 TypeScript 的 undefined/null 同组。 */
private fun JsonObject.parentKey(): String? {
    val parent = this["parentId"] ?: JsonNull
    return (parent as? JsonPrimitive)?.takeIf { it.isString }?.content
}
