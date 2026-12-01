package com.chatbot.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import coil3.compose.SubcomposeAsyncImage
import coil3.request.ImageRequest
import coil3.request.crossfade
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors

/**
 * 消息和草稿里的图片（Web 的 `<img>`，配 `FallbackImage` 的三态）：加载前是骨架底色，
 * 加载失败显示破损图标。地址是服务器上的文件、第三方网址，或者本地文件。
 *
 * 服务器上的图片和接口请求共用同一个 OkHttpClient，同一个源的请求自动带令牌。
 * 圆角、边框和点击由调用方放在 [modifier] 里。
 */
@Composable
internal fun ChatImage(
    model: Any?,
    contentDescription: String?,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop,
) {
    val chatColors = LocalChatBotColors.current
    val context = LocalContext.current
    // 请求对象记住：每次重组都新建一个的话，Coil 会当成换了图片。
    val request = remember(context, model) {
        ImageRequest.Builder(context)
            .data(model)
            .crossfade(true)
            .build()
    }
    SubcomposeAsyncImage(
        model = request,
        contentDescription = contentDescription,
        modifier = modifier,
        contentScale = contentScale,
        loading = {
            Box(modifier = Modifier.fillMaxSize().background(chatColors.skeleton))
        },
        error = {
            // 原件缺失或解码失败时的占位图标（Web 的 IconPhotoErrorFill20）。
            Box(
                modifier = Modifier.fillMaxSize().background(chatColors.skeleton),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = ReplyIcons.PhotoError,
                    contentDescription = contentDescription,
                    modifier = Modifier.size(20.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
    )
}
