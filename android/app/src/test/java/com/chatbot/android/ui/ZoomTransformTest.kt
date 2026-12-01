package com.chatbot.android.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.center
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 大图预览里缩放和拖动的计算。视口 1000×2000，图片 2000×1000（横图，底图 1000×500）。 */
class ZoomTransformTest {
    private val viewport = Size(1000f, 2000f)
    private val landscape = Size(2000f, 1000f)

    @Test
    fun `base image fits the viewport and is never upscaled`() {
        assertEquals(Size(1000f, 500f), baseImageSize(viewport, landscape))
        // 竖图受高度限制
        assertEquals(Size(1000f, 2000f), baseImageSize(viewport, Size(1000f, 2000f)))
        // 小图保持原来的像素数
        assertEquals(Size(300f, 120f), baseImageSize(viewport, Size(300f, 120f)))
        assertEquals(Size.Zero, baseImageSize(viewport, Size.Zero))
    }

    @Test
    fun `pinching at the center keeps the center in place`() {
        val next = ZoomTransform.Identity.gesture(
            centroid = viewport.center,
            pan = Offset.Zero,
            zoom = 2f,
            viewport = viewport,
            image = landscape,
        )
        assertEquals(2f, next.scale, 0f)
        assertEquals(Offset.Zero, next.translation)
    }

    @Test
    fun `the point under the fingers stays under the fingers`() {
        // 底图是 1000×500 居中的一块（y 从 750 到 1250），(900, 1100) 是它右下角里的一个点。
        val point = Offset(900f, 1100f)
        val next = ZoomTransform.Identity.gesture(point, Offset.Zero, 2f, viewport, landscape)
        assertEquals(2f, next.scale, 0f)
        // 以这一点为焦点放大：它离中心向右下各偏 400 和 100，放大后要挪回来 400 和 100；
        // 但放大后的图（1000 高）仍比视口矮，纵向居中，所以只有横向的偏移留下来。
        assertEquals(Offset(-400f, 0f), next.translation)
    }

    @Test
    fun `scale stays between 1x and 5x`() {
        val big = ZoomTransform.Identity.gesture(viewport.center, Offset.Zero, 9f, viewport, landscape)
        assertEquals(5f, big.scale, 0f)

        val small = ZoomTransform(4f, Offset.Zero).gesture(viewport.center, Offset.Zero, 0.01f, viewport, landscape)
        assertEquals("缩小到头就回到原大", ZoomTransform.Identity, small)
    }

    @Test
    fun `dragging does nothing at the original size`() {
        val next = ZoomTransform.Identity.gesture(
            centroid = Offset(500f, 500f),
            pan = Offset(300f, -200f),
            zoom = 1f,
            viewport = viewport,
            image = landscape,
        )
        assertEquals(ZoomTransform.Identity, next)
    }

    @Test
    fun `a zoomed image cannot be dragged past its edge`() {
        val zoomed = ZoomTransform(2f, Offset.Zero).gesture(
            centroid = viewport.center,
            pan = Offset(5000f, 5000f),
            zoom = 1f,
            viewport = viewport,
            image = landscape,
        )
        // 底图 1000×500 放大 2 倍是 2000×1000：横向只能移到 ±500，纵向比视口矮，保持居中。
        assertEquals(2f, zoomed.scale, 0f)
        assertEquals(Offset(500f, 0f), zoomed.translation)
    }

    @Test
    fun `a zoomed image is centered on the axis where it is narrower than the viewport`() {
        // 横向放大后 2000 宽，比视口宽：最多移到 500；纵向放大后 1000 高，仍比视口矮：居中。
        val clamped = ZoomTransform(2f, Offset(999f, -999f)).clamped(viewport, landscape)
        assertEquals(Offset(500f, 0f), clamped.translation)
    }

    @Test
    fun `double tap zooms in at the tapped point and back out`() {
        // (200, 800) 在底图左上角里面。
        val tap = Offset(200f, 800f)
        val zoomed = ZoomTransform.Identity.doubleTap(tap, viewport, landscape)
        assertEquals(2.5f, zoomed.scale, 0f)
        // 它离中心向左上各偏 300 和 200，放大 2.5 倍后要挪回来 450 和 300；
        // 放大后的图有 1250 高，比视口矮，纵向居中。
        assertEquals(Offset(450f, 0f), zoomed.translation)
        assertEquals(ZoomTransform.Identity, zoomed.doubleTap(tap, viewport, landscape))
    }

    @Test
    fun `image rect is used to tell black background from the picture`() {
        val rect = ZoomTransform.Identity.imageRect(viewport, landscape)
        assertEquals(0f, rect.left, 0f)
        assertEquals(1000f, rect.right, 0f)
        assertEquals(750f, rect.top, 0f)
        assertEquals(1250f, rect.bottom, 0f)
        assertTrue(rect.contains(Offset(500f, 1000f)))
        assertFalse("上下两条黑边不是图片", rect.contains(Offset(500f, 100f)))
    }
}
