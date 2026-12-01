package com.chatbot.android.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.chatbot.android.R
import com.chatbot.android.data.fileExtension
import com.chatbot.android.data.isImageFileName
import com.chatbot.android.domain.OutputFile
import com.chatbot.android.ui.theme.LocalChatBotColors
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

private const val FILE_PROVIDER_AUTHORITY_SUFFIX = ".fileprovider"

/** 应用自己留的那份下载文件放在缓存目录的这里（FileProvider 共享的范围，见 `file_paths.xml`）。 */
private const val DOWNLOADS_DIR = "downloads"

/** 输出图片的缩略图：按宽度一行能放几个就放几个，最小边长 104dp；最多先摆这么多张。 */
private val OUTPUT_IMAGE_UNIT = 104.dp
private const val OUTPUT_IMAGE_LIMIT = 9
private val OUTPUT_IMAGE_SHAPE = RoundedCornerShape(12.dp)
private val OUTPUT_GAP = 8.dp

/** 路径的最后一段：卡片上显示的名字，也是保存时的文件名。 */
internal fun outputFileName(file: OutputFile): String = file.path.substringAfterLast('/').ifEmpty { file.path }

/**
 * 回答下方展示本轮产出的工作区文件（Web 的 `WorkspaceFiles` 与 `doc/android/03-ui-ux.md`）：
 * 图片摆成圆角缩略图，点了全屏预览；其余文件每个一张卡片，点了下载并用系统应用打开。
 * 没有文件时不渲染。
 *
 * [workspaceFileUrl] 把工作区路径换成下载接口的地址；没有会话（还没落盘的新对话）时为 null，
 * 此时图片不加载、文件点了也没反应。
 */
@Composable
fun WorkspaceFilesSection(
    files: List<OutputFile>,
    workspaceFileUrl: ((path: String) -> String?)?,
    downloading: Set<String>,
    onOpenImage: (model: Any, name: String) -> Unit,
    onOpenFile: (OutputFile) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (files.isEmpty()) return
    val chatColors = LocalChatBotColors.current
    val images = files.filter { isImageFileName(it.path) }
    val shownImages = images.take(OUTPUT_IMAGE_LIMIT)
    val hiddenImages = images.size - shownImages.size
    val documents = files.filterNot { isImageFileName(it.path) }

    Column(modifier = modifier.fillMaxWidth().padding(top = OUTPUT_GAP)) {
        if (shownImages.isNotEmpty()) {
            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val columns = (maxWidth / OUTPUT_IMAGE_UNIT).toInt().coerceAtLeast(1)
                val side: Dp = (maxWidth - OUTPUT_GAP * (columns - 1)) / columns
                FlowLayout(
                    modifier = Modifier.fillMaxWidth(),
                    lineGap = OUTPUT_GAP,
                    itemSpacing = OUTPUT_GAP,
                    itemAlignment = Alignment.Top,
                ) {
                    shownImages.forEach { file ->
                        val url = workspaceFileUrl?.invoke(file.path)
                        OutputImage(
                            model = url,
                            name = outputFileName(file),
                            size = side,
                            onClick = { if (url != null) onOpenImage(url, outputFileName(file)) },
                        )
                    }
                    if (hiddenImages > 0) {
                        Box(
                            modifier = Modifier
                                .size(side)
                                .clip(OUTPUT_IMAGE_SHAPE)
                                .background(chatColors.skeleton),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = "+$hiddenImages",
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
        if (documents.isNotEmpty()) {
            FlowLayout(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = if (shownImages.isNotEmpty()) OUTPUT_GAP else 0.dp),
                lineGap = OUTPUT_GAP,
                itemSpacing = OUTPUT_GAP,
                itemAlignment = Alignment.Bottom,
            ) {
                documents.forEach { file ->
                    FileCard(
                        name = outputFileName(file),
                        size = file.size,
                        downloading = file.path in downloading,
                        onClick = { onOpenFile(file) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

/** 工作区里的图片产出：圆角缩略图，点开全屏预览。 */
@Composable
private fun OutputImage(model: String?, name: String, size: Dp, onClick: () -> Unit) {
    val chatColors = LocalChatBotColors.current
    ChatImage(
        model = model,
        contentDescription = name,
        modifier = Modifier
            .size(size)
            .clip(OUTPUT_IMAGE_SHAPE)
            .background(chatColors.skeleton)
            .border(1.dp, chatColors.borderL2, OUTPUT_IMAGE_SHAPE)
            .clickable(enabled = model != null, onClick = onClick),
    )
}

// ---------------------------------------------------------------------------
// 保存与打开
// ---------------------------------------------------------------------------

/**
 * 存下来的文件。[file] 是应用自己留的那一份，用来交给系统应用打开；
 * [publicUri] 是用户在文件管理里能找到的另一份：Android 10 起在系统的「下载」或相册里
 * （`content://`），更早的系统在应用自己的外部目录里（`file://`）。没存成时为 null。
 */
class SavedFile(
    val file: File,
    val publicUri: Uri?,
) {
    /** 是否存进了系统的「下载」或相册。 */
    val inSystemLibrary: Boolean get() = publicUri?.scheme == "content"
}

/**
 * 把下载下来的文件（工作区产出或消息附件）存下来。先写进缓存目录的 downloads，再往用户找得到的地方
 * 存一份：Android 10 起是系统的「下载」，不用申请权限；更早的系统没有公共目录的写权限，
 * 放应用自己的外部目录（卸载时一起删掉）。后一份存不成不影响打开。
 * [fileName] 应当只是一个文件名，不带路径。
 */
fun saveDownloadedFile(context: Context, bytes: ByteArray, fileName: String): SavedFile {
    val cacheDir = File(context.cacheDir, DOWNLOADS_DIR).apply { mkdirs() }
    val file = File(cacheDir, uniqueFileName(cacheDir, fileName))
    FileOutputStream(file).use { it.write(bytes) }

    val publicUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        writeToMediaStore(
            resolver = context.contentResolver,
            bytes = bytes,
            collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            relativePath = Environment.DIRECTORY_DOWNLOADS,
            name = fileName,
        )
    } else {
        writeToExternalFiles(context, bytes, Environment.DIRECTORY_DOWNLOADS, subDirectory = null, name = fileName)
    }
    return SavedFile(file = file, publicUri = publicUri)
}

/**
 * 把看大图时的那张图片存进相册：Android 10 起进系统的 Pictures/<应用名>，更早的系统进应用自己的
 * Pictures/<应用名>。PNG 原样无损保存，其余按 JPEG 存。返回相册里的地址，没存成时为 null。
 */
fun saveImageToGallery(context: Context, bitmap: Bitmap, fileName: String): Uri? {
    val png = fileExtension(fileName) == "png"
    val format = if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
    val bytes = ByteArrayOutputStream().use { stream ->
        if (!bitmap.compress(format, if (png) 100 else 95, stream)) return null
        stream.toByteArray()
    }
    val folder = context.getString(R.string.app_name)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        writeToMediaStore(
            resolver = context.contentResolver,
            bytes = bytes,
            collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            relativePath = "${Environment.DIRECTORY_PICTURES}/$folder",
            name = if (png) fileName else replaceJpegExtension(fileName),
        )
    } else {
        writeToExternalFiles(
            context,
            bytes,
            Environment.DIRECTORY_PICTURES,
            subDirectory = folder,
            name = if (png) fileName else replaceJpegExtension(fileName),
        )
    }
}

/** 存成 JPEG 时把名字的后缀换成 jpg，相册应用靠它认格式。 */
private fun replaceJpegExtension(name: String): String {
    val dot = name.lastIndexOf('.')
    return if (dot > 0) "${name.substring(0, dot)}.jpg" else "$name.jpg"
}

/**
 * 用系统应用打开存下来的文件；没有能打开它的应用时弹出分享面板。
 * 返回 true 表示打开了查看应用，false 表示弹出的是分享面板。
 */
fun openSavedFile(context: Context, saved: SavedFile): Boolean {
    val uri = FileProvider.getUriForFile(context, context.packageName + FILE_PROVIDER_AUTHORITY_SUFFIX, saved.file)
    val mimeType = mimeTypeOf(saved.file.name)
    val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or
        (if (context !is Activity) Intent.FLAG_ACTIVITY_NEW_TASK else 0)
    try {
        context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, mimeType)
                .addFlags(flags),
        )
        return true
    } catch (e: ActivityNotFoundException) {
        val share = Intent(Intent.ACTION_SEND)
            .setType(mimeType)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(flags)
        runCatching {
            context.startActivity(Intent.createChooser(share, saved.file.name).addFlags(flags))
        }
        return false
    }
}

/** Android 10 起：往 MediaStore 的 [relativePath] 里写一个文件。系统会自动给重名的文件加序号。 */
private fun writeToMediaStore(
    resolver: ContentResolver,
    bytes: ByteArray,
    collection: Uri,
    relativePath: String,
    name: String,
): Uri? {
    val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mimeTypeOf(name))
        put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
        // 写完之前先挡住，别让别的应用看到一个半截文件。
        put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val uri = resolver.insert(collection, values) ?: return null
    return try {
        resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("无法写入系统目录")
        values.clear()
        values.put(MediaStore.MediaColumns.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        uri
    } catch (e: Exception) {
        resolver.delete(uri, null, null)
        null
    }
}

/** Android 9 及以下：放进应用自己的外部目录（不需要权限）。目录不可用时退回缓存目录。 */
private fun writeToExternalFiles(
    context: Context,
    bytes: ByteArray,
    directory: String,
    subDirectory: String?,
    name: String,
): Uri? {
    val base = context.getExternalFilesDir(directory) ?: return null
    val dir = if (subDirectory != null) File(base, subDirectory) else base
    if (!dir.exists() && !dir.mkdirs()) return null
    val file = File(dir, uniqueFileName(dir, name))
    return try {
        FileOutputStream(file).use { it.write(bytes) }
        Uri.fromFile(file)
    } catch (e: IOException) {
        null
    }
}

/** 目录里已经有同名文件时加上「 (2)」「 (3)」，扩展名留着。 */
private fun uniqueFileName(dir: File, name: String): String {
    if (!File(dir, name).exists()) return name
    var index = 2
    while (true) {
        val dot = name.lastIndexOf('.')
        val candidate = if (dot > 0) "${name.substring(0, dot)} ($index)${name.substring(dot)}" else "$name ($index)"
        if (!File(dir, candidate).exists()) return candidate
        index++
    }
}

/** 按后缀查 MIME；查不到时用通配类型，交给系统列出所有能打开文件的应用。 */
private fun mimeTypeOf(name: String): String {
    val fromExtension = MimeTypeMap.getSingleton().getMimeTypeFromExtension(fileExtension(name))
    return fromExtension ?: WILDCARD_MIME
}

private const val WILDCARD_MIME = "*/*"
