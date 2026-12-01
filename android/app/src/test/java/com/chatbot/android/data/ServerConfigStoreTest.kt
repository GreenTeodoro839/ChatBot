package com.chatbot.android.data

import androidx.datastore.preferences.core.stringPreferencesKey
import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReasoningLevel
import com.chatbot.android.ui.theme.ThemeMode
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerConfigStoreTest {
    private fun store(
        dataStore: FakePreferencesDataStore = FakePreferencesDataStore(),
        cipher: SecretCipher = FakeSecretCipher(),
    ) = ServerConfigStore(dataStore, cipher)

    // -----------------------------------------------------------------------
    // 地址整理
    // -----------------------------------------------------------------------

    @Test
    fun `normalizes missing scheme and trailing slashes`() {
        assertEquals("https://chat.example.com", normalizeServerUrl(" chat.example.com "))
        assertEquals("https://chat.example.com", normalizeServerUrl("https://chat.example.com/"))
        assertEquals("https://chat.example.com", normalizeServerUrl("https://chat.example.com///"))
        assertEquals("http://192.168.1.5:8790", normalizeServerUrl("http://192.168.1.5:8790/"))
        assertEquals("https://example.com/chatbot", normalizeServerUrl("https://example.com/chatbot/"))
    }

    @Test
    fun `normalizes a missing scheme with a port`() {
        assertEquals("https://chat.example.com:8790", normalizeServerUrl("chat.example.com:8790"))
    }

    @Test
    fun `rejects blank and unusable urls`() {
        assertNull(normalizeServerUrl(""))
        assertNull(normalizeServerUrl("   "))
        assertNull(normalizeServerUrl("https://"))
        assertNull(normalizeServerUrl("ftp://example.com"))
        assertNull(normalizeServerUrl("https://example.com/?debug=1"))
        assertNull(normalizeServerUrl("https://user:pass@example.com"))
    }

    @Test
    fun `plain http detection only accepts http`() {
        assertTrue(isPlainHttp("http://192.168.1.5:8790"))
        assertTrue(isPlainHttp("HTTP://example.com"))
        assertFalse(isPlainHttp("https://example.com"))
        assertFalse(isPlainHttp("example.com"))
        assertFalse(isPlainHttp(""))
    }

    // -----------------------------------------------------------------------
    // 令牌
    // -----------------------------------------------------------------------

    @Test
    fun `token roundtrips through the cipher and is stored encrypted`() = runTest {
        val dataStore = FakePreferencesDataStore()
        val store = store(dataStore)

        store.setToken("secret-token", expiresAt = 1798531200000)

        val config = store.config.value
        assertEquals("secret-token", config.token)
        assertEquals(1798531200000L, config.tokenExpiresAt)
        assertEquals(
            "enc:secret-token",
            dataStore.snapshot()[stringPreferencesKey("token")],
        )
    }

    @Test
    fun `token never appears in toString`() = runTest {
        val store = store()
        store.setToken("super-secret-token")
        val text = store.config.value.toString()
        assertFalse(text.contains("super-secret-token"))
        assertTrue(text.contains("<redacted>"))
        assertFalse(ServerConfig(token = "abc").toString().contains("abc"))
    }

    @Test
    fun `undecryptable stored token reads as null`() = runTest {
        val dataStore = FakePreferencesDataStore()
        val writer = ServerConfigStore(dataStore, FakeSecretCipher(prefix = "a:"))
        writer.setToken("tok")

        val reader = ServerConfigStore(dataStore, FakeSecretCipher(prefix = "b:"))
        reader.load()

        assertNull(reader.config.value.token)
    }

    @Test
    fun `clearing the token keeps the server url and preferences`() = runTest {
        val store = store()
        store.setServerUrl("https://chat.example.com/")
        store.setThemeMode(ThemeMode.Dark)
        store.setToken("tok", expiresAt = 123)

        store.clearToken()

        val config = store.config.value
        assertNull(config.token)
        assertNull(config.tokenExpiresAt)
        assertEquals("https://chat.example.com", config.baseUrl)
        assertEquals(ThemeMode.Dark, config.themeMode)
    }

    @Test
    fun `clearAll removes everything`() = runTest {
        val store = store()
        store.setServerUrl("https://chat.example.com")
        store.setToken("tok")

        store.clearAll()

        assertEquals(ServerConfig(), store.config.value)
    }

    // -----------------------------------------------------------------------
    // 持久化与偏好
    // -----------------------------------------------------------------------

    @Test
    fun `setServerUrl stores the normalized address`() = runTest {
        val store = store()
        store.setServerUrl("  chat.example.com/  ")
        assertEquals("https://chat.example.com", store.config.value.baseUrl)

        store.setServerUrl("   ")
        assertNull(store.config.value.baseUrl)
    }

    @Test
    fun `a new store instance loads the persisted configuration`() = runTest {
        val dataStore = FakePreferencesDataStore()
        val cipher = FakeSecretCipher()
        val writer = store(dataStore, cipher)
        writer.setServerUrl("http://127.0.0.1:8790")
        writer.setToken("tok", expiresAt = 42)
        writer.setSelectedModel(ModelRef("DeepSeek", "Flash"))
        writer.setReasoningLevel(ReasoningLevel.HIGH)
        writer.setWebSearchEnabled(true)
        writer.setThemeMode(ThemeMode.Light)

        val reader = store(dataStore, cipher)
        reader.load()

        assertEquals(
            ServerConfig(
                baseUrl = "http://127.0.0.1:8790",
                token = "tok",
                tokenExpiresAt = 42,
                themeMode = ThemeMode.Light,
                selectedModel = ModelRef("DeepSeek", "Flash"),
                reasoningLevel = ReasoningLevel.HIGH,
                webSearchEnabled = true,
            ),
            reader.config.value,
        )
    }

    @Test
    fun `defaults match the documented values`() = runTest {
        val store = store()
        store.load()
        val config = store.config.value
        assertNull(config.baseUrl)
        assertNull(config.token)
        assertNull(config.selectedModel)
        assertNull(config.reasoningLevel)
        assertEquals(ThemeMode.System, config.themeMode)
        assertFalse(config.webSearchEnabled)
        assertFalse(config.isConfigured)
        assertFalse(config.hasToken)
    }

    @Test
    fun `preferences can be cleared individually`() = runTest {
        val store = store()
        store.setSelectedModel(ModelRef("DeepSeek", "Flash"))
        store.setReasoningLevel(ReasoningLevel.MEDIUM)
        store.setWebSearchEnabled(true)

        store.setSelectedModel(null)
        store.setReasoningLevel(null)
        store.setWebSearchEnabled(false)

        assertNull(store.config.value.selectedModel)
        assertNull(store.config.value.reasoningLevel)
        assertFalse(store.config.value.webSearchEnabled)
    }

    @Test
    fun `config is exposed as a flow of the current snapshot`() = runTest {
        val store = store()
        val emitted = store.config.first()
        assertEquals(store.current, emitted)
    }
}
