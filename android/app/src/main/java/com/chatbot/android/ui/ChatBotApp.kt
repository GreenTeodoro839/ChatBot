package com.chatbot.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.chatbot.android.AppContainer
import com.chatbot.android.AuthGateState
import com.chatbot.android.ui.theme.ChatBotTheme

@Composable
fun ChatBotApp(container: AppContainer) {
    val config by container.config.collectAsStateWithLifecycle()
    val gate by container.gate.collectAsStateWithLifecycle()

    ChatBotTheme(themeMode = config.themeMode) {
        when (val current = gate) {
            AuthGateState.Checking -> CheckingScreen()

            is AuthGateState.SetupLogin -> SetupLoginScreen(
                initialUrl = current.initialUrl,
                needsPassword = current.needsPassword,
                notice = current.notice,
                themeMode = config.themeMode,
                onThemeModeChange = container::setThemeMode,
                onProbe = container::probeServer,
                onLogin = container::loginWithPassword,
            )

            AuthGateState.Ready -> ChatScreen(
                controller = container.controller,
                api = container.api,
                baseUrl = config.baseUrl,
                themeMode = config.themeMode,
                onThemeModeChange = container::setThemeMode,
                onLogout = container::logout,
                onSwitchServer = container::switchServer,
            )
        }
    }
}

@Composable
private fun CheckingScreen() {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center,
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size(28.dp),
            color = MaterialTheme.colorScheme.primary,
            strokeWidth = 2.5.dp,
        )
    }
}
