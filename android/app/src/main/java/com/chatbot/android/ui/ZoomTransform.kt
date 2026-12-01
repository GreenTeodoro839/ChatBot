package com.chatbot.android.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.center

/**
 * 大图预览里图片的摆放：以图层中心为原点先放大 [scale] 倍，再平移 [translation]。
 * 不碰 Compose 的界面部分，缩放和拖动的算法都在这里，JVM 单测直接覆盖。
 */
internal data class ZoomTransform(
    val scale: Float,
    val translation: Offset,
) {
    companion object {
        val Identity = ZoomTransform(scale = 1f, translation = Offset.Zero)
    }
}

/** 最小和最大的缩放倍数；双击在原大和 [ZOOM_DOUBLE_TAP] 之间切换。 */
internal const val ZOOM_MIN = 1f
internal const val ZOOM_MAX = 5f
internal const val ZOOM_DOUBLE_TAP = 2.5f

/** 图片按原样铺进视口（保持比例、不放大）之后的尺寸；两者都是像素。 */
internal fun baseImageSize(viewport: Size, image: Size): Size {
    if (image.width <= 0f || image.height <= 0f) return Size.Zero
    val scale = minOf(1f, viewport.width / image.width, viewport.height / image.height)
    return Size(image.width * scale, image.height * scale)
}

/** 图片此刻在视口里盖住的那一块。 */
internal fun ZoomTransform.imageRect(viewport: Size, image: Size): Rect {
    val drawn = baseImageSize(viewport, image) * scale
    val center = viewport.center
    return Rect(
        left = center.x - drawn.width / 2f + translation.x,
        top = center.y - drawn.height / 2f + translation.y,
        right = center.x + drawn.width / 2f + translation.x,
        bottom = center.y + drawn.height / 2f + translation.y,
    )
}

/**
 * 双指缩放和拖动之后的新摆放。
 *
 * [centroid] 是两指的中点，[pan] 是中点这一帧移动的距离，[zoom] 是两指间距这一帧的变化比例。
 * 中点底下那一个点在缩放前后都留在中点上（再加上 [pan]），所以放大哪里就往哪里放大。
 * 结果再经过 [clamped]。
 */
internal fun ZoomTransform.gesture(
    centroid: Offset,
    pan: Offset,
    zoom: Float,
    viewport: Size,
    image: Size,
): ZoomTransform {
    val newScale = (scale * zoom).coerceIn(ZOOM_MIN, ZOOM_MAX)
    val factor = if (scale > 0f) newScale / scale else 1f
    val center = viewport.center
    // 点 p 的位置是 center + (p0 - center) * scale + translation；让新摆放里的同一个点落在 centroid + pan。
    val moved = Offset(
        x = (centroid.x - center.x) * (1f - factor) + translation.x * factor + pan.x,
        y = (centroid.y - center.y) * (1f - factor) + translation.y * factor + pan.y,
    )
    return ZoomTransform(scale = newScale, translation = moved).clamped(viewport, image)
}

/**
 * 没放大时回到原位。放大后，图片在某个方向上比视口宽（高）时不允许把那一侧的空白拖进视口，
 * 比视口窄时在这一方向上居中。
 */
internal fun ZoomTransform.clamped(viewport: Size, image: Size): ZoomTransform {
    if (scale <= ZOOM_MIN) return ZoomTransform.Identity
    val drawn = baseImageSize(viewport, image) * scale
    val limitX = drawn.width / 2f - viewport.width / 2f
    val limitY = drawn.height / 2f - viewport.height / 2f
    return ZoomTransform(
        scale = scale,
        translation = Offset(
            x = if (limitX <= 0f) 0f else translation.x.coerceIn(-limitX, limitX),
            y = if (limitY <= 0f) 0f else translation.y.coerceIn(-limitY, limitY),
        ),
    )
}

/** 双击：没放大时放大到 [target]，以点到的位置为焦点；已经放大时回到原位。 */
internal fun ZoomTransform.doubleTap(
    point: Offset,
    viewport: Size,
    image: Size,
    target: Float = ZOOM_DOUBLE_TAP,
): ZoomTransform {
    if (scale > ZOOM_MIN) return ZoomTransform.Identity
    return ZoomTransform.Identity.gesture(
        centroid = point,
        pan = Offset.Zero,
        zoom = target,
        viewport = viewport,
        image = image,
    )
}
