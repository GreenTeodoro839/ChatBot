package com.chatbot.android.ui.theme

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
