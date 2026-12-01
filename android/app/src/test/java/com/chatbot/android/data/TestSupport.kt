package com.chatbot.android.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.emptyPreferences
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow

/** 纯内存 DataStore，用来在不碰 Android 与文件系统的情况下测试 [ServerConfigStore]。 */
class FakePreferencesDataStore : DataStore<Preferences> {
    private val state = MutableStateFlow<Preferences>(emptyPreferences())

    override val data: Flow<Preferences> = state

    override suspend fun updateData(
        transform: suspend (t: Preferences) -> Preferences,
    ): Preferences {
        val updated = transform(state.value)
        state.value = updated
        return updated
    }

    fun snapshot(): Preferences = state.value
}

/** 假加密器：明文前加固定前缀，解密时去掉；前缀不符时返回 null。 */
class FakeSecretCipher(
    private val prefix: String = "enc:",
) : SecretCipher {
    override fun encrypt(plain: String): String = prefix + plain

    override fun decrypt(cipherText: String): String? =
        cipherText.removePrefix(prefix).takeIf { cipherText.startsWith(prefix) }
}

fun interface TestHandler {
    fun handle(exchange: TestExchange)
}

/**
 * 进程内最小 HTTP/1.1 服务，只用 `java.net`（零三方依赖），绑定 127.0.0.1 的临时端口。
 *
 * Android 单测编译用的是 android.jar，看不到 JDK 的 `com.sun.net.httpserver`，所以这里
 * 自己解析请求行与请求头。支持固定长度响应、连接关闭定界的 SSE，以及测试取消与断线。
 * 路径匹配和 HttpServer 的 context 一样：先精确匹配，再取最长前缀。
 */
class TestHttpServer : AutoCloseable {
    private val routes = ConcurrentHashMap<String, TestHandler>()
    private val running = AtomicBoolean(true)
    private val workers: ExecutorService = Executors.newCachedThreadPool()
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))

    @Suppress("unused")
    private val acceptor = thread(isDaemon = true, name = "test-http-acceptor") {
        while (running.get()) {
            val socket = try {
                server.accept()
            } catch (e: IOException) {
                break
            }
            workers.execute {
                try {
                    serve(socket)
                } catch (e: IOException) {
                    // 客户端取消或断线，测试自己判断。
                } finally {
                    runCatching { socket.close() }
                }
            }
        }
    }

    val baseUrl: String get() = "http://127.0.0.1:${server.localPort}"

    fun handle(path: String, handler: TestHandler) {
        routes[path] = handler
    }

    override fun close() {
        running.set(false)
        runCatching { server.close() }
        workers.shutdownNow()
    }

    private fun serve(socket: Socket) {
        val input = BufferedInputStream(socket.getInputStream())
        val output = BufferedOutputStream(socket.getOutputStream())
        val requestLine = input.readHttpLine() ?: return
        val parts = requestLine.split(" ")
        if (parts.size < 2) {
            return
        }
        val headers = LinkedHashMap<String, String>()
        while (true) {
            val line = input.readHttpLine() ?: break
            if (line.isEmpty()) {
                break
            }
            val separator = line.indexOf(':')
            if (separator > 0) {
                headers[line.substring(0, separator).trim().lowercase()] =
                    line.substring(separator + 1).trim()
            }
        }
        val path = parts[1]
        val handler = routes[path]
            ?: routes.keys.filter { path.startsWith(it) }.maxByOrNull { it.length }?.let(routes::get)
        val exchange = TestExchange(parts[0], path, headers, input, output, socket)
        if (handler == null) {
            exchange.respondEmpty(404)
        } else {
            handler.handle(exchange)
        }
        output.flush()
    }
}

/** 一次请求。响应头固定带 `Connection: close`，测试服务每次处理完就关连接。 */
class TestExchange(
    val method: String,
    val path: String,
    private val headers: Map<String, String>,
    private val input: InputStream,
    private val output: OutputStream,
    private val socket: Socket,
) {
    fun header(name: String): String? = headers[name.lowercase()]

    fun readText(): String {
        val length = header("Content-Length")?.toIntOrNull() ?: 0
        if (length <= 0) {
            return ""
        }
        val bytes = ByteArray(length)
        var read = 0
        while (read < length) {
            val count = input.read(bytes, read, length - read)
            if (count < 0) {
                break
            }
            read += count
        }
        return String(bytes, 0, read, Charsets.UTF_8)
    }

    fun respondJson(status: Int, body: String) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        writeHead(
            status,
            mapOf(
                "Content-Type" to "application/json",
                "Content-Length" to bytes.size.toString(),
            ),
        )
        output.write(bytes)
        output.flush()
    }

    fun respondEmpty(status: Int) {
        writeHead(status, mapOf("Content-Length" to "0"))
        output.flush()
    }

    /** 302 到另一个地址，由客户端决定跟不跟、带不带请求头。 */
    fun respondRedirect(location: String) {
        writeHead(302, mapOf("Location" to location, "Content-Length" to "0"))
        output.flush()
    }

    /** 依次写出 SSE 帧后由调用方关闭连接，客户端看到的是正常 EOF。 */
    fun respondSse(frames: List<String>) {
        beginSse()
        for (frame in frames) {
            writeSse(frame)
        }
    }

    fun beginSse() {
        writeHead(
            200,
            mapOf(
                "Content-Type" to "text/event-stream",
                "Cache-Control" to "no-cache, no-transform",
            ),
        )
        output.flush()
    }

    fun writeSse(text: String) {
        output.write(text.toByteArray(Charsets.UTF_8))
        output.flush()
    }

    fun closeAbruptly() {
        socket.setSoLinger(true, 0)
        socket.close()
    }

    private fun writeHead(status: Int, headers: Map<String, String>) {
        val reason = when (status) {
            200 -> "OK"
            204 -> "No Content"
            302 -> "Found"
            401 -> "Unauthorized"
            404 -> "Not Found"
            409 -> "Conflict"
            429 -> "Too Many Requests"
            else -> "Unknown"
        }
        val text = buildString {
            append("HTTP/1.1 $status $reason\r\n")
            for ((name, value) in headers) {
                append(name).append(": ").append(value).append("\r\n")
            }
            append("Connection: close\r\n")
            append("\r\n")
        }
        output.write(text.toByteArray(Charsets.ISO_8859_1))
    }
}

private fun InputStream.readHttpLine(): String? {
    val bytes = ByteArrayOutputStream()
    while (true) {
        val value = read()
        if (value == -1) {
            return if (bytes.size() == 0) null else String(bytes.toByteArray(), Charsets.ISO_8859_1)
        }
        if (value == '\n'.code) {
            return String(bytes.toByteArray(), Charsets.ISO_8859_1)
        }
        if (value != '\r'.code) {
            bytes.write(value)
        }
    }
}
