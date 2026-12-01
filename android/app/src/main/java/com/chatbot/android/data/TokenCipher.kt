package com.chatbot.android.data

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 令牌的对称加密。实现必须满足：
 * - [encrypt] / [decrypt] 的往返是恒等的；
 * - [decrypt] 遇到密钥丢失、数据损坏或格式不符时返回 null，不抛异常；
 * - 明文令牌不进入日志、异常信息或存储。
 *
 * 抽成接口是为了让 [ServerConfigStore] 在纯 JVM 单测里用假实现替换 Android Keystore。
 */
interface SecretCipher {
    fun encrypt(plain: String): String

    fun decrypt(cipherText: String): String?
}

/**
 * Android Keystore 里的 AES-256/GCM 密钥。密钥不可导出，只在本进程内用于加解密。
 *
 * 存储格式是 `Base64(iv || ciphertext)`：GCM 的 IV 每次由 [Cipher] 随机生成，
 * 12 字节，解密时从密文开头取回。minSdk 26 已提供 [java.util.Base64] 与
 * [GCMParameterSpec]，因此不需要额外的 security-crypto 依赖。
 */
class AndroidKeystoreCipher(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
) : SecretCipher {
    override fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val cipherText = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        val payload = ByteArray(iv.size + cipherText.size)
        iv.copyInto(payload)
        cipherText.copyInto(payload, destinationOffset = iv.size)
        return Base64.getEncoder().encodeToString(payload)
    }

    override fun decrypt(cipherText: String): String? = runCatching {
        val payload = Base64.getDecoder().decode(cipherText)
        if (payload.size <= IV_SIZE) {
            return null
        }
        val iv = payload.copyOfRange(0, IV_SIZE)
        val body = payload.copyOfRange(IV_SIZE, payload.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(TAG_BITS, iv))
        String(cipher.doFinal(body), Charsets.UTF_8)
    }.getOrNull()

    @Synchronized
    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
        (keyStore.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_SIZE_BITS)
                .build(),
        )
        return generator.generateKey()
    }

    companion object {
        const val DEFAULT_KEY_ALIAS = "chatbot.server_config.token"

        private const val ANDROID_KEY_STORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val KEY_SIZE_BITS = 256
        private const val IV_SIZE = 12
        private const val TAG_BITS = 128
    }
}
