package com.chatbot.android.ui.theme

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat

enum class ThemeMode {
    System,
    Light,
    Dark,
}

private val LightColorScheme = lightColorScheme(
    primary = Color(ChatBotPalette.BrandPrimary),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(ChatBotPalette.BubbleLight),
    onPrimaryContainer = Color(ChatBotPalette.BrandPrimary),
    inversePrimary = Color(ChatBotPalette.BrandPrimaryDark),
    secondary = Color(ChatBotPalette.TextSecondaryLight),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(ChatBotPalette.Neutral75Light),
    onSecondaryContainer = Color(ChatBotPalette.TextPrimaryLight),
    tertiary = Color(ChatBotPalette.BrandPrimary),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(ChatBotPalette.BubbleLight),
    onTertiaryContainer = Color(ChatBotPalette.BrandPrimary),
    background = Color(ChatBotPalette.BackgroundLight),
    onBackground = Color(ChatBotPalette.TextPrimaryLight),
    surface = Color(ChatBotPalette.SurfaceLight),
    onSurface = Color(ChatBotPalette.TextPrimaryLight),
    surfaceVariant = Color(ChatBotPalette.LayerLight),
    onSurfaceVariant = Color(ChatBotPalette.TextSecondaryLight),
    surfaceTint = Color(ChatBotPalette.BrandPrimary),
    inverseSurface = Color(ChatBotPalette.Neutral800Dark),
    inverseOnSurface = Color(ChatBotPalette.LayerLight),
    error = Color(ChatBotPalette.ErrorLight),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(ChatBotPalette.ErrorContainerLight),
    onErrorContainer = Color(ChatBotPalette.ErrorLight),
    outline = Color(ChatBotPalette.BorderL2Light),
    outlineVariant = Color(ChatBotPalette.BorderL1Light),
    scrim = Color(0xFF000000),
    surfaceBright = Color(ChatBotPalette.BackgroundLight),
    surfaceDim = Color(ChatBotPalette.LayerLight),
    surfaceContainerLowest = Color(ChatBotPalette.BackgroundLight),
    surfaceContainerLow = Color(ChatBotPalette.LayerLight),
    surfaceContainer = Color(ChatBotPalette.Neutral60Light),
    surfaceContainerHigh = Color(ChatBotPalette.Neutral75Light),
    surfaceContainerHighest = Color(ChatBotPalette.Neutral100Light),
)

private val DarkColorScheme = darkColorScheme(
    primary = Color(ChatBotPalette.BrandPrimaryDark),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(ChatBotPalette.Blue900),
    onPrimaryContainer = Color(ChatBotPalette.Blue200),
    inversePrimary = Color(ChatBotPalette.BrandPrimary),
    secondary = Color(ChatBotPalette.TextSecondaryDark),
    onSecondary = Color(ChatBotPalette.BackgroundDark),
    secondaryContainer = Color(ChatBotPalette.LayerDark),
    onSecondaryContainer = Color(ChatBotPalette.TextPrimaryDark),
    tertiary = Color(ChatBotPalette.BrandTextDark),
    onTertiary = Color(ChatBotPalette.BackgroundDark),
    tertiaryContainer = Color(ChatBotPalette.Blue900),
    onTertiaryContainer = Color(ChatBotPalette.Blue200),
    background = Color(ChatBotPalette.BackgroundDark),
    onBackground = Color(ChatBotPalette.TextPrimaryDark),
    surface = Color(ChatBotPalette.SurfaceDark),
    onSurface = Color(ChatBotPalette.TextPrimaryDark),
    surfaceVariant = Color(ChatBotPalette.LayerDark),
    onSurfaceVariant = Color(ChatBotPalette.TextSecondaryDark),
    surfaceTint = Color(ChatBotPalette.BrandPrimaryDark),
    inverseSurface = Color(ChatBotPalette.TextPrimaryDark),
    inverseOnSurface = Color(ChatBotPalette.TextPrimaryLight),
    error = Color(ChatBotPalette.ErrorDark),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(ChatBotPalette.ErrorContainerDark),
    onErrorContainer = Color(ChatBotPalette.ErrorDark),
    outline = Color(ChatBotPalette.BorderL2Dark),
    outlineVariant = Color(ChatBotPalette.BorderL1Dark),
    scrim = Color(0xFF000000),
    surfaceBright = Color(ChatBotPalette.Neutral800Dark),
    surfaceDim = Color(ChatBotPalette.BackgroundDark),
    surfaceContainerLowest = Color(ChatBotPalette.BackgroundDark),
    surfaceContainerLow = Color(ChatBotPalette.SidebarDark),
    surfaceContainer = Color(ChatBotPalette.SurfaceDark),
    surfaceContainerHigh = Color(ChatBotPalette.LayerDark),
    surfaceContainerHighest = Color(ChatBotPalette.Neutral800Dark),
)

@Composable
fun ChatBotTheme(
    themeMode: ThemeMode = ThemeMode.System,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        ThemeMode.System -> isSystemInDarkTheme()
        ThemeMode.Light -> false
        ThemeMode.Dark -> true
    }
    val colorScheme = if (darkTheme) DarkColorScheme else LightColorScheme
    val chatBotColors = if (darkTheme) DarkChatBotColors else LightChatBotColors
    val view = LocalView.current

    if (!view.isInEditMode) {
        SideEffect {
            val window = view.context.findActivity()?.window ?: return@SideEffect
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !darkTheme
                isAppearanceLightNavigationBars = !darkTheme
            }
        }
    }

    CompositionLocalProvider(LocalChatBotColors provides chatBotColors) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = ChatBotTypography,
            content = content,
        )
    }
}

/** 往外找到拥有这个 Context 的 Activity。 */
internal fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
