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
    /** 第三档文字：命令用时、失效的页面链接、已停止的图标。 */
    val labelTertiary: Color,
    /** 最弱的文字：输入框占位、页面链接的点状下划线。 */
    val labelCaption: Color,
    /** 步骤之间的细竖线。 */
    val labelDimmed: Color,
    /** 文件、关键词标签的底色。 */
    val tag: Color,
    /** 正文里引用角标的底色。 */
    val citationBadge: Color,
    /** 代码块顶栏。 */
    val codeBlockBanner: Color,
    /** 登录页的输入框。 */
    val loginInput: Color,
    /** 可点击的行按下时的背景。 */
    val pressHighlight: Color,
    /** 图片和缩略图加载前的底色。 */
    val skeleton: Color,
    /** 缩略图右上角删除按钮的底色。 */
    val contrastFill: Color,
    /** 删除按钮里的图标色。 */
    val labelInverted: Color,
    /** 红底按钮上的图标色。 */
    val labelForeground: Color,
    /** 站点图标的底色。 */
    val markdownCitation: Color,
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
    labelTertiary = Color(ChatBotPalette.TextTertiaryLight),
    labelCaption = Color(ChatBotPalette.TextCaptionLight),
    labelDimmed = Color(ChatBotPalette.LabelDimmedLight),
    tag = Color(ChatBotPalette.MarkdownTagLight),
    citationBadge = Color(ChatBotPalette.MarkdownPlaceholderLight),
    codeBlockBanner = Color(ChatBotPalette.CodeBlockBannerLight),
    loginInput = Color(ChatBotPalette.LoginInputLight),
    pressHighlight = Color(ChatBotPalette.InteractiveHoverLight),
    skeleton = Color(ChatBotPalette.SkeletonLight),
    contrastFill = Color(ChatBotPalette.ContrastFillLight),
    labelInverted = Color(ChatBotPalette.LabelInvertedLight),
    labelForeground = Color(ChatBotPalette.LabelForeground),
    markdownCitation = Color(ChatBotPalette.MarkdownCitationLight),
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
    labelTertiary = Color(ChatBotPalette.TextTertiaryDark),
    labelCaption = Color(ChatBotPalette.TextCaptionDark),
    labelDimmed = Color(ChatBotPalette.LabelDimmedDark),
    tag = Color(ChatBotPalette.MarkdownTagDark),
    citationBadge = Color(ChatBotPalette.MarkdownPlaceholderDark),
    codeBlockBanner = Color(ChatBotPalette.CodeBlockBannerDark),
    loginInput = Color(ChatBotPalette.LoginInputDark),
    pressHighlight = Color(ChatBotPalette.InteractiveHoverDark),
    skeleton = Color(ChatBotPalette.SkeletonDark),
    contrastFill = Color(ChatBotPalette.ContrastFillDark),
    labelInverted = Color(ChatBotPalette.LabelInvertedDark),
    labelForeground = Color(ChatBotPalette.LabelForeground),
    markdownCitation = Color(ChatBotPalette.MarkdownCitationDark),
)

val LocalChatBotColors = staticCompositionLocalOf { LightChatBotColors }
