package com.chatbot.android.ui.markdown

import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.VectorGroup
import androidx.compose.ui.graphics.vector.VectorPath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 图标路径全部来自 `src/components/base/icons.tsx`。之前把长 `d` 字符串拆成多段拼接时
 * 丢掉了数字之间的空格，`PathParser` 解析出的路径是空的；填充图标又没有显式给 fill
 * （`addPath` 默认是 null），图标同样静默画不出来。
 * 这里把 `ReplyIcons` 里每一个 `ImageVector` 都构建一遍，确认每条路径都解析出了节点，并且有填充或描边。
 */
class ReplyIconsTest {
    @Test
    fun `every icon contains parsed vector paths`() {
        val icons = ReplyIcons::class.java.methods
            .filter { it.parameterCount == 0 && it.returnType == ImageVector::class.java }
            .associate { it.name.removePrefix("get") to it.invoke(ReplyIcons) as ImageVector }

        assertTrue("ReplyIcons 至少要有一个图标", icons.isNotEmpty())
        icons.forEach { (name, icon) ->
            val paths = icon.root.paths()
            assertFalse("$name 没有矢量路径", paths.isEmpty())
            paths.forEachIndexed { index, path ->
                assertFalse("$name 第 ${index + 1} 条路径为空", path.pathData.isEmpty())
                assertTrue("$name 第 ${index + 1} 条路径只有起点", path.pathData.size > 1)
                // addPath 的 fill / stroke 默认都是 null：不显式给填充，路径解析得再对也画不出来。
                assertTrue("$name 第 ${index + 1} 条路径既没有填充也没有描边", path.fill != null || path.stroke != null)
            }
        }
    }

    /** 消息操作行和长按菜单用到的图标，路径条数与填充方式要和 `icons.tsx` 里的 SVG 一致。 */
    @Test
    fun `message action icons match their svg`() {
        fun paths(icon: ImageVector): List<VectorPath> = icon.root.paths()

        // 版本切换的左右箭头是 14 的图标；复制、重新生成、编辑提问是 16 的。每个都是一条填充路径。
        listOf(
            ReplyIcons.ChevronRight to 14f,
            ReplyIcons.Copy to 16f,
            ReplyIcons.Refresh to 16f,
            ReplyIcons.Edit to 16f,
        ).forEach { (icon, side) ->
            val paths = icon.root.paths()
            assertEquals("${icon.name} 应该只有一条路径", 1, paths.size)
            assertTrue("${icon.name} 应该是填充的", paths.single().fill != null)
            assertEquals("${icon.name} 的视口", side, icon.viewportWidth, 0f)
            assertEquals("${icon.name} 的视口", side, icon.viewportHeight, 0f)
        }

        // 「更多」是三个圆点。
        assertEquals(3, paths(ReplyIcons.More).size)
        assertTrue(paths(ReplyIcons.More).all { it.fill != null })

        // 「查看 Token 用量」的两条路径在 SVG 里都是 evenodd。
        val data = paths(ReplyIcons.Data)
        assertEquals(2, data.size)
        assertTrue(data.all { it.fill != null })
        assertTrue(data.all { it.pathFillType == PathFillType.EvenOdd })
    }
}

private fun VectorGroup.paths(): List<VectorPath> = flatMap { child ->
    when (child) {
        is VectorPath -> listOf(child)
        is VectorGroup -> child.paths()
    }
}
