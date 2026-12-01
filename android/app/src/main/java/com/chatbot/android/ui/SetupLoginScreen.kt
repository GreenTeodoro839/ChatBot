package com.chatbot.android.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.LoginResult
import com.chatbot.android.ProbeResult
import com.chatbot.android.data.isPlainHttp
import com.chatbot.android.ui.theme.LocalChatBotColors
import com.chatbot.android.ui.theme.ThemeMode
import kotlinx.coroutines.launch

private val FieldText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 16.sp, lineHeight = 24.sp)
private val ButtonText = TextStyle(fontWeight = FontWeight.Medium, fontSize = 14.sp, lineHeight = 22.sp)
private val MessageText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 20.sp)

/**
 * 服务器地址与口令登录页，样式照 Web 的 `LoginScreen.tsx`：应用名、输入框和主按钮。
 * 连接成功后由 [com.chatbot.android.AppCoordinator] 切到聊天页，
 * 这里只负责收集输入、显示加载/错误状态，并把口令交给容器处理（界面不保存、不打印）。
 *
 * 整页只有一根可滚动的竖列，外观选择器排在内容的最末尾。键盘弹出后页面变矮，
 * 上下留白跟着收缩，仍然放不下时整页滚动，输入框和按钮不会被任何浮层盖住。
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

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        // 软键盘占掉的高度算在外层，这里就是当前可用的高度。
        val viewportHeight = maxHeight
        // 输入框、错误提示和主按钮作为一组：焦点落进输入框（或页面高度变化）时整组一起移进视口。
        val formRequester = remember { BringIntoViewRequester() }
        var fieldFocused by remember { mutableStateOf(false) }
        LaunchedEffect(fieldFocused, viewportHeight) {
            if (fieldFocused) {
                formRequester.bringIntoView()
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState()),
        ) {
            Column(
                // 至少撑满一屏：空间富余时留白把表单推到中间，键盘弹出后留白收缩到 0。
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = viewportHeight)
                    .padding(horizontal = 24.dp, vertical = 20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Spacer(Modifier.weight(1f))

                Text(
                    text = "ChatBot",
                    style = TextStyle(fontWeight = FontWeight.Bold, fontSize = 28.sp, lineHeight = 38.sp),
                    color = scheme.onBackground,
                )
                Spacer(Modifier.height(12.dp))

                Column(
                    modifier = Modifier
                        .widthIn(max = 360.dp)
                        .fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    noticeText?.let { text ->
                        Text(
                            text = text,
                            modifier = Modifier.padding(bottom = 8.dp),
                            style = MessageText,
                            color = scheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )
                    }

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .bringIntoViewRequester(formRequester),
                    ) {
                        if (!showPassword) {
                            PillField(
                                value = urlText,
                                onValueChange = {
                                    urlText = it
                                    errorText = null
                                },
                                placeholder = "服务器地址，如 https://chat.example.com",
                                enabled = !busy,
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Uri,
                                    imeAction = ImeAction.Go,
                                ),
                                keyboardActions = KeyboardActions(onGo = { connect() }),
                                onFocused = { fieldFocused = it },
                            )
                            if (isPlainHttp(urlText)) {
                                Spacer(Modifier.height(8.dp))
                                Text(
                                    text = "明文 HTTP 连接，建议仅用于局域网或 adb 调试",
                                    style = MessageText,
                                    color = scheme.onSurfaceVariant,
                                )
                            }
                        } else {
                            PillField(
                                value = password,
                                onValueChange = {
                                    password = it
                                    errorText = null
                                },
                                placeholder = "请输入访问口令",
                                enabled = true,
                                readOnly = busy,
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
                                onFocused = { fieldFocused = it },
                                trailing = {
                                    Text(
                                        text = if (passwordVisible) "隐藏" else "显示",
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(6.dp))
                                            .clickable(enabled = !busy) { passwordVisible = !passwordVisible }
                                            .padding(horizontal = 4.dp, vertical = 6.dp),
                                        style = ButtonText,
                                        color = scheme.primary,
                                    )
                                },
                            )
                        }

                        Spacer(Modifier.height(12.dp))
                        // 错误提示固定占一行高，出没时按钮不会上下跳。
                        Text(
                            text = errorText.orEmpty(),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 20.dp),
                            style = MessageText,
                            color = scheme.error,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(12.dp))

                        PrimaryButton(
                            text = if (showPassword) "登录" else "连接",
                            busy = busy,
                            enabled = !busy && (if (showPassword) password.isNotBlank() else urlText.isNotBlank()),
                            onClick = { if (showPassword) login() else connect() },
                        )
                    }

                    if (showPassword) {
                        Text(
                            text = "更换服务器",
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !busy) {
                                    showPassword = false
                                    password = ""
                                    errorText = null
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            style = ButtonText,
                            color = scheme.onSurfaceVariant,
                        )
                    }
                }

                Spacer(Modifier.weight(1f))

                // 外观选择器是内容的最后一项，跟着页面一起滚动，不会压在输入框或按钮上。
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
}

/**
 * 输入框，样式照 Web 的 `.input`：52dp 高的胶囊，浅灰底，获得焦点时描一圈品牌蓝的细边。
 */
@Composable
private fun PillField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    enabled: Boolean,
    keyboardOptions: KeyboardOptions,
    keyboardActions: KeyboardActions,
    onFocused: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    readOnly: Boolean = false,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    trailing: (@Composable () -> Unit)? = null,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    var focused by remember { mutableStateOf(false) }
    val borderColor by animateColorAsState(
        targetValue = if (focused) scheme.primary else Color.Transparent,
        animationSpec = tween(durationMillis = 200),
        label = "field-border",
    )
    val shape = RoundedCornerShape(26.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(52.dp)
            .clip(shape)
            .background(chatColors.loginInput)
            .border(1.dp, borderColor, shape)
            .padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = Modifier
                .weight(1f)
                .onFocusChanged {
                    focused = it.isFocused
                    onFocused(it.isFocused)
                },
            enabled = enabled,
            readOnly = readOnly,
            textStyle = FieldText.copy(color = scheme.onSurface),
            cursorBrush = SolidColor(scheme.primary),
            singleLine = true,
            visualTransformation = visualTransformation,
            keyboardOptions = keyboardOptions,
            keyboardActions = keyboardActions,
            decorationBox = { innerTextField ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) {
                        Text(text = placeholder, style = FieldText, color = chatColors.labelCaption)
                    }
                    innerTextField()
                }
            },
        )
        if (trailing != null) {
            Spacer(Modifier.size(8.dp))
            trailing()
        }
    }
}

/** 主按钮，样式照 Web 的 `.button.primary`：40dp 高的胶囊，禁用时半透明。 */
@Composable
private fun PrimaryButton(
    text: String,
    busy: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(CircleShape)
            .background(if (enabled) scheme.primary else scheme.primary.copy(alpha = 0.45f))
            .clickable(enabled = enabled, onClick = onClick)
            .semantics {
                role = Role.Button
                contentDescription = text
            },
        contentAlignment = Alignment.Center,
    ) {
        if (busy) {
            CircularProgressIndicator(
                modifier = Modifier.size(18.dp),
                color = scheme.onPrimary,
                strokeWidth = 2.dp,
            )
        } else {
            Text(text = text, style = ButtonText, color = scheme.onPrimary)
        }
    }
}
