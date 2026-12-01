package com.chatbot.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.domain.Source
import com.chatbot.android.ui.markdown.SiteLogo
import com.chatbot.android.ui.theme.LocalChatBotColors
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale

private val MetaText = TextStyle(fontWeight = FontWeight.Medium, fontSize = 12.sp, lineHeight = 17.sp)
private val DateText = MetaText.copy(fontWeight = FontWeight.Normal)
private val TitleText = TextStyle(fontWeight = FontWeight.Medium, fontSize = 16.sp, lineHeight = 25.sp)
private val SnippetText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 20.sp)
private val BadgeText = TextStyle(fontWeight = FontWeight.Medium, fontSize = 11.sp, lineHeight = 14.sp)

/**
 * 搜索结果与引用来源的列表，对应 Web 的 `SourceCard.tsx`。
 * 每一条左边是与正文引用角标对应的编号，站点名前面是站点图标（Web 的 `SourceCard`）；
 * 从某个角标点进来时，[focusIndex] 对应的那一条高亮并排在最前面。
 * 点任意一条用系统浏览器打开（Chrome Custom Tabs）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SourcesBottomSheet(
    sources: List<Source>,
    onDismiss: () -> Unit,
    focusIndex: Int? = null,
) {
    val context = LocalContext.current
    // 标题占第 0 项，编号从 1 开始的来源正好排在编号相同的序号上。
    val listState = rememberLazyListState(initialFirstVisibleItemIndex = focusIndex ?: 0)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(bottom = 16.dp),
        ) {
            item(key = "title", contentType = "title") {
                Text(
                    text = "参考来源 (${sources.size})",
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            items(sources, key = { it.index }, contentType = { "source" }) { source ->
                SourceCard(
                    source = source,
                    highlighted = source.index == focusIndex,
                    onClick = { openInBrowser(context, source.url) },
                )
            }
        }
    }
}

/** 一条来源：编号、站点名与日期、两行标题、两行摘要。 */
@Composable
private fun SourceCard(source: Source, highlighted: Boolean, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 2.dp)
            .clip(shape)
            .background(if (highlighted) chatColors.pressHighlight else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            modifier = Modifier
                .size(18.dp)
                .clip(RoundedCornerShape(100.dp))
                .background(chatColors.tag),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = source.index.toString(),
                style = BadgeText,
                color = scheme.onSurfaceVariant,
                maxLines = 1,
            )
        }
        Spacer(Modifier.width(10.dp))
        Column(modifier = Modifier.weight(1f)) {
            val date = formatPublishedAt(source.publishedAt)
            // 没有站名和日期时也把站点图标露出来（Web 的 SourceCard 只要有元数据就显示这一行）。
            if (source.siteName.isNotEmpty() || date.isNotEmpty() || !source.siteIcon.isNullOrEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SiteLogo(url = source.siteIcon, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    if (source.siteName.isNotEmpty()) {
                        Text(
                            text = source.siteName,
                            modifier = Modifier.weight(1f, fill = false),
                            style = MetaText,
                            color = scheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (source.siteName.isNotEmpty() && date.isNotEmpty()) {
                        Spacer(Modifier.width(3.dp))
                        Box(
                            modifier = Modifier
                                .width(1.dp)
                                .height(12.dp)
                                .background(chatColors.borderL3),
                        )
                        Spacer(Modifier.width(3.dp))
                    }
                    if (date.isNotEmpty()) {
                        Text(
                            text = date,
                            modifier = Modifier.weight(1f, fill = false),
                            style = DateText,
                            color = scheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Spacer(Modifier.height(6.dp))
            }
            Text(
                text = source.title,
                style = TitleText,
                color = scheme.onSurface,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val snippet = source.snippet
            if (!snippet.isNullOrEmpty()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    text = snippet,
                    style = SnippetText,
                    color = scheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/**
 * 来源日期显示为 YYYY/MM/DD；无法解析的日期原样显示（Web 的 `formatDate`）。
 * 搜索结果是 RFC 3339 时间，按本地时区取日期；没有时区的 `YYYY-MM-DD` 按 UTC 的当天理解，
 * 与浏览器一致。
 */
fun formatPublishedAt(value: String?): String {
    val text = value?.trim().orEmpty()
    if (text.isEmpty()) {
        return ""
    }
    val zone = ZoneId.systemDefault()
    val date = runCatching { OffsetDateTime.parse(text).atZoneSameInstant(zone).toLocalDate() }
        .recoverCatching { Instant.parse(text).atZone(zone).toLocalDate() }
        .recoverCatching { LocalDate.parse(text).atStartOfDay(ZoneOffset.UTC).withZoneSameInstant(zone).toLocalDate() }
        .getOrNull()
    return if (date == null) {
        text
    } else {
        "%04d/%02d/%02d".format(Locale.ROOT, date.year, date.monthValue, date.dayOfMonth)
    }
}
