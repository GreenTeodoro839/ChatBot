package com.chatbot.android.data

import com.chatbot.android.ui.markdown.MarkdownBlock
import com.chatbot.android.ui.markdown.MarkdownBlockSplitter
import com.chatbot.android.ui.markdown.StreamingMarkdownSplitter
import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 附件相关的纯逻辑：文件名与大小的显示、工作区地址的解析、图片压缩的取值，
 * 以及正文里独立成行的 Markdown 图片。向量的出处都写在各自的测试里。
 */
class AttachmentHelperTest {

    // -----------------------------------------------------------------------
    // 文件名与大小
    // -----------------------------------------------------------------------

    @Test
    fun `file extension is lowercase without the dot`() {
        assertEquals("png", fileExtension("chart.png"))
        assertEquals("jpeg", fileExtension("Photo.JPEG"))
        assertEquals("", fileExtension("noext"))
        assertEquals("", fileExtension(".bashrc"))
        assertEquals("", displayExtension("noext"))
        assertEquals("PDF", displayExtension("report.pdf"))
        assertEquals("GZ", displayExtension("archive.tar.gz"))
    }

    @Test
    fun `image names follow the web view list`() {
        listOf(
            "a.png", "b.JPG", "c.jpeg", "d.jpe", "e.jfif", "f.pjp", "g.pjpeg", "h.gif", "i.webp",
            "j.apng", "k.avif", "l.avifs", "m.bmp", "n.dib", "o.ico", "p.cur", "q.tif", "r.tiff",
            "s.heic", "t.heif", "u.svg",
        ).forEach { assertTrue("$it 应当按图片展示", isImageFileName(it)) }

        listOf(
            "a.pdf", "b.csv", "c.zip", "d.txt", "e.docx", "f.py", "noext", ".bashrc",
            "g.svgz", "h.png.txt", "dir.png/file",
        ).forEach { assertFalse("$it 不是图片", isImageFileName(it)) }
    }

    @Test
    fun `file sizes match the web formatSize`() {
        assertEquals("0 B", formatFileSize(0))
        assertEquals("512 B", formatFileSize(512))
        assertEquals("1023 B", formatFileSize(1023))
        assertEquals("1.0 KB", formatFileSize(1024))
        assertEquals("1.5 KB", formatFileSize(1536))
        assertEquals("10 KB", formatFileSize(10 * 1024))
        assertEquals("1.0 MB", formatFileSize(1024L * 1024))
        assertEquals("1.2 MB", formatFileSize(1_234_567))
        assertEquals("10 MB", formatFileSize(10L * 1024 * 1024))
        assertEquals("1.0 GB", formatFileSize(1024L * 1024 * 1024))
        assertEquals("1.5 GB", formatFileSize(1_610_612_736L))
        // 到顶之后不再进位，与 Web 一致。
        assertEquals("1024 GB", formatFileSize(1024L * 1024 * 1024 * 1024))
    }

    // -----------------------------------------------------------------------
    // 工作区地址
    // -----------------------------------------------------------------------

    @Test
    fun `workspace paths are resolved the same way as the web`() {
        // /workspace/ 前缀换成相对路径
        assertEquals("output/chart.png", workspaceImagePath("/workspace/output/chart.png"))
        assertEquals("chart.png", workspaceImagePath("/workspace/chart.png"))
        assertEquals("uploads/image/图.png", workspaceImagePath("/workspace/uploads/image/图.png"))

        // 相对工作区根目录的路径照用
        assertEquals("output/chart.png", workspaceImagePath("output/chart.png"))
        assertEquals("output/chart.png", workspaceImagePath("./output/chart.png"))
        assertEquals("chart.png", workspaceImagePath("chart.png"))

        // 去掉尖括号、查询串、片段，并解码
        assertEquals("output/a b.png", workspaceImagePath("</workspace/output/a b.png>"))
        assertEquals("output/a b.png", workspaceImagePath("/workspace/output/a%20b.png"))
        assertEquals("output/a.png", workspaceImagePath("/workspace/output/a.png?raw=1"))
        assertEquals("output/a.png", workspaceImagePath("/workspace/output/a.png#part"))
        // decodeURIComponent 不把加号当空格
        assertEquals("output/a+b.png", workspaceImagePath("/workspace/output/a+b.png"))

        // 收拢 . 和 ..，越出根目录的不认
        assertEquals("a.png", workspaceImagePath("/workspace/output/../a.png"))
        assertEquals("a/b.png", workspaceImagePath("/workspace/a/./b.png"))
        assertNull(workspaceImagePath("/workspace/../etc/passwd"))
        assertNull(workspaceImagePath("../a.png"))
    }

    @Test
    fun `urls, data and other absolute paths are not workspace files`() {
        listOf(
            "https://example.com/a.png",
            "http://example.com/a.png",
            "https%3A%2F%2Fexample.com%2Fa.png",
            "data:image/png;base64,AAAA",
            "mailto:a@example.com",
            "/tmp/a.png",
            "/home/agent/a.png",
            "/workspacex/a.png",
            "//example.com/a.png",
            "C:\\a.png",
            "\\\\server\\share\\a.png",
        ).forEach { assertNull("「$it」不应解析成工作区文件", workspaceImagePath(it)) }
    }

    @Test
    fun `empty, root, control characters and bad escapes are rejected`() {
        listOf("", "   ", "/workspace", "/workspace/", "/workspace/.", "?x", "#x", "%ZZ", "a\u0000b", "a\u007Fb")
            .forEach { value -> assertNull("「$value」不应解析成工作区文件", workspaceImagePath(value)) }
    }

    @Test
    fun `workspace image url goes through the download endpoint`() {
        // 路径整体编码（Web 的 encodeURIComponent 会把 / 也编成 %2F）
        val url = resolveWorkspaceImageUrl("/workspace/output/chart.png", "s1", ::workspaceFileHref)
        assertEquals("/api/workspaces/s1/file?path=output%2Fchart.png", url)

        val spaced = resolveWorkspaceImageUrl("out chart.png", "s 1", ::workspaceFileHref)
        assertEquals("/api/workspaces/s%201/file?path=out%20chart.png", spaced)

        assertNull(resolveWorkspaceImageUrl("https://example.com/a.png", "s1", ::workspaceFileHref))
        // 下载接口给不出地址（没配置服务器）时也没有可加载的地址。
        assertNull(resolveWorkspaceImageUrl("a.png", "s1", { _, _ -> null }))
    }

    @Test
    fun `markdown image src is turned into a loadable url`() {
        val builder = { sessionId: String, path: String -> "https://chat.example.com${workspaceFileHref(sessionId, path)}" }

        // 工作区里的文件走下载接口
        assertEquals(
            "https://chat.example.com/api/workspaces/s1/file?path=chart.png",
            resolveMarkdownImageSrc("chart.png", "s1", "https://chat.example.com", builder),
        )
        assertEquals(
            "https://chat.example.com/api/workspaces/s1/file?path=out%2Fa.png",
            resolveMarkdownImageSrc("/workspace/out/a.png", "s1", "https://chat.example.com", builder),
        )

        // http / https 地址原样使用
        assertEquals(
            "https://example.com/x.png",
            resolveMarkdownImageSrc("https://example.com/x.png", "s1", null, builder),
        )
        assertEquals(
            "http://example.com/x.png",
            resolveMarkdownImageSrc(" http://example.com/x.png ", "s1", null, builder),
        )
        assertEquals(
            "HTTPS://example.com/x.png",
            resolveMarkdownImageSrc("HTTPS://example.com/x.png", "s1", null, builder),
        )

        // 服务器上的绝对路径拼在地址后面
        assertEquals(
            "https://chat.example.com/api/workspaces/s1/file?path=a.png",
            resolveMarkdownImageSrc("/api/workspaces/s1/file?path=a.png", "s1", "https://chat.example.com/", builder),
        )
        assertEquals(
            "https://example.com/chat/api/workspaces/s1/file?path=a.png",
            resolveMarkdownImageSrc("/api/workspaces/s1/file?path=a.png", "s1", "https://example.com/chat", builder),
        )

        // 其余不显示为图片
        assertNull(resolveMarkdownImageSrc("data:image/png;base64,AAAA", "s1", "https://chat.example.com", builder))
        assertNull(resolveMarkdownImageSrc("javascript:alert(1)", "s1", "https://chat.example.com", builder))
        assertNull(resolveMarkdownImageSrc("/static/logo.png", "s1", null, builder))
        assertNull(resolveMarkdownImageSrc("chart.png", "s1", "https://chat.example.com") { _, _ -> null })
    }

    // -----------------------------------------------------------------------
    // 图片压缩的取值
    // -----------------------------------------------------------------------

    @Test
    fun `sample size keeps the long edge at or above the limit`() {
        assertEquals(1, imageSampleSize(2049, 2048))
        assertEquals(1, imageSampleSize(4032, 2048))
        assertEquals(2, imageSampleSize(4096, 2048))
        assertEquals(2, imageSampleSize(8000, 2048))
        assertEquals(8, imageSampleSize(16384, 2048))
        assertEquals(8, imageSampleSize(20000, 2048))
    }

    @Test
    fun `target size rounds like the web canvas`() {
        assertEquals(2048 to 1536, imageTargetSize(4000, 3000, 2048))
        assertEquals(2048 to 1536, imageTargetSize(4032, 3024, 2048))
        assertEquals(1536 to 2048, imageTargetSize(3000, 4000, 2048))
        assertEquals(2048 to 51, imageTargetSize(4000, 100, 2048))
        assertEquals(51 to 2048, imageTargetSize(100, 4000, 2048))
        // 极细长图的短边至少保留 1 像素
        assertEquals(2048 to 1, imageTargetSize(4000, 1, 2048))
        // 不需要缩小时原样返回
        assertEquals(2048 to 100, imageTargetSize(2048, 100, 2048))
        assertEquals(300 to 2000, imageTargetSize(300, 2000, 2048))
    }

    @Test
    fun `output format and file name follow the source`() {
        assertEquals(ImageOutput.PNG, imageOutputFormat("diagram.png", 512L * 1024 - 1))
        assertEquals(ImageOutput.PNG, imageOutputFormat("DIAGRAM.PNG", 1000))
        // 到了 512KB 就转成 JPEG
        assertEquals(ImageOutput.JPEG, imageOutputFormat("diagram.png", 512L * 1024))
        assertEquals(ImageOutput.JPEG, imageOutputFormat("photo.jpg", 10))
        assertEquals(ImageOutput.JPEG, imageOutputFormat("photo.jpeg", 10))
        assertEquals(ImageOutput.JPEG, imageOutputFormat("shot.webp", 100))
        assertEquals(ImageOutput.JPEG, imageOutputFormat("scan.tif", 100))

        assertEquals("chart.jpg", replaceExtension("chart.png", "jpg"))
        assertEquals("chart.jpg", replaceExtension("chart", "jpg"))
        assertEquals("a.tar.jpg", replaceExtension("a.tar.gz", "jpg"))
        assertEquals(".jpg", replaceExtension(".bashrc", "jpg"))
        assertEquals("chart.png", replaceExtension("chart.png", "png"))
    }

    @Test
    fun `cache file names drop path separators`() {
        assertEquals("passwd", safeFileName("../../etc/passwd"))
        assertEquals("a.txt", safeFileName("C:\\tmp\\a.txt"))
        assertEquals("a b.txt", safeFileName("a\u0000b.txt"))
        assertEquals("file", safeFileName(""))
        assertEquals("file", safeFileName("  "))
        assertEquals("file", safeFileName("."))
        assertEquals("file", safeFileName(".."))
        assertEquals("report.pdf", safeFileName("report.pdf"))

        // 太长的名字截到 120 个字符，扩展名留着
        val longName = "x".repeat(200) + ".pdf"
        val shortened = safeFileName(longName)
        assertEquals(120, shortened.length)
        assertEquals("pdf", fileExtension(shortened))
    }

    // -----------------------------------------------------------------------
    // 压缩结果落盘
    // -----------------------------------------------------------------------

    private fun withTempDir(block: (File) -> Unit) {
        val dir = Files.createTempDirectory("attachment-helper").toFile()
        try {
            block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `committing onto the same path replaces the original and keeps the compressed bytes`() = withTempDir { dir ->
        val original = File(dir, "photo.jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val temp = File(dir, ".recompress-1.jpg").apply { writeBytes(byteArrayOf(9, 8, 7)) }

        val result = commitRecompressedFile(original, temp, File(dir, "photo.jpg"))

        // 和原文件同名时结果还是这个文件，内容已经是压缩后的，临时文件清掉。
        assertEquals(File(dir, "photo.jpg"), result)
        assertTrue(result.exists())
        assertArrayEquals(byteArrayOf(9, 8, 7), result.readBytes())
        assertFalse(temp.exists())
    }

    @Test
    fun `committing onto a new extension removes the original`() = withTempDir { dir ->
        val original = File(dir, "chart.png").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val temp = File(dir, ".recompress-2.jpg").apply { writeBytes(byteArrayOf(4, 5, 6)) }

        val result = commitRecompressedFile(original, temp, File(dir, "chart.jpg"))

        assertEquals(File(dir, "chart.jpg"), result)
        assertTrue(result.exists())
        assertArrayEquals(byteArrayOf(4, 5, 6), result.readBytes())
        assertFalse("换了后缀后原文件不再保留", original.exists())
        assertFalse(temp.exists())
    }

    @Test
    fun `committing an uppercase extension creates the lowercase name on case-sensitive storage`() = withTempDir { dir ->
        val original = File(dir, "PHOTO.JPG").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val temp = File(dir, ".recompress-3.jpg").apply { writeBytes(byteArrayOf(7, 7, 7)) }

        val result = commitRecompressedFile(original, temp, File(dir, "PHOTO.jpg"))

        assertEquals(File(dir, "PHOTO.jpg"), result)
        assertTrue(result.exists())
        assertArrayEquals(byteArrayOf(7, 7, 7), result.readBytes())
        assertFalse(original.exists())
        assertFalse(temp.exists())
    }

    @Test
    fun `committing replaces an already existing target`() = withTempDir { dir ->
        val original = File(dir, "scan.tif").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val target = File(dir, "scan.jpg").apply { writeBytes(byteArrayOf(0, 0, 0)) }
        val temp = File(dir, ".recompress-4.jpg").apply { writeBytes(byteArrayOf(5, 5, 5)) }

        commitRecompressedFile(original, temp, target)

        assertTrue(target.exists())
        assertArrayEquals(byteArrayOf(5, 5, 5), target.readBytes())
        assertFalse(original.exists())
        assertFalse(temp.exists())
    }

    // -----------------------------------------------------------------------
    // 正文里的 Markdown 图片
    // -----------------------------------------------------------------------

    private fun split(markdown: String, streaming: Boolean = false): List<MarkdownBlock> =
        MarkdownBlockSplitter.split(markdown, streaming)

    @Test
    fun `standalone image lines become image blocks`() {
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "走势图", src = "chart.png", closed = true)),
            split("![走势图](chart.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image("", src = "./out.png", closed = true)),
            split("![](./out.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "x.png", closed = true)),
            split("![a](x.png \"标题\")"),
        )
        // 括号里的标题可以是三种写法，地址也可以用尖括号包起来
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "x y.png", closed = true)),
            split("![a](<x y.png> '标题')"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "x.png", closed = true)),
            split("![a](x.png (标题 (嵌套)))"),
        )
        // 标题没有引好就不是图片
        assertEquals(
            listOf(MarkdownBlock.Paragraph("![a](x.png 标题)", closed = true)),
            split("![a](x.png 标题)"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "my chart.png", closed = true)),
            split("![a](<my chart.png>)"),
        )
        assertEquals(
            // 说明里的转义原样保留，和其它块的行内文字一样。
            listOf(MarkdownBlock.Image(alt = "a \\] b", src = "x.png", closed = true)),
            split("![a \\] b](x.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a [b] c", src = "x.png", closed = true)),
            split("![a [b] c](x.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "https://example.com/x.png", closed = true)),
            split("  ![a](https://example.com/x.png)  "),
        )
        // 地址解不出来也不影响切块，解析放在显示的时候。
        assertEquals(
            listOf(MarkdownBlock.Image(alt = "a", src = "data:image/png;base64,AAAA", closed = true)),
            split("![a](data:image/png;base64,AAAA)"),
        )
    }

    @Test
    fun `images keep their place between other blocks`() {
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("前", closed = true),
                MarkdownBlock.Image(alt = "a", src = "b.png", closed = true),
                MarkdownBlock.Paragraph("后", closed = true),
            ),
            split("前\n\n![a](b.png)\n\n后"),
        )
        // 图片行紧跟在段落后面（中间没有空行）时，段落到它为止。
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("text", closed = true),
                MarkdownBlock.Image(alt = "a", src = "b.png", closed = true),
            ),
            split("text\n![a](b.png)"),
        )
        // 连续的图片行各成一块。
        assertEquals(
            listOf(
                MarkdownBlock.Image(alt = "a", src = "b.png", closed = true),
                MarkdownBlock.Image(alt = "c", src = "d.png", closed = true),
            ),
            split("![a](b.png)\n![c](d.png)"),
        )
    }

    @Test
    fun `images that are not alone on the line are not image blocks`() {
        assertEquals(
            listOf(MarkdownBlock.Paragraph("before ![a](b.png) after", closed = true)),
            split("before ![a](b.png) after"),
        )
        assertEquals(
            listOf(MarkdownBlock.BulletList(listOf("![a](b.png)"), closed = true)),
            split("- ![a](b.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.BlockQuote("![a](b.png)", closed = true)),
            split("> ![a](b.png)"),
        )
        assertEquals(
            listOf(MarkdownBlock.CodeBlock(language = null, code = "![a](b.png)", closed = true)),
            split("```\n![a](b.png)\n```"),
        )
        // 没写完的写法当普通文字。
        assertEquals(
            listOf(MarkdownBlock.Paragraph("![a](b.png", closed = true)),
            split("![a](b.png"),
        )
        assertEquals(
            listOf(MarkdownBlock.Paragraph("![a] (b.png)", closed = true)),
            split("![a] (b.png)"),
        )
        // 空地址不是图片。
        assertEquals(
            listOf(MarkdownBlock.Paragraph("![a]()", closed = true)),
            split("![a]()"),
        )
    }

    @Test
    fun `streaming keeps a half written image line as text until the line is complete`() {
        val splitter = StreamingMarkdownSplitter()

        val first = splitter.split("说明\n\n![a](b", isStreaming = true)
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("说明", closed = true),
                MarkdownBlock.Paragraph("![a](b", closed = false),
            ),
            first,
        )
        // 这一行刚写完、还没换行：先按图片显示，但它还可能长成「![a](b.png) 补充」，所以不算定型。
        val complete = splitter.split("说明\n\n![a](b.png)", isStreaming = true)
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("说明", closed = true),
                MarkdownBlock.Image(alt = "a", src = "b.png", closed = false),
            ),
            complete,
        )
        assertSame("已经定型的块不重新创建", first[0], complete[0])

        // 换行之后这一行才定下来。
        val next = splitter.split("说明\n\n![a](b.png)\n下一段", isStreaming = true)
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("说明", closed = true),
                MarkdownBlock.Image(alt = "a", src = "b.png", closed = true),
                MarkdownBlock.Paragraph("下一段", closed = false),
            ),
            next,
        )
        assertSame(first[0], next[0])
        val grown = splitter.split("说明\n\n![a](b.png)\n下一段还在写", isStreaming = true)
        assertSame("定型之后的图片块沿用同一个实例", next[1], grown[1])
    }

    @Test
    fun `an image line that grows into text turns back into a paragraph`() {
        val splitter = StreamingMarkdownSplitter()
        val settled = splitter.split("说明\n\n![a](b.png)", isStreaming = true)
        assertTrue(settled.last() is MarkdownBlock.Image)

        // 写完这一行才发现后面还跟着字：它不是独立的图片行，退回成段落。
        val turnedText = splitter.split("说明\n\n![a](b.png) 补充", isStreaming = true)
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("说明", closed = true),
                MarkdownBlock.Paragraph("![a](b.png) 补充", closed = false),
            ),
            turnedText,
        )
        assertSame(settled[0], turnedText[0])
    }
}

/** 与 `src/services/workspace.ts` 的 `workspaceFileHref` 一致，测试里当 `api.workspaceFileUrl` 用。 */
private fun workspaceFileHref(sessionId: String, path: String): String =
    "/api/workspaces/${OkHttpChatApiClient.encodeUriComponent(sessionId)}/file?path=" +
        OkHttpChatApiClient.encodeUriComponent(path)
