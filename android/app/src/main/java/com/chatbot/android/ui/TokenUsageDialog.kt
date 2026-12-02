package com.chatbot.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.AssistantMessage

/**
 * 一条回答的 Token 用量：左边是名称、右边是数值的几行，内容见 [tokenUsageRows]。
 * 模型、用量和结束原因里没有记录的不列；一行都没有时说明这条回复没有记录用量。
 */
@Composable
internal fun TokenUsageDialog(message: AssistantMessage, onDismiss: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val labelStyle: TextStyle = MaterialTheme.typography.bodyMedium
    val valueStyle = labelStyle.copy(fontFeatureSettings = "tnum")
    val rows = remember(message.model, message.usage, message.stopReason, message.status) {
        tokenUsageRows(message.model, message.usage, message.stopReason, message.status)
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = "Token 用量",
                style = MaterialTheme.typography.titleMedium,
                color = scheme.onSurface,
            )
        },
        text = {
            if (rows.isEmpty()) {
                Text(
                    text = "这条回复没有记录用量。",
                    style = labelStyle,
                    color = scheme.onSurfaceVariant,
                )
            } else {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    rows.forEach { row ->
                        Row(modifier = Modifier.fillMaxWidth()) {
                            Text(
                                text = row.label,
                                modifier = Modifier.weight(1f),
                                style = labelStyle,
                                color = scheme.onSurfaceVariant,
                            )
                            Text(text = row.value, style = valueStyle, color = scheme.onSurface)
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text("确定")
            }
        },
        containerColor = scheme.surfaceContainerLow,
    )
}
