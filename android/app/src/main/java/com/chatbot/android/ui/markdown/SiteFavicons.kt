package com.chatbot.android.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import coil3.request.crossfade
import com.chatbot.android.domain.Source
import com.chatbot.android.ui.theme.LocalChatBotColors

/** 搜索结果里最多叠放几个站点图标（Web 的 `SiteThumbnails` 取前 4 个）。 */
const val SITE_THUMBNAIL_LIMIT: Int = 4

/** 两个站点图标之间叠进去的宽度。 */
private val THUMBNAIL_OVERLAP = 4.dp

/** 图标外面那一圈与页面底色相同的细描边，把叠在一起的两个图标隔开。 */
private val LOGO_RING = 1.5.dp

/**
 * 站点图标，移植自 Web 的 `SiteLogo.tsx` 与 `SiteLogo.module.css`：圆形、站点图标色的底，
 * 外面一圈页面底色的细描边。加载中只有底色；没有图标或加载失败时显示链接图标。
 * [url] 多半是第三方地址，由 Coil 直接请求，不带本站的令牌（见 `AuthInterceptor`）。
 */
@Composable
fun SiteLogo(
    url: String?,
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    var failed by remember(url) { mutableStateOf(false) }
    val missing = url.isNullOrBlank() || failed
    val ring = scheme.background
    val context = LocalContext.current
    val request = remember(context, url) {
        url?.let { ImageRequest.Builder(context).data(it).crossfade(true).build() }
    }
    Box(
        modifier = modifier
            .size(size)
            .drawBehind {
                // 描边画在图标外面，图标本身还是完整的 size。
                drawCircle(color = ring, radius = this.size.minDimension / 2f + LOGO_RING.toPx())
            }
            .clip(CircleShape)
            .background(chatColors.markdownCitation),
        contentAlignment = Alignment.Center,
    ) {
        if (request != null) {
            AsyncImage(
                model = request,
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
                onError = { failed = true },
            )
        }
        // 加载成功时图标盖在它上面，看不出来；失败时它就是全部内容。
        if (missing) {
            Icon(
                imageVector = ReplyIcons.LinkSmall,
                contentDescription = null,
                modifier = Modifier.size(size * 0.7f),
                tint = chatColors.labelTertiary,
            )
        }
    }
}

/** 搜索结果前几个站点的重叠缩略图（Web 的 `SiteThumbnails`）：后一个向前一个叠 4dp。 */
@Composable
fun SiteThumbnails(
    sources: List<Source>,
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
) {
    val shown = sources.take(SITE_THUMBNAIL_LIMIT)
    if (shown.isEmpty()) return
    Box(
        modifier = modifier
            .width(size * shown.size - THUMBNAIL_OVERLAP * (shown.size - 1))
            .height(size),
    ) {
        shown.forEachIndexed { index, source ->
            SiteLogo(
                url = source.siteIcon,
                modifier = Modifier.offset(x = (size - THUMBNAIL_OVERLAP) * index),
                size = size,
            )
        }
    }
}
