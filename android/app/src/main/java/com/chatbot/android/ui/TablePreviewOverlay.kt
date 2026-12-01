package com.chatbot.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.ui.markdown.MarkdownBlock
import com.chatbot.android.ui.markdown.PreviewTableLayout
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.markdown.TableCard
import com.chatbot.android.ui.markdown.rememberBodyMarkdownStyle
import com.chatbot.android.ui.markdown.tableToMarkdown
import kotlinx.coroutines.delay

private val MetaText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 12.5.sp, lineHeight = 18.sp)
private val ActionText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 20.sp)

/**
 * 表格的全屏预览，盖在整个聊天页上面（借鉴 DeepSeek 的 `TablePreviewActivity`）。
 *
 * 顶栏是「表格预览」、行数列数、复制成 Markdown 和关闭；下面是同一张表格卡片，
 * 字大一号、单元格更宽。表格比屏幕宽时在卡片里横向滚动，比屏幕高时整页上下滚动。
 * 单元格里的引用角标照常可以点，点了在预览上面弹出来源列表。
 */
@Composable
fun TablePreviewOverlay(
    table: MarkdownBlock.Table,
    onCitationClick: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val style = rememberBodyMarkdownStyle()
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_500L)
            copied = false
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = scheme.background) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(64.dp)
                    .padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "表格预览",
                        style = MaterialTheme.typography.titleMedium,
                        color = scheme.onSurface,
                        maxLines = 1,
                    )
                    Text(
                        text = "${table.rows.size} 行 × ${table.headers.size} 列",
                        style = MetaText,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(
                            onClick = {
                                copyToClipboard(context, tableToMarkdown(table))
                                copied = true
                            },
                        )
                        .semantics {
                            role = Role.Button
                            contentDescription = "复制为 Markdown"
                        }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = ReplyIcons.Copy,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.width(5.dp))
                    Text(
                        text = if (copied) "已复制" else "复制",
                        style = ActionText,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(RoundedCornerShape(100.dp))
                        .clickable(onClick = onDismiss)
                        .semantics { contentDescription = "关闭表格预览" },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Filled.Close,
                        contentDescription = null,
                        modifier = Modifier.size(20.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                }
            }

            // 表格比屏幕高时整页上下滚动；比屏幕宽时在卡片里面横向滚动。
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = PreviewTableLayout.horizontalInset, vertical = 4.dp),
            ) {
                TableCard(
                    table = table,
                    style = style,
                    textColor = scheme.onSurface,
                    onCitationClick = onCitationClick,
                    layout = PreviewTableLayout,
                    onExpand = null,
                )
            }
        }
    }
}

private fun copyToClipboard(context: Context, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("chatbot-table", text))
}
