package com.chatbot.android.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * Web-specific semantic tokens that have no direct Material 3 slot
 * (bubbles, code blocks, sidebar, input card, border levels).
 */
@Immutable
data class ChatBotColors(
    val bubble: Color,
    val codeBlock: Color,
    val inlineCode: Color,
    val sidebar: Color,
    val input: Color,
    val borderL1: Color,
    val borderL2: Color,
    val borderL3: Color,
)

val LightChatBotColors = ChatBotColors(
    bubble = Color(ChatBotPalette.BubbleLight),
    codeBlock = Color(ChatBotPalette.CodeBlockLight),
    inlineCode = Color(ChatBotPalette.InlineCodeLight),
    sidebar = Color(ChatBotPalette.SidebarLight),
    input = Color(ChatBotPalette.InputLight),
    borderL1 = Color(ChatBotPalette.BorderL1Light),
    borderL2 = Color(ChatBotPalette.BorderL2Light),
    borderL3 = Color(ChatBotPalette.BorderL3Light),
)

val DarkChatBotColors = ChatBotColors(
    bubble = Color(ChatBotPalette.BubbleDark),
    codeBlock = Color(ChatBotPalette.CodeBlockDark),
    inlineCode = Color(ChatBotPalette.InlineCodeDark),
    sidebar = Color(ChatBotPalette.SidebarDark),
    input = Color(ChatBotPalette.InputDark),
    borderL1 = Color(ChatBotPalette.BorderL1Dark),
    borderL2 = Color(ChatBotPalette.BorderL2Dark),
    borderL3 = Color(ChatBotPalette.BorderL3Dark),
)

val LocalChatBotColors = staticCompositionLocalOf { LightChatBotColors }
