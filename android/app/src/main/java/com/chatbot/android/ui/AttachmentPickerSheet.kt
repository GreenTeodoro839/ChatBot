package com.chatbot.android.ui

import android.content.ActivityNotFoundException
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.chatbot.android.data.AttachmentHelper
import com.chatbot.android.ui.markdown.ReplyIcons
import java.io.File

/** 相册一次最多选几张。 */
private const val PHOTO_PICKER_MAX_ITEMS = 6

/**
 * 附件选择的弹层：拍照 / 从相册选择 / 选择文件。
 *
 * 对系统选择器的登记必须一直留在组合里：弹层在点了一项之后马上关掉，而系统的返回结果要晚得多，
 * 所以登记放在这个组件里，由聊天页一直组合着，弹层本身只在 [visible] 时显示。
 * 选中的内容交给 [onPicked]（相册和文件）或 [onCaptured]（拍照，交出写好照片的文件）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AttachmentPickerHost(
    visible: Boolean,
    onDismiss: () -> Unit,
    onPicked: (List<Uri>) -> Unit,
    onCaptured: (File) -> Unit,
    onError: (String) -> Unit,
) {
    val context = LocalContext.current
    // 拍照期间进程可能被系统回收，回来时还要知道照片写在了哪里。
    var pendingCameraPath by rememberSaveable { mutableStateOf<String?>(null) }

    val takePicture = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val file = pendingCameraPath?.let(::File)
        pendingCameraPath = null
        if (saved && file != null && file.length() > 0L) {
            onCaptured(file)
        } else {
            file?.delete()
        }
    }
    val pickPhotos = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(maxItems = PHOTO_PICKER_MAX_ITEMS),
    ) { uris ->
        if (uris.isNotEmpty()) onPicked(uris)
    }
    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) onPicked(uris)
    }

    if (!visible) return

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(bottom = 16.dp),
        ) {
            Text(
                text = "添加附件",
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
            PickerRow(icon = ReplyIcons.Camera, text = "拍照") {
                val file = AttachmentHelper.newCameraPhotoFile(context)
                try {
                    // 相机把照片写进应用缓存里的这个文件，通过 FileProvider 授权给它。
                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                    pendingCameraPath = file.path
                    takePicture.launch(uri)
                    onDismiss()
                } catch (e: RuntimeException) {
                    // 没有能拍照的应用，或者这台机器上的相机不认这个地址。
                    pendingCameraPath = null
                    file.delete()
                    onError("无法打开相机")
                }
            }
            PickerRow(icon = ReplyIcons.Photo, text = "从相册选择") {
                try {
                    pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    onDismiss()
                } catch (e: ActivityNotFoundException) {
                    onError("没有可以选择图片的应用")
                }
            }
            PickerRow(icon = ReplyIcons.File, text = "选择文件") {
                try {
                    pickFiles.launch(arrayOf("*/*"))
                    onDismiss()
                } catch (e: ActivityNotFoundException) {
                    onError("没有可以选择文件的应用")
                }
            }
        }
    }
}

@Composable
private fun PickerRow(icon: ImageVector, text: String, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = scheme.onSurface,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.bodyLarge,
            color = scheme.onSurface,
        )
    }
}
