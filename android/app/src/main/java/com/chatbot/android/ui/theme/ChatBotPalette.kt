package com.chatbot.android.ui.theme

/**
 * Exact semantic colors from src/app/theme.css.
 *
 * Keep these values in sync with the Web UI. The JVM unit test in
 * app/src/test asserts the literals below against the theme.css palette.
 */
object ChatBotPalette {
    // Brand
    const val BrandPrimary: Long = 0xFF3964FE // static-blue-500
    const val BrandPrimaryDark: Long = 0xFF5686FE // static-blue-450
    const val BrandTextDark: Long = 0xFF679EFE // static-blue-400

    // Backgrounds and surfaces
    const val BackgroundLight: Long = 0xFFFFFFFF // neutral-bluish-00
    const val BackgroundDark: Long = 0xFF151517 // neutral-bluish-950
    const val SurfaceLight: Long = 0xFFFFFFFF
    const val SurfaceDark: Long = 0xFF212123 // neutral-850 (dark input card)
    const val LayerLight: Long = 0xFFF9FAFB // neutral-bluish-50
    const val LayerDark: Long = 0xFF2C2C2E // neutral-bluish-850
    const val SidebarLight: Long = 0xFFF9FAFB // neutral-bluish-50
    const val SidebarDark: Long = 0xFF1B1B1C // neutral-bluish-900
    const val BubbleLight: Long = 0xFFEDF3FE // static-blue-50
    const val BubbleDark: Long = 0xFF2C2C2E // neutral-bluish-850
    const val CodeBlockLight: Long = 0xFFF9FAFB // neutral-bluish-50
    const val CodeBlockDark: Long = 0xFF1B1B1C // neutral-bluish-900
    const val InlineCodeLight: Long = 0xFFEBEEF2 // neutral-bluish-100
    const val InlineCodeDark: Long = 0xFF2C2C2E // neutral-bluish-850
    const val InputLight: Long = 0xFFFFFFFF
    const val InputDark: Long = 0xFF2C2C2E // specific-input-major (dark)

    // Text levels
    const val TextPrimaryLight: Long = 0xFF0F1115 // neutral-bluish-1000
    const val TextSecondaryLight: Long = 0xFF61666B // neutral-bluish-700
    const val TextTertiaryLight: Long = 0xFF81858C // neutral-bluish-600
    const val TextCaptionLight: Long = 0xFFADB2B8 // neutral-bluish-400
    const val TextPrimaryDark: Long = 0xFFF9FAFB // neutral-bluish-50
    const val TextSecondaryDark: Long = 0xFFCFD3D6 // neutral-bluish-300
    const val TextTertiaryDark: Long = 0xFFADB2B8 // neutral-bluish-400
    const val TextCaptionDark: Long = 0xFF81858C // neutral-bluish-600

    // Process timeline, markdown tags and citation badges (theme.css aliases)
    const val LabelDimmedLight: Long = 0xFFE1E5EE // --dsw-alias-label-dimmed (neutral-bluish-200)
    const val LabelDimmedDark: Long = 0xFF2B2B2E // --dsw-alias-label-dimmed (neutral-bluish-750)
    const val MarkdownTagLight: Long = 0xFFF1F3F5 // --dsw-alias-markdown-tag (neutral-bluish-75)
    const val MarkdownTagDark: Long = 0xFF2C2C2E // --dsw-alias-markdown-tag (neutral-bluish-850)
    const val MarkdownPlaceholderLight: Long = 0xFFF5F6F7 // --dsw-alias-markdown-placeholder (neutral-bluish-60)
    const val MarkdownPlaceholderDark: Long = 0xFF2C2C2E // --dsw-alias-markdown-placeholder (neutral-bluish-850)
    const val CodeBlockBannerLight: Long = 0xFFF9FAFB // --dsw-alias-markdown-code-block-banner (neutral-bluish-50)
    const val CodeBlockBannerDark: Long = 0xFF2C2C2E // --dsw-alias-markdown-code-block-banner (neutral-bluish-850)
    const val LoginInputLight: Long = 0xFFF9FAFB // --dsw-specific-login-input (neutral-bluish-50)
    const val LoginInputDark: Long = 0xFF1B1B1C // --dsw-specific-login-input (neutral-bluish-900)

    // Borders (theme.css uses rgba)
    const val BorderL1Light: Long = 0x0A000000 // rgba(0, 0, 0, 0.04)
    const val BorderL2Light: Long = 0x1A000000 // rgba(0, 0, 0, 0.10)
    const val BorderL3Light: Long = 0x1F000000 // rgba(0, 0, 0, 0.12)
    const val BorderL1Dark: Long = 0x0FFFFFFF // rgba(255, 255, 255, 0.06)
    const val BorderL2Dark: Long = 0x1FFFFFFF // rgba(255, 255, 255, 0.12)
    const val BorderL3Dark: Long = 0x29FFFFFF // rgba(255, 255, 255, 0.16)
    const val InteractiveHoverLight: Long = 0x0F263148 // --dsw-alias-interactive-bg-hover rgba(38, 49, 72, 0.06)
    const val InteractiveActiveLight: Long = 0x1A263148 // --dsw-alias-interactive-bg-active rgba(38, 49, 72, 0.1)
    const val InteractiveHoverDark: Long = 0x14FFFFFF // rgba(255, 255, 255, 0.08)
    const val InteractiveActiveDark: Long = 0x24FFFFFF // rgba(255, 255, 255, 0.14)

    // Attachments: file cards, upload thumbnails, remove buttons and site icons
    const val SkeletonLight: Long = 0x0A000000 // --dsw-alias-bg-skeleton rgba(0, 0, 0, 0.04)
    const val SkeletonDark: Long = 0x14FFFFFF // --dsw-alias-bg-skeleton rgba(255, 255, 255, 0.08)
    const val ContrastFillLight: Long = 0xFF61666B // --dsw-alias-button-contrast-fill (neutral-bluish-700)
    const val ContrastFillDark: Long = 0xFFF9FAFB // --dsw-alias-button-contrast-fill (neutral-bluish-50)
    const val LabelInvertedLight: Long = 0xFFFFFFFF // --dsw-alias-label-primary-inverted (neutral-bluish-00)
    const val LabelInvertedDark: Long = 0xFF353638 // --dsw-alias-label-primary-inverted (neutral-bluish-800)
    const val LabelForeground: Long = 0xFFFFFFFF // --dsw-alias-label-primary-foreground (neutral-bluish-00)
    const val MarkdownCitationLight: Long = 0xFFEBEEF2 // --dsw-alias-markdown-citation (neutral-bluish-100)
    const val MarkdownCitationDark: Long = 0xFF353638 // --dsw-alias-markdown-citation (neutral-bluish-800)

    // States and extra neutral steps used by the Material 3 scheme
    const val ErrorLight: Long = 0xFFEC1313 // static-red-600
    const val ErrorDark: Long = 0xFFF25A5A // static-red-400
    const val ErrorContainerLight: Long = 0xFFFDE8E8 // red-600 tinted on white
    const val ErrorContainerDark: Long = 0xFF3B2323 // red-400 tinted on neutral-950
    const val Neutral60Light: Long = 0xFFF5F6F7 // neutral-bluish-60
    const val Neutral75Light: Long = 0xFFF1F3F5 // neutral-bluish-75
    const val Neutral100Light: Long = 0xFFEBEEF2 // neutral-bluish-100
    const val Neutral750Dark: Long = 0xFF43454A // neutral-bluish-750
    const val Neutral800Dark: Long = 0xFF353638 // neutral-bluish-800
    const val Blue100: Long = 0xFFE4EDFD // static-blue-100
    const val Blue200: Long = 0xFFD3E2FF // static-blue-200
    const val Blue900: Long = 0xFF283142 // static-blue-900
}
