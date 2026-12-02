package com.chatbot.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import coil3.BitmapImage
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import coil3.request.crossfade
import coil3.size.Precision
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.findActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 蒙层完全不透明：下面的页面（包括顶栏标题）一点都不能透出来。 */
private val OverlayColor = Color.Black
private val ActionText = TextStyle(fontSize = 14.sp, lineHeight = 20.sp)

/** 双击放大或回到原位的动画时长。 */
private const val ZOOM_ANIMATION_MS = 250

/**
 * 全屏的大图预览（Web 的 `ImagePreview`，加上 DeepSeek App 的双指缩放）：
 * 深色蒙层，图片按原比例居中；双指缩放 1 到 5 倍，放大后可以拖动，
 * 双击在原大和 2.5 倍之间切换。顶栏是文件名、「保存」和关闭；
 * 点图片以外的黑色地方也关掉。摆放的计算在 [ZoomTransform]。
 *
 * [model] 是图片地址（服务器上的文件或网址）或者本地文件。
 * 预览盖在整个聊天页上面，所以「保存」的结果显示在自己的提示条里。
 */
@Composable
fun ImageViewerOverlay(
    model: Any,
    name: String,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val scale = remember { Animatable(ZOOM_MIN) }
    val translationX = remember { Animatable(0f) }
    val translationY = remember { Animatable(0f) }
    var viewport by remember { mutableStateOf(Size.Zero) }
    var imageSize by remember { mutableStateOf(Size.Zero) }
    var bitmap by remember { mutableStateOf<Bitmap?>(null) }
    var saving by remember { mutableStateOf(false) }
    val snackbarHostState = remember { SnackbarHostState() }

    fun notify(message: String) {
        scope.launch { snackbarHostState.showSnackbar(message, duration = SnackbarDuration.Short) }
    }

    fun transform() = ZoomTransform(scale.value, Offset(translationX.value, translationY.value))

    suspend fun animateTo(target: ZoomTransform) = coroutineScope {
        launch { scale.animateTo(target.scale, tween(ZOOM_ANIMATION_MS)) }
        launch { translationX.animateTo(target.translation.x, tween(ZOOM_ANIMATION_MS)) }
        launch { translationY.animateTo(target.translation.y, tween(ZOOM_ANIMATION_MS)) }
    }

    // 「保存」把看着的这一张存进相册。
    fun save() {
        val source = bitmap ?: return
        saving = true
        scope.launch {
            try {
                val uri = withContext(Dispatchers.IO) { saveImageToGallery(context, source.softwareCopy(), name) }
                notify(
                    when (uri?.scheme) {
                        "content" -> "已保存到相册"
                        "file" -> "已保存到应用目录"
                        else -> "保存失败"
                    },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                notify("保存失败")
            } finally {
                saving = false
            }
        }
    }

    // 蒙层是黑的：预览打开期间状态栏和导航栏的图标改成浅色，关掉时按主题改回来。
    val view = LocalView.current
    val lightTheme = MaterialTheme.colorScheme.background.luminance() >= 0.5f
    DisposableEffect(lightTheme) {
        val controller = view.context.findActivity()?.window?.let { WindowCompat.getInsetsController(it, view) }
        controller?.isAppearanceLightStatusBars = false
        controller?.isAppearanceLightNavigationBars = false
        onDispose {
            controller?.isAppearanceLightStatusBars = lightTheme
            controller?.isAppearanceLightNavigationBars = lightTheme
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(OverlayColor)) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = name,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodyLarge,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = if (saving) "保存中…" else "保存",
                    modifier = Modifier
                        .padding(horizontal = 4.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(enabled = bitmap != null && !saving) { save() }
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                        .semantics { contentDescription = "保存图片" },
                    style = ActionText,
                    color = Color.White.copy(alpha = if (bitmap != null) 1f else 0.5f),
                )
                Box(
                    modifier = Modifier
                        .padding(start = 4.dp)
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(Color.Black.copy(alpha = 0.45f))
                        .clickable(onClick = onDismiss)
                        .semantics { contentDescription = "关闭图片预览" },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = ReplyIcons.CloseOutline,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = Color.White,
                    )
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .onSizeChanged { viewport = Size(it.width.toFloat(), it.height.toFloat()) }
                    .pointerInput(Unit) {
                        detectTapGestures(
                            onDoubleTap = { tap ->
                                val target = transform().doubleTap(tap, viewport, imageSize)
                                scope.launch { animateTo(target) }
                            },
                            onTap = { tap ->
                                // 点在图片外面的黑色地方关掉预览。
                                if (!transform().imageRect(viewport, imageSize).contains(tap)) onDismiss()
                            },
                        )
                    }
                    .pointerInput(Unit) {
                        detectTransformGestures { centroid, pan, zoom, _ ->
                            val next = transform().gesture(centroid, pan, zoom, viewport, imageSize)
                            scope.launch { scale.snapTo(next.scale) }
                            scope.launch { translationX.snapTo(next.translation.x) }
                            scope.launch { translationY.snapTo(next.translation.y) }
                        }
                    },
            ) {
                // 解码到屏幕两倍见方以内：放大时看得清，小图也不会被硬撑大。
                val metrics = context.resources.displayMetrics
                val request = remember(context, model, metrics.widthPixels, metrics.heightPixels) {
                    ImageRequest.Builder(context)
                        .data(model)
                        .size(metrics.widthPixels * 2, metrics.heightPixels * 2)
                        .precision(Precision.INEXACT)
                        .crossfade(true)
                        .build()
                }
                AsyncImage(
                    model = request,
                    contentDescription = name,
                    onSuccess = { state ->
                        imageSize = state.painter.intrinsicSize
                        bitmap = (state.result.image as? BitmapImage)?.bitmap
                    },
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer {
                            scaleX = scale.value
                            scaleY = scale.value
                            // 带上 this：不然赋值会落到外面那个同名的 Animatable 上。
                            this.translationX = translationX.value
                            this.translationY = translationY.value
                        },
                    contentScale = ContentScale.Fit,
                )
            }
        }
        SnackbarHost(
            hostState = snackbarHostState,
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding(),
        )
    }
}

/** Coil 解出来的多半是硬件位图，没法直接编码；先画到一张普通位图上，其余格式原样返回。 */
private fun Bitmap.softwareCopy(): Bitmap =
    if (config == Bitmap.Config.HARDWARE) {
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { Canvas(it).drawBitmap(this, 0f, 0f, null) }
    } else {
        this
    }
