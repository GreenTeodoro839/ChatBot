package com.chatbot.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.chatbot.android.ui.theme.ChatBotTheme
import com.chatbot.android.ui.theme.ThemeMode

@Composable
fun ChatBotApp() {
    var themeMode by rememberSaveable { mutableStateOf(ThemeMode.System) }
    ChatBotTheme(themeMode = themeMode) {
        PlaceholderScreen(
            themeMode = themeMode,
            onThemeModeChange = { themeMode = it },
        )
    }
}
