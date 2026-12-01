package com.chatbot.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.chatbot.android.LoginResult
import com.chatbot.android.ProbeResult
import com.chatbot.android.data.isPlainHttp
import com.chatbot.android.ui.theme.ThemeMode
import kotlinx.coroutines.launch

/**
 * 服务器地址与口令登录页。连接成功后由 [com.chatbot.android.AppCoordinator] 切到聊天页，
 * 这里只负责收集输入、显示加载/错误状态，并把口令交给容器处理（界面不保存、不打印）。
 */
@Composable
fun SetupLoginScreen(
    initialUrl: String,
    needsPassword: Boolean,
    notice: String?,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    onProbe: suspend (String) -> ProbeResult,
    onLogin: suspend (String, String) -> LoginResult,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    var urlText by rememberSaveable(initialUrl) { mutableStateOf(initialUrl) }
    var password by rememberSaveable { mutableStateOf("") }
    var passwordVisible by rememberSaveable { mutableStateOf(false) }
    var showPassword by rememberSaveable(needsPassword) { mutableStateOf(needsPassword) }
    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var noticeText by remember(notice) { mutableStateOf(notice) }
    val scope = rememberCoroutineScope()

    fun connect() {
        if (busy) {
            return
        }
        busy = true
        errorText = null
        scope.launch {
            val result = runCatching { onProbe(urlText) }
                .getOrElse { ProbeResult.Error(it.message ?: "连接失败，请稍后重试") }
            when (result) {
                ProbeResult.Ready -> Unit
                is ProbeResult.NeedsPassword -> {
                    urlText = result.baseUrl
                    showPassword = true
                    noticeText = null
                }
                is ProbeResult.Error -> errorText = result.message
            }
            busy = false
        }
    }

    fun login() {
        if (busy) {
            return
        }
        busy = true
        errorText = null
        scope.launch {
            val result = runCatching { onLogin(urlText, password) }
                .getOrElse { LoginResult.Error(it.message ?: "登录失败，请稍后重试") }
            when (result) {
                LoginResult.Success -> Unit
                is LoginResult.WrongPassword -> errorText = result.message
                is LoginResult.Error -> errorText = result.message
            }
            busy = false
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.background)
            .statusBarsPadding()
            .imePadding()
            .navigationBarsPadding(),
    ) {
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val viewportHeight = maxHeight
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState()),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = viewportHeight)
                        .padding(horizontal = 24.dp)
                        .padding(top = 24.dp, bottom = 96.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Column(
                        modifier = Modifier
                            .widthIn(max = 420.dp)
                            .fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        BrandMark()
                        Spacer(Modifier.height(16.dp))
                        Text(
                            text = "ChatBot",
                            style = MaterialTheme.typography.headlineMedium,
                            color = scheme.onBackground,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = "连接你的自托管聊天站",
                            style = MaterialTheme.typography.bodyMedium,
                            color = scheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.height(28.dp))

                        noticeText?.let { text ->
                            Banner(text = text, isError = false)
                            Spacer(Modifier.height(12.dp))
                        }
                        errorText?.let { text ->
                            Banner(text = text, isError = true)
                            Spacer(Modifier.height(12.dp))
                        }

                        OutlinedTextField(
                            value = urlText,
                            onValueChange = {
                                urlText = it
                                if (errorText != null) {
                                    errorText = null
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !showPassword && !busy,
                            singleLine = true,
                            label = { Text("服务器地址") },
                            placeholder = { Text("https://chat.example.com") },
                            shape = RoundedCornerShape(14.dp),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Go,
                            ),
                            keyboardActions = KeyboardActions(onGo = { connect() }),
                        )

                        AnimatedVisibility(visible = isPlainHttp(urlText)) {
                            Surface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(top = 8.dp),
                                shape = RoundedCornerShape(10.dp),
                                color = scheme.surfaceContainerLow,
                                border = BorderStroke(1.dp, scheme.outlineVariant),
                            ) {
                                Row(
                                    modifier = Modifier.padding(
                                        horizontal = 10.dp,
                                        vertical = 8.dp,
                                    ),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Canvas(Modifier.size(6.dp)) {
                                        drawCircle(color = scheme.primary)
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = "明文 HTTP 连接，建议仅用于局域网或 adb 调试",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = scheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }

                        Spacer(Modifier.height(16.dp))

                        if (!showPassword) {
                            Button(
                                onClick = { connect() },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(50.dp),
                                enabled = !busy && urlText.isNotBlank(),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                if (busy) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(20.dp),
                                        color = scheme.onPrimary,
                                        strokeWidth = 2.dp,
                                    )
                                } else {
                                    Text("连接", style = MaterialTheme.typography.labelLarge)
                                }
                            }
                        }

                        AnimatedVisibility(visible = showPassword) {
                            Column(modifier = Modifier.fillMaxWidth()) {
                                OutlinedTextField(
                                    value = password,
                                    onValueChange = {
                                        password = it
                                        if (errorText != null) {
                                            errorText = null
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                    enabled = !busy,
                                    singleLine = true,
                                    label = { Text("访问口令") },
                                    shape = RoundedCornerShape(14.dp),
                                    visualTransformation = if (passwordVisible) {
                                        VisualTransformation.None
                                    } else {
                                        PasswordVisualTransformation()
                                    },
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Password,
                                        imeAction = ImeAction.Done,
                                    ),
                                    keyboardActions = KeyboardActions(onDone = { login() }),
                                    trailingIcon = {
                                        TextButton(
                                            onClick = { passwordVisible = !passwordVisible },
                                        ) {
                                            Text(
                                                text = if (passwordVisible) "隐藏" else "显示",
                                                style = MaterialTheme.typography.labelMedium,
                                            )
                                        }
                                    },
                                )
                                Spacer(Modifier.height(12.dp))
                                Button(
                                    onClick = { login() },
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(50.dp),
                                    enabled = !busy && password.isNotBlank(),
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    if (busy) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(20.dp),
                                            color = scheme.onPrimary,
                                            strokeWidth = 2.dp,
                                        )
                                    } else {
                                        Text("登录", style = MaterialTheme.typography.labelLarge)
                                    }
                                }
                                TextButton(
                                    onClick = {
                                        showPassword = false
                                        password = ""
                                        errorText = null
                                    },
                                    modifier = Modifier.align(Alignment.CenterHorizontally),
                                    enabled = !busy,
                                ) {
                                    Text(
                                        text = "更换服务器",
                                        style = MaterialTheme.typography.labelLarge,
                                        color = scheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(
                text = "外观",
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(5.dp))
            ThemeModeSelector(
                selected = themeMode,
                onSelect = onThemeModeChange,
            )
        }
    }
}

@Composable
private fun Banner(text: String, isError: Boolean) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = if (isError) scheme.errorContainer else scheme.surfaceContainerLow,
        border = if (isError) {
            BorderStroke(1.dp, scheme.error.copy(alpha = 0.2f))
        } else {
            BorderStroke(1.dp, scheme.outlineVariant)
        },
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            style = MaterialTheme.typography.bodySmall,
            color = if (isError) scheme.onErrorContainer else scheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun BrandMark() {
    val scheme = MaterialTheme.colorScheme
    Box(
        modifier = Modifier
            .size(56.dp)
            .clip(RoundedCornerShape(18.dp))
            .background(scheme.primary),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(30.dp)) {
            val w = size.width
            val h = size.height
            val stroke = 1.8.dp.toPx()
            drawRoundRect(
                color = scheme.onPrimary,
                topLeft = Offset(w * 0.08f, h * 0.12f),
                size = Size(w * 0.84f, h * 0.62f),
                cornerRadius = CornerRadius(w * 0.16f),
                style = Stroke(width = stroke),
            )
            val tail = Path().apply {
                moveTo(w * 0.28f, h * 0.74f)
                lineTo(w * 0.24f, h * 0.92f)
                lineTo(w * 0.47f, h * 0.74f)
            }
            drawPath(
                path = tail,
                color = scheme.onPrimary,
                style = Stroke(
                    width = stroke,
                    cap = StrokeCap.Round,
                    join = StrokeJoin.Round,
                ),
            )
            val dotY = h * 0.43f
            drawCircle(scheme.onPrimary, radius = w * 0.035f, center = Offset(w * 0.34f, dotY))
            drawCircle(scheme.onPrimary, radius = w * 0.035f, center = Offset(w * 0.50f, dotY))
            drawCircle(scheme.onPrimary, radius = w * 0.035f, center = Offset(w * 0.66f, dotY))
        }
    }
}
