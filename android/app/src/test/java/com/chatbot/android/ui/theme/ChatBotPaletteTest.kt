package com.chatbot.android.ui.theme

import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatBotPaletteTest {
    @Test
    fun `light palette matches theme css`() {
        assertEquals(0xFF3964FEL, ChatBotPalette.BrandPrimary)
        assertEquals(0xFFFFFFFFL, ChatBotPalette.BackgroundLight)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.LayerLight)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.SidebarLight)
        assertEquals(0xFFEDF3FEL, ChatBotPalette.BubbleLight)
        assertEquals(0xFF0F1115L, ChatBotPalette.TextPrimaryLight)
        assertEquals(0xFF61666BL, ChatBotPalette.TextSecondaryLight)
        assertEquals(0xFF81858CL, ChatBotPalette.TextTertiaryLight)
        assertEquals(0xFFADB2B8L, ChatBotPalette.TextCaptionLight)
        assertEquals(0xFFEC1313L, ChatBotPalette.ErrorLight)
    }

    @Test
    fun `dark palette matches theme css`() {
        assertEquals(0xFF5686FEL, ChatBotPalette.BrandPrimaryDark)
        assertEquals(0xFF151517L, ChatBotPalette.BackgroundDark)
        assertEquals(0xFF212123L, ChatBotPalette.SurfaceDark)
        assertEquals(0xFF1B1B1CL, ChatBotPalette.SidebarDark)
        assertEquals(0xFF2C2C2EL, ChatBotPalette.BubbleDark)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.TextPrimaryDark)
        assertEquals(0xFFCFD3D6L, ChatBotPalette.TextSecondaryDark)
        assertEquals(0xFFADB2B8L, ChatBotPalette.TextTertiaryDark)
        assertEquals(0xFF81858CL, ChatBotPalette.TextCaptionDark)
        assertEquals(0xFFF25A5AL, ChatBotPalette.ErrorDark)
    }

    @Test
    fun `process timeline and citation colors match theme css`() {
        assertEquals(0xFFE1E5EEL, ChatBotPalette.LabelDimmedLight)
        assertEquals(0xFF2B2B2EL, ChatBotPalette.LabelDimmedDark)
        assertEquals(0xFFF1F3F5L, ChatBotPalette.MarkdownTagLight)
        assertEquals(0xFF2C2C2EL, ChatBotPalette.MarkdownTagDark)
        // 引用角标的底色是 markdown-placeholder。
        assertEquals(0xFFF5F6F7L, ChatBotPalette.MarkdownPlaceholderLight)
        assertEquals(0xFF2C2C2EL, ChatBotPalette.MarkdownPlaceholderDark)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.CodeBlockBannerLight)
        assertEquals(0xFF2C2C2EL, ChatBotPalette.CodeBlockBannerDark)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.LoginInputLight)
        assertEquals(0xFF1B1B1CL, ChatBotPalette.LoginInputDark)
        assertEquals(0x0F263148L, ChatBotPalette.InteractiveHoverLight)
        assertEquals(0x1A263148L, ChatBotPalette.InteractiveActiveLight)
        assertEquals(0x14FFFFFFL, ChatBotPalette.InteractiveHoverDark)
        assertEquals(0x24FFFFFFL, ChatBotPalette.InteractiveActiveDark)

        assertEquals(Color(ChatBotPalette.MarkdownPlaceholderLight), LightChatBotColors.citationBadge)
        assertEquals(Color(ChatBotPalette.MarkdownTagDark), DarkChatBotColors.tag)
        assertEquals(Color(ChatBotPalette.TextTertiaryLight), LightChatBotColors.labelTertiary)
        assertEquals(Color(ChatBotPalette.TextCaptionDark), DarkChatBotColors.labelCaption)
    }

    @Test
    fun `attachment colors match theme css`() {
        assertEquals(0x0A000000L, ChatBotPalette.SkeletonLight)
        assertEquals(0x14FFFFFFL, ChatBotPalette.SkeletonDark)
        assertEquals(0xFF61666BL, ChatBotPalette.ContrastFillLight)
        assertEquals(0xFFF9FAFBL, ChatBotPalette.ContrastFillDark)
        assertEquals(0xFFFFFFFFL, ChatBotPalette.LabelInvertedLight)
        assertEquals(0xFF353638L, ChatBotPalette.LabelInvertedDark)
        assertEquals(0xFFFFFFFFL, ChatBotPalette.LabelForeground)
        assertEquals(0xFFEBEEF2L, ChatBotPalette.MarkdownCitationLight)
        assertEquals(0xFF353638L, ChatBotPalette.MarkdownCitationDark)

        assertEquals(Color(ChatBotPalette.SkeletonLight), LightChatBotColors.skeleton)
        assertEquals(Color(ChatBotPalette.SkeletonDark), DarkChatBotColors.skeleton)
        assertEquals(Color(ChatBotPalette.ContrastFillDark), DarkChatBotColors.contrastFill)
        assertEquals(Color(ChatBotPalette.LabelInvertedDark), DarkChatBotColors.labelInverted)
        assertEquals(Color(ChatBotPalette.MarkdownCitationLight), LightChatBotColors.markdownCitation)
        assertEquals(Color(ChatBotPalette.MarkdownCitationDark), DarkChatBotColors.markdownCitation)
    }

    @Test
    fun `text levels stay distinct in both themes`() {
        val lightLevels = setOf(
            ChatBotPalette.TextPrimaryLight,
            ChatBotPalette.TextSecondaryLight,
            ChatBotPalette.TextTertiaryLight,
            ChatBotPalette.TextCaptionLight,
        )
        val darkLevels = setOf(
            ChatBotPalette.TextPrimaryDark,
            ChatBotPalette.TextSecondaryDark,
            ChatBotPalette.TextTertiaryDark,
            ChatBotPalette.TextCaptionDark,
        )

        assertEquals(4, lightLevels.size)
        assertEquals(4, darkLevels.size)
    }
}
