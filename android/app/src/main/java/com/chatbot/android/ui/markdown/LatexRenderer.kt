package com.chatbot.android.ui.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlin.math.ceil
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.scilab.forge.jlatexmath.TeXConstants
import org.scilab.forge.jlatexmath.TeXFormula
import ru.noties.jlatexmath.awt.AndroidGraphics2D
import ru.noties.jlatexmath.awt.Color as LatexColor

/** 一条公式的缓存键：同一段 LaTeX、同样的字号和颜色、同样的显示方式，画出来就是同一张图。 */
data class MathCacheKey(
    val latex: String,
    val textSizePx: Float,
    val colorInt: Int,
    val displayMode: Boolean,
)

/** 画好的公式。[baselinePx] 是公式基线到图片顶边的距离，行内公式靠它对齐到文字基线。 */
@Immutable
class RenderedMath(
    val bitmap: ImageBitmap,
    val widthPx: Int,
    val heightPx: Int,
    val baselinePx: Int,
) {
    /** 位图占用的字节数（ARGB，每个像素 4 字节）。 */
    val byteCount: Long get() = widthPx.toLong() * heightPx * 4L
}

/**
 * 按占用字节限制大小的 LRU 缓存，读写都线程安全。最久没用到的那一项先被淘汰；
 * 单独一项就超过上限时，它放进去马上又会被淘汰。
 */
internal class ByteLruCache<K, V : Any>(
    maxBytes: Long,
    private val sizeOf: (V) -> Long,
    private val onEvict: (K, V) -> Unit = { _, _ -> },
) {
    private val lock = Any()
    private val entries = LinkedHashMap<K, V>(16, 0.75f, true)

    /** 能放下的总字节数；调小之后立刻淘汰多出来的项。 */
    var limitBytes: Long = maxBytes
        set(value) {
            field = value
            val evicted = synchronized(lock) { trim() }
            evicted.forEach { (key, old) -> onEvict(key, old) }
        }

    /** 最久没用到的那一项先被淘汰。 */
    fun get(key: K): V? = synchronized(lock) { entries[key] }

    fun containsKey(key: K): Boolean = synchronized(lock) { entries.containsKey(key) }

    fun put(key: K, value: V) {
        val evicted = synchronized(lock) {
            entries[key] = value
            trim()
        }
        evicted.forEach { (oldKey, oldValue) -> onEvict(oldKey, oldValue) }
    }

    /** 去掉 [key]；它原来有值时也算一次淘汰，会通知 [onEvict]。 */
    fun remove(key: K): V? {
        val (removed, evicted) = synchronized(lock) {
            val old = entries.remove(key)
            old to if (old == null) emptyList() else listOf(key to old)
        }
        evicted.forEach { (oldKey, oldValue) -> onEvict(oldKey, oldValue) }
        return removed
    }

    fun size(): Int = synchronized(lock) { entries.size }

    fun byteCount(): Long = synchronized(lock) { entries.values.sumOf(sizeOf) }

    /** 调用方持有 [lock]；返回被淘汰的项。单独一项就超过上限时，它放进去马上又会被淘汰。 */
    private fun trim(): List<Pair<K, V>> {
        var bytes = entries.values.sumOf(sizeOf)
        val evicted = ArrayList<Pair<K, V>>()
        val iterator = entries.entries.iterator()
        while (bytes > limitBytes && iterator.hasNext()) {
            val entry = iterator.next()
            iterator.remove()
            bytes -= sizeOf(entry.value)
            evicted += entry.key to entry.value
        }
        return evicted
    }
}

/**
 * 用 JLatexMath 把 LaTeX 画成位图，按 [MathCacheKey] 做 LRU 缓存。
 *
 * 画图只在 [renderDispatcher] 上做，不占主线程。JLatexMath 的符号表和外部字体表是懒加载的
 * 普通 `HashMap`，第一次用到时才写入，所以所有渲染串在一条线程上，不会有两个线程同时初始化。
 * 首次使用还要读字体和符号表，也在这条线程上完成。
 *
 * LaTeX 有错（流式中写了一半的 `\frac{1`、不认识的命令）时 [render] 返回 null，这一个键记进
 * [failures] 不再重试，界面显示公式原文。
 */
object LatexRenderer {
    /** 位图缓存的上限：32 MiB。一条行内公式几十 KB，一屏公式用不完。 */
    private const val MAX_CACHE_BYTES = 32L shl 20

    /** 单张位图的上限（宽、高、总像素）。超出这么大的公式整体缩小到这个范围里，其余的按原尺寸画。 */
    private const val MAX_WIDTH_PX = 4096f
    private const val MAX_HEIGHT_PX = 4096f
    private const val MAX_PIXELS = 4_000_000f

    /** 最多记住多少个画不出来的公式。 */
    private const val MAX_FAILURES = 512

    private val rendered = mutableStateMapOf<MathCacheKey, RenderedMath>()

    private val cache = ByteLruCache<MathCacheKey, RenderedMath>(
        maxBytes = MAX_CACHE_BYTES,
        sizeOf = { it.byteCount },
        // 位图被淘汰后读界面的地方要回到显示原文，所以这里同步去掉。
        onEvict = { key, _ -> rendered.remove(key) },
    )

    private val failures = object : LinkedHashMap<MathCacheKey, Unit>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<MathCacheKey, Unit>?): Boolean =
            size > MAX_FAILURES
    }

    private val renderDispatcher = Dispatchers.Default.limitedParallelism(1)

    /** [key] 对应的公式是否已经画好。这是可观察的状态，画好或者被淘汰时读它的界面会重新排版。 */
    fun isRendered(key: MathCacheKey): Boolean = rendered.containsKey(key)

    /** 已经画好的公式；没有时为 null，不会触发渲染。 */
    fun peek(key: MathCacheKey): RenderedMath? = rendered[key]

    /**
     * 确保 [key] 对应的公式已经画好并进了缓存。已经画好、或者已经确认画不出来的键什么也不做。
     * 调用方在等待期间被取消时，画好的结果仍然留在缓存里，下一次直接命中。
     */
    suspend fun ensure(key: MathCacheKey) {
        if (rendered.containsKey(key)) return
        val result = withContext(renderDispatcher) {
            if (failures.containsKey(key)) {
                null
            } else {
                cache.get(key) ?: render(key)?.also { cache.put(key, it) }
            }
        }
        // 走到这里说明调用方没有被取消；取消时 withContext 已经抛出去了。
        if (result != null) {
            rendered[key] = result
        }
    }

    /**
     * 同步渲染一条公式，只能在 [renderDispatcher] 上调用。
     * LaTeX 有错（写了一半、不认识的命令）或者画不出东西时返回 null，并记下这个键不再重试。
     */
    internal fun render(key: MathCacheKey): RenderedMath? {
        val result = try {
            renderFormula(key)
        } catch (_: Throwable) {
            null
        }
        if (result == null) failures[key] = Unit
        return result
    }

    private fun renderFormula(key: MathCacheKey): RenderedMath? {
        val formula = TeXFormula(latexForRendering(key.latex))
        val icon = formula.createTeXIcon(
            if (key.displayMode) TeXConstants.STYLE_DISPLAY else TeXConstants.STYLE_TEXT,
            key.textSizePx,
            0,
            LatexColor(key.colorInt),
        )
        val width = icon.iconWidth
        val height = icon.iconHeight
        if (width <= 0 || height <= 0) return null
        val scale = min(1f, min(MAX_WIDTH_PX / width, min(MAX_HEIGHT_PX / height, MAX_PIXELS / (width.toFloat() * height))))
        val bitmapWidth = ceil(width * scale).roundToInt().coerceAtLeast(1)
        val bitmapHeight = ceil(height * scale).roundToInt().coerceAtLeast(1)
        val bitmap = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        if (scale != 1f) canvas.scale(scale, scale)
        val graphics = AndroidGraphics2D()
        graphics.setCanvas(canvas)
        icon.paintIcon(null, graphics, 0, 0)
        return RenderedMath(
            bitmap = bitmap.asImageBitmap(),
            widthPx = bitmapWidth,
            heightPx = bitmapHeight,
            baselinePx = ((icon.iconHeight - icon.iconDepth) * scale).roundToInt(),
        )
    }
}

/**
 * [key] 对应的公式：已经画好时是图片，还没画好或者 LaTeX 有错时为 null，界面显示公式原文。
 * 返回 null 时在后台开始渲染，画好后调用处会重新组合。
 *
 * 被缓存淘汰之后（返回值变回 null）会再画一次。画不出来的公式一直停在 null，
 * 它的键没有变化，所以不会反复重试。
 */
@Composable
fun rememberRenderedMath(key: MathCacheKey): RenderedMath? {
    val math = LatexRenderer.peek(key)
    LaunchedEffect(key, math == null) {
        if (math == null) LatexRenderer.ensure(key)
    }
    return math
}

/**
 * Web 的 KaTeX 认识、JLatexMath 不认识的两样写法：公式编号 `\tag{1}` 和交叉引用的标签 `\label{eq}`。
 * 它们不改变公式本身，画的时候去掉；原样留着的话整条公式都会画不出来。
 *
 * 这里不用正则：Android 的正则引擎是 ICU，比 JVM 的严格（没有配对的 `}` 就是语法错误），
 * 而 JVM 单元测试查不出这种差别。
 *
 * @return 去掉这两样之后、首尾没有空白的公式。
 */
internal fun latexForRendering(latex: String): String {
    if (!latex.contains("\\tag") && !latex.contains("\\label")) return latex.trim()
    val out = StringBuilder(latex.length)
    var i = 0
    while (i < latex.length) {
        val command = when {
            latex.startsWith("\\tag", i) -> 4
            latex.startsWith("\\label", i) -> 6
            else -> 0
        }
        if (command > 0) {
            var brace = i + command
            while (brace < latex.length && latex[brace].isWhitespace()) brace++
            val close = if (brace < latex.length && latex[brace] == '{') latex.indexOf('}', brace + 1) else -1
            if (close > brace) {
                i = close + 1
                continue
            }
        }
        out.append(latex[i])
        i++
    }
    return out.toString().trim()
}

/**
 * 公式画图时用的字号（像素）。Web 的 KaTeX 以正文的 1.21 倍为基准（`.katex { font: 1.21em }`），
 * 这里按同样的比例放大，公式和周围的文字看起来一样大。
 */
fun mathTextSizePx(bodyTextSizePx: Float): Float = bodyTextSizePx * 1.21f
