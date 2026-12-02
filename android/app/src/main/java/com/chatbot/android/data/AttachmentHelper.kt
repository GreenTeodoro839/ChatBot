package com.chatbot.android.data

import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.Locale
import java.net.URLDecoder
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

// ---------------------------------------------------------------------------
// 纯函数：文件名、大小、工作区地址。不碰 Android SDK，JVM 单测直接覆盖。
// ---------------------------------------------------------------------------

/** 文件扩展名（小写，不含点）；没有扩展名时为空。与 Web 的 `getFileExt` 一致。 */
fun fileExtension(name: String): String {
    val dot = name.lastIndexOf('.')
    return if (dot > 0) name.substring(dot + 1).lowercase() else ""
}

/** 文件扩展名（大写），卡片说明里写在大小前面（Web 的 `getExtension`）。 */
fun displayExtension(name: String): String = fileExtension(name).uppercase()

/** 展示时按后缀判断的图片类型，清单与 Web 的 `VIEW_MIME_BY_EXT` 一致。 */
private val IMAGE_EXTENSIONS = setOf(
    "png", "apng", "jpg", "jpeg", "jpe", "jfif", "pjp", "pjpeg", "gif", "webp", "avif", "avifs",
    "bmp", "dib", "ico", "cur", "tif", "tiff", "heic", "heif", "svg",
)

fun isImageFileName(name: String): Boolean = fileExtension(name) in IMAGE_EXTENSIONS

/** 与 Web 的 `formatSize` 一致：不足 1KB 用 B，其余 KB / MB / GB，小于 10 保留一位小数。 */
fun formatFileSize(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB")
    var value = bytes / 1024.0
    var unit = 0
    while (value >= 1024 && unit < units.size - 1) {
        value /= 1024.0
        unit++
    }
    val number = if (value < 10) String.format(Locale.ROOT, "%.1f", value) else Math.round(value).toString()
    return "$number ${units[unit]}"
}

private val URL_SCHEME = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
private const val WORKSPACE_PREFIX = "/workspace/"

/**
 * 把 Markdown 图片地址解析成工作区里的文件路径（相对工作区根目录），移植自
 * `shared/workspaceImage.ts`。只认 `/workspace/<路径>` 和相对工作区根目录的路径；
 * URL、data:、别的绝对路径都不算，返回 null。
 */
fun workspaceImagePath(destination: String): String? {
    var value = destination.trim()
    // CommonMark 的 <...> 包裹；mdast 解析后一般已经去掉，这里再兜一次
    if (value.length >= 2 && value.startsWith('<') && value.endsWith('>')) {
        value = value.substring(1, value.length - 1)
    }
    // 查询串和片段不属于文件名，和 dsh 的做法一致
    val suffix = value.indexOfFirst { it == '?' || it == '#' }
    if (suffix != -1) {
        value = value.substring(0, suffix)
    }
    if (value.isEmpty()) return null
    val decoded = try {
        // URLDecoder 会把加号解成空格，decodeURIComponent 不会，先保护起来。
        URLDecoder.decode(value.replace("+", "%2B"), "UTF-8")
    } catch (e: IllegalArgumentException) {
        return null
    }
    val hasControlChar = decoded.any { it.code <= 0x1F || it.code in 0x7F..0x9F }
    if (decoded.isEmpty() || hasControlChar) return null
    // 协议（含 data:）和网络路径不是工作区文件
    if (URL_SCHEME.containsMatchIn(decoded) || decoded.startsWith("//") || decoded.startsWith("\\\\")) {
        return null
    }
    val path = if (decoded.startsWith('/')) {
        if (!decoded.startsWith(WORKSPACE_PREFIX)) return null
        decoded.substring(WORKSPACE_PREFIX.length)
    } else {
        decoded
    }
    // 收拢 . 和 ..，越过工作区根目录就不认
    val segments = ArrayList<String>()
    for (segment in path.split('/')) {
        when (segment) {
            "", "." -> continue
            ".." -> if (segments.isEmpty()) return null else segments.removeAt(segments.lastIndex)
            else -> segments.add(segment)
        }
    }
    return if (segments.isEmpty()) null else segments.joinToString("/")
}

/**
 * 工作区图片的加载地址：[src] 指向工作区里的文件时，交给 [workspaceUrlBuilder]
 * 换成下载接口的地址（Web 的 `workspaceFileHref`）；不是工作区文件时为 null。
 */
fun resolveWorkspaceImageUrl(
    src: String,
    sessionId: String,
    workspaceUrlBuilder: (sessionId: String, path: String) -> String?,
): String? = workspaceImagePath(src)?.let { workspaceUrlBuilder(sessionId, it) }

/**
 * Markdown 图片的地址换成可以直接加载的地址：
 * - 工作区里的文件（`chart.png`、`./out.png`、`/workspace/out.png`）走 [resolveWorkspaceImageUrl]；
 * - 服务器上的绝对路径（`/api/workspaces/...`）拼在 [baseUrl] 后面；
 * - http / https 地址原样使用；
 * - 其余（data:、别的绝对路径、没配置服务器）不显示为图片，返回 null。
 */
fun resolveMarkdownImageSrc(
    src: String,
    sessionId: String,
    baseUrl: String?,
    workspaceUrlBuilder: (sessionId: String, path: String) -> String?,
): String? {
    resolveWorkspaceImageUrl(src, sessionId, workspaceUrlBuilder)?.let { return it }
    val value = src.trim()
    if (value.startsWith("http://", ignoreCase = true) || value.startsWith("https://", ignoreCase = true)) {
        return value
    }
    if (value.startsWith('/')) {
        val base = baseUrl?.trimEnd('/').orEmpty()
        if (base.isNotEmpty()) return base + value
    }
    return null
}

/** 缩小时先按 2 的幂粗采样：取缩小后长边仍不小于上限的最大的那一个，剩下的交给精确缩放。 */
internal fun imageSampleSize(longestEdge: Int, maxEdge: Int): Int {
    var sampleSize = 1
    while (longestEdge / (sampleSize * 2) >= maxEdge) {
        sampleSize *= 2
    }
    return sampleSize
}

/** 长边压到 [maxEdge]，短边按原比例取整，至少 1 像素（与 Web 画布的取法一致）。 */
internal fun imageTargetSize(width: Int, height: Int, maxEdge: Int): Pair<Int, Int> {
    val longestEdge = maxOf(width, height)
    if (longestEdge <= maxEdge) return width to height
    val scale = maxEdge.toDouble() / longestEdge
    return maxOf(1, Math.round(width * scale).toInt()) to maxOf(1, Math.round(height * scale).toInt())
}

/** 图片缩小后的编码格式。 */
internal enum class ImageOutput(val mimeType: String, val extension: String) {
    JPEG("image/jpeg", "jpg"),
    PNG("image/png", "png"),
}

/** 小于 [AttachmentHelper.SMALL_PNG_BYTES] 的 PNG 缩小后仍然存成 PNG，其余一律 JPEG。 */
internal fun imageOutputFormat(name: String, originalBytes: Long): ImageOutput =
    if (fileExtension(name) == "png" && originalBytes < AttachmentHelper.SMALL_PNG_BYTES) {
        ImageOutput.PNG
    } else {
        ImageOutput.JPEG
    }

/** 换掉最后一个扩展名（没有扩展名时直接补上），与 Web 的 `name.replace(/\.[^.]*$/, '') + '.' + ext` 一致。 */
internal fun replaceExtension(name: String, extension: String): String {
    val dot = name.lastIndexOf('.')
    val base = if (dot >= 0) name.substring(0, dot) else name
    return "$base.$extension"
}

/**
 * 把重新编码好的 [temp] 落到 [target]。
 *
 * [target] 可能和 [original] 是同一个文件（`.jpg` 缩完还是 `.jpg`，大多数手机照片都是这样），
 * 也可能是换了后缀的新名字（`.png -> .jpg`、`.JPG -> .jpg`）。无论哪种，[target] 都要拿到
 * [temp] 的内容，[temp] 用完即删；[target] 和 [original] 不同时原文件也不再保留。
 */
internal fun commitRecompressedFile(original: File, temp: File, target: File): File {
    // 同目录内 rename 一般原子生效，也顺带覆盖了 target == original 的情况。
    if (temp.renameTo(target)) {
        if (target != original) original.delete()
        return target
    }
    // 有些平台 rename 不覆盖已存在的文件：让出原文件和目标位置再试一次。
    if (target != original) original.delete()
    target.delete()
    if (temp.renameTo(target)) return target
    // 最后兜底：复制过去再删临时文件。
    temp.copyTo(target, overwrite = true)
    temp.delete()
    return target
}

private const val MAX_FILE_NAME_LENGTH = 120

/** 当作缓存文件名的名字：只留最后一段路径，去掉路径分隔符，太长时截短但保留扩展名。 */
internal fun safeFileName(raw: String): String {
    val base = raw.substringAfterLast('/').substringAfterLast('\\').replace('\u0000', ' ').trim()
    if (base.isEmpty() || base == "." || base == "..") return "file"
    if (base.length <= MAX_FILE_NAME_LENGTH) return base
    val ext = fileExtension(base)
    val keep = if (ext.isNotEmpty() && ext.length < 16) MAX_FILE_NAME_LENGTH - ext.length - 1 else MAX_FILE_NAME_LENGTH
    val head = base.take(keep).trimEnd()
    return if (ext.isNotEmpty() && ext.length < 16) "$head.$ext" else head
}

/** MIME 未知时按后缀补的清单，与 Web 的 `MIME_BY_EXT` 一致。 */
internal val MIME_BY_EXTENSION = mapOf(
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "gif" to "image/gif",
    "webp" to "image/webp",
)

// ---------------------------------------------------------------------------
// 选图后的准备：拷进缓存，过大的图片缩小后重新编码
// ---------------------------------------------------------------------------

/** 准备好待上传的附件：字节在 [file] 里；是图片时它同时也是草稿的本地预览。 */
class PreparedAttachment(
    val name: String,
    val mimeType: String,
    val isImage: Boolean,
    val file: File,
) {
    val size: Long get() = file.length()
}

object AttachmentHelper {
    /** 上传图片的长边上限（像素）。 */
    const val MAX_IMAGE_EDGE = 2048

    /** 重新编码成 JPEG 时的压缩质量。 */
    const val JPEG_QUALITY = 85

    /** 不超过这个体积的 PNG 缩小后仍然存成 PNG（无损，保留透明）。 */
    const val SMALL_PNG_BYTES = 512L * 1024

    private const val ATTACHMENTS_DIR = "attachments"
    private const val CAMERA_DIR = "camera"
    private val JPEG_EXTENSIONS = setOf("jpg", "jpeg", "jpe", "jfif")

    /**
     * 把选中的文件拷进应用缓存，返回上传用的名字、类型和文件；全程在 IO 线程上。
     *
     * [uri] 是相册或文件选择器返回的地址，也可以是拍照得到的本地文件（此时把 [name] 和
     * [mimeType] 一并给出）。图片的压缩见 [recompress]；读不出来的文件抛 [IOException]。
     */
    suspend fun prepare(
        context: Context,
        uri: Uri,
        name: String? = null,
        mimeType: String? = null,
    ): PreparedAttachment = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val resolverMime = runCatching { resolver.getType(uri) }.getOrNull()
        val displayName = name
            ?: queryDisplayName(resolver, uri)
            ?: uri.lastPathSegment?.substringAfterLast('/')
            ?: "file"
        var fileName = safeFileName(displayName)
        val mime = (mimeType ?: resolverMime)
            ?.takeIf { it.isNotBlank() }
            ?: MIME_BY_EXTENSION[fileExtension(fileName)].orEmpty()
        // 没有后缀的名字按类型补一个，后端和沙箱都靠它认文件。
        if (fileExtension(fileName).isEmpty() && mime.isNotEmpty()) {
            MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { fileName = "$fileName.$it" }
        }

        val isImage = isImageFileName(fileName)
        val dir = File(attachmentsDir(context), UUID.randomUUID().toString())
        if (!dir.mkdirs() && !dir.isDirectory) {
            throw IOException("无法创建附件缓存目录")
        }
        try {
            val staged = File(dir, fileName)
            copyInto(resolver, uri, staged)
            val compressed = if (isImage) recompress(staged, fileName) else null
            if (compressed == null) {
                val fallbackMime = mime.ifBlank {
                    MIME_BY_EXTENSION[fileExtension(fileName)] ?: "application/octet-stream"
                }
                PreparedAttachment(name = fileName, mimeType = fallbackMime, isImage = isImage, file = staged)
            } else {
                // 压缩成功后原文件已由 commitRecompressedFile 处理掉，不能再删一遍。
                PreparedAttachment(
                    name = compressed.file.name,
                    mimeType = compressed.format.mimeType,
                    isImage = true,
                    file = compressed.file,
                )
            }
        } catch (e: IOException) {
            dir.deleteRecursively()
            throw e
        }
    }

    /** 拍照用的临时文件（JPEG），放在缓存目录的 camera 下，由 FileProvider 交给相机写入。 */
    fun newCameraPhotoFile(context: Context): File {
        val dir = File(context.cacheDir, CAMERA_DIR)
        if (!dir.exists()) dir.mkdirs()
        return File(dir, "IMG_${System.currentTimeMillis()}.jpg")
    }

    /** 附件从草稿里删掉时清掉它的本地文件（暂存目录整个删掉）。 */
    fun discard(context: Context, path: String?) {
        if (path.isNullOrEmpty()) return
        val file = File(path)
        val parent = file.parentFile
        // 只删暂存目录下的东西；别的路径（例如拍照的临时文件）只删文件本身。
        if (parent != null && parent.parentFile == attachmentsDir(context)) {
            parent.deleteRecursively()
        } else {
            file.delete()
        }
    }

    /**
     * 草稿不跨启动保留，启动时把上一次留下的暂存文件清掉。
     * 拍照的临时文件不在这里清：拍照期间进程被回收后重启时，相机可能正往里写，它在导入或取消时自己会删。
     */
    fun clearCache(context: Context) {
        File(context.cacheDir, ATTACHMENTS_DIR).deleteRecursively()
    }

    private fun attachmentsDir(context: Context): File = File(context.cacheDir, ATTACHMENTS_DIR)

    private fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? {
        if (uri.scheme == "file") return null
        return runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) else null
            }
        }.getOrNull()?.takeIf { it.isNotBlank() }
    }

    private fun copyInto(resolver: ContentResolver, uri: Uri, target: File) {
        val input: InputStream = try {
            resolver.openInputStream(uri)
        } catch (e: Exception) {
            null
        } ?: throw IOException("无法读取所选文件")
        try {
            input.use { source -> FileOutputStream(target).use { source.copyTo(it, 64 * 1024) } }
        } catch (e: IOException) {
            target.delete()
            throw e
        }
    }

    private class Recompressed(val file: File, val format: ImageOutput)

    /**
     * 长边超过 [MAX_IMAGE_EDGE] 的图片缩小后重新编码，其余原样保留（与 Web 的
     * `resizeUploadImage` 一致）。解不出来的图片（SVG、低版本系统上的 HEIC 等）也原样保留。
     * 原样保留时返回 null。
     *
     * 系统相册里的照片常带着 EXIF 方向，缩小时一并转正，不然模型看到的是横着的。
     */
    private fun recompress(original: File, name: String): Recompressed? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(original.path, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val longestEdge = maxOf(bounds.outWidth, bounds.outHeight)
        if (longestEdge <= MAX_IMAGE_EDGE) return null

        val options = BitmapFactory.Options().apply {
            inSampleSize = imageSampleSize(longestEdge, MAX_IMAGE_EDGE)
            // JPEG 没有透明通道，按 565 解码省一半内存；其余格式保留 alpha。
            inPreferredConfig = if (fileExtension(name) in JPEG_EXTENSIONS) {
                Bitmap.Config.RGB_565
            } else {
                Bitmap.Config.ARGB_8888
            }
        }
        val decoded = BitmapFactory.decodeFile(original.path, options) ?: return null
        val scaled = try {
            Bitmap.createBitmap(
                decoded, 0, 0, decoded.width, decoded.height,
                scaleMatrix(decoded, original),
                true,
            )
        } catch (e: OutOfMemoryError) {
            null
        }
        if (scaled !== decoded) decoded.recycle()
        if (scaled == null) return null
        val format = imageOutputFormat(name, original.length())
        val output = File(original.parentFile, replaceExtension(name, format.extension))
        // 先写到单独的临时文件：目标文件可能和原文件同名，直接写会毁掉原图。
        val temp = File(original.parentFile, ".recompress-${UUID.randomUUID()}.${format.extension}")
        try {
            FileOutputStream(temp).use { stream ->
                val ok = if (format == ImageOutput.PNG) {
                    scaled.compress(Bitmap.CompressFormat.PNG, 100, stream)
                } else {
                    scaled.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, stream)
                }
                if (!ok) throw IOException("图片编码失败")
            }
        } catch (e: Exception) {
            // 编码失败时只清掉临时文件，原图留着给调用方原样上传。
            temp.delete()
            return null
        } finally {
            scaled.recycle()
        }
        return Recompressed(commitRecompressedFile(original, temp, output), format)
    }

    /** 先按 EXIF 方向转正，再等比缩到长边不超过 [MAX_IMAGE_EDGE]。 */
    private fun scaleMatrix(source: Bitmap, original: File): Matrix {
        val orientation = runCatching {
            ExifInterface(original.path).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
        val rotates = orientation == ExifInterface.ORIENTATION_ROTATE_90 ||
            orientation == ExifInterface.ORIENTATION_ROTATE_270 ||
            orientation == ExifInterface.ORIENTATION_TRANSPOSE ||
            orientation == ExifInterface.ORIENTATION_TRANSVERSE
        val targetWidth = if (rotates) source.height else source.width
        val targetHeight = if (rotates) source.width else source.height
        val (limitWidth, limitHeight) = imageTargetSize(targetWidth, targetHeight, MAX_IMAGE_EDGE)
        val scale = minOf(
            limitWidth.toFloat() / targetWidth,
            limitHeight.toFloat() / targetHeight,
        )
        return Matrix().apply {
            when (orientation) {
                ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
                ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
                ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
                    setRotate(180f)
                    postScale(-1f, 1f)
                }

                ExifInterface.ORIENTATION_TRANSPOSE -> {
                    setRotate(90f)
                    postScale(-1f, 1f)
                }

                ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
                ExifInterface.ORIENTATION_TRANSVERSE -> {
                    setRotate(270f)
                    postScale(-1f, 1f)
                }

                ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(270f)
            }
            postScale(scale, scale)
        }
    }
}
