package com.chatbot.android.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle

/**
 * 代码块词法着色。
 *
 * 只做「关键字 / 字符串 / 注释 / 数字 / 类型 / 注解」六类的高速扫描，覆盖常见语言；
 * 未知语言原样返回。浅色与深色各用一套 GitHub 风格的清晰色板。
 */
data class SyntaxPalette(
    val keyword: Color,
    val string: Color,
    val comment: Color,
    val number: Color,
    val type: Color,
    val annotation: Color,
)

object SyntaxPalettes {
    val Light = SyntaxPalette(
        keyword = Color(0xFFCF222E),
        string = Color(0xFF0A3069),
        comment = Color(0xFF6E7781),
        number = Color(0xFF0550AE),
        type = Color(0xFF953800),
        annotation = Color(0xFF8250DF),
    )

    val Dark = SyntaxPalette(
        keyword = Color(0xFFFF7B72),
        string = Color(0xFFA5D6FF),
        comment = Color(0xFF8B949E),
        number = Color(0xFF79C0FF),
        type = Color(0xFFFFA657),
        annotation = Color(0xFFD2A8FF),
    )
}

fun highlightCode(code: String, language: String?, isDark: Boolean): AnnotatedString {
    if (code.isEmpty()) return AnnotatedString("")
    val palette = if (isDark) SyntaxPalettes.Dark else SyntaxPalettes.Light
    val ranges = when (normalizeLanguage(language)) {
        Language.KOTLIN -> scanCLike(code, palette, KotlinConfig)
        Language.JAVA -> scanCLike(code, palette, JavaConfig)
        Language.PYTHON -> scanCLike(code, palette, PythonConfig)
        Language.JAVASCRIPT -> scanCLike(code, palette, JavaScriptConfig)
        Language.TYPESCRIPT -> scanCLike(code, palette, TypeScriptConfig)
        Language.JSON -> scanCLike(code, palette, JsonConfig)
        Language.BASH -> scanCLike(code, palette, BashConfig)
        Language.SQL -> scanCLike(code, palette, SqlConfig)
        Language.GO -> scanCLike(code, palette, GoConfig)
        Language.RUST -> scanCLike(code, palette, RustConfig)
        Language.C -> scanCLike(code, palette, CConfig)
        Language.CPP -> scanCLike(code, palette, CppConfig)
        Language.MARKUP -> scanMarkup(code, palette)
        Language.CSS -> scanCss(code, palette)
        Language.YAML -> scanYaml(code, palette)
        Language.PLAIN -> return AnnotatedString(code)
    }
    if (ranges.isEmpty()) return AnnotatedString(code)
    val ordered = ranges.sortedBy { it.start }
    return buildAnnotatedString {
        var position = 0
        for (range in ordered) {
            if (range.end <= position) continue
            val start = maxOf(range.start, position)
            if (start > position) append(code.substring(position, start))
            withStyle(SpanStyle(color = range.color)) {
                append(code.substring(start, range.end))
            }
            position = range.end
        }
        if (position < code.length) append(code.substring(position))
    }
}

private class StyledRange(val start: Int, val end: Int, val color: Color)

private enum class Language {
    KOTLIN,
    JAVA,
    PYTHON,
    JAVASCRIPT,
    TYPESCRIPT,
    JSON,
    BASH,
    SQL,
    GO,
    RUST,
    C,
    CPP,
    MARKUP,
    CSS,
    YAML,
    PLAIN,
}

private fun normalizeLanguage(language: String?): Language {
    val raw = language
        ?.trim()
        ?.lowercase()
        ?.substringBefore(' ')
        ?.substringBefore('{')
        ?.removePrefix("language-")
        ?: return Language.PLAIN
    return when (raw) {
        "kotlin", "kt", "kts" -> Language.KOTLIN
        "java" -> Language.JAVA
        "python", "py" -> Language.PYTHON
        "javascript", "js", "jsx", "mjs", "cjs" -> Language.JAVASCRIPT
        "typescript", "ts", "tsx" -> Language.TYPESCRIPT
        "json", "jsonc" -> Language.JSON
        "bash", "sh", "shell", "zsh", "console" -> Language.BASH
        "sql" -> Language.SQL
        "go", "golang" -> Language.GO
        "rust", "rs" -> Language.RUST
        "c", "h" -> Language.C
        "cpp", "c++", "cc", "cxx", "hpp", "hh" -> Language.CPP
        "html", "xml", "xhtml", "svg", "vue" -> Language.MARKUP
        "css", "scss", "less" -> Language.CSS
        "yaml", "yml" -> Language.YAML
        else -> Language.PLAIN
    }
}

// ---------------------------------------------------------------------------
// 通用类 C 扫描器
// ---------------------------------------------------------------------------

private class CLikeConfig(
    val keywords: Set<String> = emptySet(),
    val types: Set<String> = emptySet(),
    val lineComments: List<String> = listOf("//"),
    val blockComment: Boolean = true,
    val quotes: List<Char> = listOf('"', '\''),
    val tripleQuotes: Boolean = false,
    val backtickString: Boolean = false,
    val annotations: Boolean = false,
    val hashAttributes: Boolean = false,
    val caseInsensitive: Boolean = false,
    val preprocessor: Boolean = false,
    val dollarVariables: Boolean = false,
    val charLiteralOnly: Boolean = false,
    val capitalizedTypes: Boolean = true,
)

private val NUMBER_PATTERN = Regex(
    """(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?[fFlLdDuU]*)"""
)

private fun scanCLike(
    code: String,
    palette: SyntaxPalette,
    config: CLikeConfig,
): List<StyledRange> {
    val ranges = ArrayList<StyledRange>()
    val n = code.length
    var i = 0
    while (i < n) {
        val c = code[i]

        if (config.blockComment && c == '/' && i + 1 < n && code[i + 1] == '*') {
            val closing = code.indexOf("*/", i + 2)
            val end = if (closing < 0) n else closing + 2
            ranges.add(StyledRange(i, end, palette.comment))
            i = end
            continue
        }

        val lineComment = config.lineComments.firstOrNull { code.startsWith(it, i) }
        if (lineComment != null) {
            val end = lineEnd(code, i)
            ranges.add(StyledRange(i, end, palette.comment))
            i = end
            continue
        }

        if (config.preprocessor && c == '#' && isLineStart(code, i)) {
            val end = lineEnd(code, i)
            ranges.add(StyledRange(i, end, palette.annotation))
            i = end
            continue
        }

        if (config.hashAttributes && c == '#' && i + 1 < n && code[i + 1] == '[') {
            var depth = 0
            var j = i + 1
            while (j < n) {
                if (code[j] == '[') depth++
                if (code[j] == ']') {
                    depth--
                    if (depth == 0) {
                        j++
                        break
                    }
                }
                j++
            }
            ranges.add(StyledRange(i, j, palette.annotation))
            i = j
            continue
        }

        val isQuote = c in config.quotes || (c == '`' && config.backtickString)
        if (isQuote) {
            if (config.charLiteralOnly && c == '\'' && !looksLikeCharLiteral(code, i)) {
                i++
                continue
            }
            val end = scanString(code, i, c, config.tripleQuotes, multiLine = c == '`')
            ranges.add(StyledRange(i, end, palette.string))
            i = end
            continue
        }

        if (config.dollarVariables && c == '$') {
            val end = scanShellVariable(code, i)
            if (end > i + 1) {
                ranges.add(StyledRange(i, end, palette.annotation))
                i = end
                continue
            }
        }

        if (config.annotations && c == '@' && i + 1 < n && isIdentifierStart(code[i + 1])) {
            var j = i + 1
            while (j < n && isIdentifierPart(code[j])) j++
            ranges.add(StyledRange(i, j, palette.annotation))
            i = j
            continue
        }

        if (c.isDigit()) {
            val match = NUMBER_PATTERN.matchAt(code, i)
            if (match != null) {
                ranges.add(StyledRange(i, match.range.last + 1, palette.number))
                i = match.range.last + 1
                continue
            }
        }

        if (isIdentifierStart(c)) {
            var j = i + 1
            while (j < n && isIdentifierPart(code[j])) j++
            val word = code.substring(i, j)
            val lookup = if (config.caseInsensitive) word.uppercase() else word
            when {
                lookup in config.keywords -> ranges.add(StyledRange(i, j, palette.keyword))
                lookup in config.types -> ranges.add(StyledRange(i, j, palette.type))
                config.capitalizedTypes && !config.caseInsensitive && word[0].isUpperCase() ->
                    ranges.add(StyledRange(i, j, palette.type))
            }
            i = j
            continue
        }

        i++
    }
    return ranges
}

private fun scanString(
    code: String,
    start: Int,
    quote: Char,
    tripleQuotes: Boolean,
    multiLine: Boolean,
): Int {
    val n = code.length
    if (tripleQuotes && start + 2 < n && code[start + 1] == quote && code[start + 2] == quote) {
        val closing = code.indexOf("$quote$quote$quote", start + 3)
        return if (closing < 0) n else closing + 3
    }
    var i = start + 1
    while (i < n) {
        val ch = code[i]
        if (ch == '\\' && i + 1 < n) {
            i += 2
            continue
        }
        if (ch == quote) return i + 1
        if (ch == '\n' && !multiLine) return i
        i++
    }
    return n
}

private fun scanShellVariable(code: String, start: Int): Int {
    val n = code.length
    if (start + 1 >= n) return start + 1
    val next = code[start + 1]
    if (next == '{') {
        val closing = code.indexOf('}', start + 2)
        return if (closing < 0) n else closing + 1
    }
    if (isIdentifierStart(next)) {
        var j = start + 2
        while (j < n && isIdentifierPart(code[j])) j++
        return j
    }
    if (next.isDigit() || next in "?@*#!$-") return start + 2
    return start + 1
}

private fun looksLikeCharLiteral(code: String, start: Int): Boolean {
    val n = code.length
    var j = start + 1
    while (j < n && j - start <= 6 && code[j] != '\n') {
        when (code[j]) {
            '\\' -> j += 2
            '\'' -> return true
            else -> j++
        }
    }
    return false
}

private fun lineEnd(code: String, from: Int): Int {
    val newline = code.indexOf('\n', from)
    return if (newline < 0) code.length else newline
}

private fun isLineStart(code: String, index: Int): Boolean =
    index == 0 || code[index - 1] == '\n'

private fun isIdentifierStart(c: Char): Boolean = c == '_' || c.isLetter()

private fun isIdentifierPart(c: Char): Boolean = c == '_' || c.isLetterOrDigit()

private fun isHexDigit(c: Char): Boolean =
    c.isDigit() || c in 'a'..'f' || c in 'A'..'F'

// ---------------------------------------------------------------------------
// 标记语言 / CSS / YAML
// ---------------------------------------------------------------------------

private fun scanMarkup(code: String, palette: SyntaxPalette): List<StyledRange> {
    val ranges = ArrayList<StyledRange>()
    val n = code.length
    var i = 0
    while (i < n) {
        if (code.startsWith("<!--", i)) {
            val closing = code.indexOf("-->", i + 4)
            val end = if (closing < 0) n else closing + 3
            ranges.add(StyledRange(i, end, palette.comment))
            i = end
            continue
        }
        if (code[i] != '<') {
            i++
            continue
        }
        var j = i + 1
        if (j < n && code[j] == '/') j++
        if (j < n && (code[j] == '!' || code[j] == '?')) {
            val closing = code.indexOf('>', j)
            val end = if (closing < 0) n else closing + 1
            ranges.add(StyledRange(i, end, palette.annotation))
            i = end
            continue
        }
        val nameStart = j
        while (j < n && (isIdentifierPart(code[j]) || code[j] == ':' || code[j] == '-')) j++
        if (j > nameStart) ranges.add(StyledRange(nameStart, j, palette.keyword))

        while (j < n && code[j] != '>') {
            val ch = code[j]
            if (ch == '"' || ch == '\'') {
                val end = scanString(code, j, ch, tripleQuotes = false, multiLine = false)
                ranges.add(StyledRange(j, end, palette.string))
                j = end
                continue
            }
            if (isIdentifierStart(ch)) {
                val attrStart = j
                while (j < n && (isIdentifierPart(code[j]) || code[j] == '-' || code[j] == ':')) j++
                var p = j
                while (p < n && (code[p] == ' ' || code[p] == '\t')) p++
                if (p < n && code[p] == '=') ranges.add(StyledRange(attrStart, j, palette.annotation))
                continue
            }
            j++
        }
        i = if (j < n) j + 1 else n
    }
    return ranges
}

private val CSS_KEYWORDS = setOf(
    "media", "import", "supports", "keyframes", "font-face", "page", "charset",
    "important", "from", "to", "and", "not", "only", "screen", "print",
)

private fun scanCss(code: String, palette: SyntaxPalette): List<StyledRange> {
    val ranges = ArrayList<StyledRange>()
    val n = code.length
    var i = 0
    while (i < n) {
        val c = code[i]
        if (c == '/' && i + 1 < n && code[i + 1] == '*') {
            val closing = code.indexOf("*/", i + 2)
            val end = if (closing < 0) n else closing + 2
            ranges.add(StyledRange(i, end, palette.comment))
            i = end
            continue
        }
        if (c == '"' || c == '\'') {
            val end = scanString(code, i, c, tripleQuotes = false, multiLine = false)
            ranges.add(StyledRange(i, end, palette.string))
            i = end
            continue
        }
        if (c == '@' && i + 1 < n && isIdentifierStart(code[i + 1])) {
            var j = i + 1
            while (j < n && (isIdentifierPart(code[j]) || code[j] == '-')) j++
            ranges.add(StyledRange(i, j, palette.annotation))
            i = j
            continue
        }
        if (c == '#' && i + 1 < n && isHexDigit(code[i + 1])) {
            var j = i + 1
            while (j < n && isHexDigit(code[j])) j++
            if (j - i - 1 in 3..8) ranges.add(StyledRange(i, j, palette.number))
            i = j
            continue
        }
        if (c.isDigit()) {
            val match = NUMBER_PATTERN.matchAt(code, i)
            if (match != null) {
                ranges.add(StyledRange(i, match.range.last + 1, palette.number))
                i = match.range.last + 1
                continue
            }
        }
        if (isIdentifierStart(c) || (c == '-' && i + 1 < n && isIdentifierStart(code[i + 1]))) {
            val start = i
            i++
            while (i < n && (isIdentifierPart(code[i]) || code[i] == '-')) i++
            var p = i
            while (p < n && code[p].isWhitespace()) p++
            val word = code.substring(start, i).lowercase()
            when {
                p < n && code[p] == ':' -> ranges.add(StyledRange(start, i, palette.type))
                word in CSS_KEYWORDS -> ranges.add(StyledRange(start, i, palette.keyword))
            }
            continue
        }
        i++
    }
    return ranges
}

private val YAML_KEYWORDS = setOf("true", "false", "null", "yes", "no", "on", "off", "~")

private fun scanYaml(code: String, palette: SyntaxPalette): List<StyledRange> {
    val ranges = ArrayList<StyledRange>()
    var lineStart = 0
    while (lineStart <= code.length) {
        val endOfLine = lineEnd(code, lineStart)
        var commentIndex = -1
        var inSingle = false
        var inDouble = false
        var j = lineStart
        while (j < endOfLine) {
            val ch = code[j]
            when {
                ch == '\'' && !inDouble -> inSingle = !inSingle
                ch == '"' && !inSingle -> inDouble = !inDouble
                ch == '#' && !inSingle && !inDouble &&
                    (j == lineStart || code[j - 1] == ' ' || code[j - 1] == '\t') -> {
                    commentIndex = j
                }
            }
            if (commentIndex >= 0) break
            j++
        }
        val contentEnd = if (commentIndex >= 0) commentIndex else endOfLine
        if (commentIndex >= 0) ranges.add(StyledRange(commentIndex, endOfLine, palette.comment))

        var key = lineStart
        while (key < contentEnd && (code[key] == ' ' || code[key] == '\t')) key++
        if (key < contentEnd && code[key] == '-') {
            key++
            while (key < contentEnd && code[key] == ' ') key++
        }
        val keyStart = key
        while (key < contentEnd && (isIdentifierPart(code[key]) || code[key] in "-_.$")) key++
        var valueStart = lineStart
        if (key > keyStart) {
            var p = key
            while (p < contentEnd && (code[p] == ' ' || code[p] == '\t')) p++
            if (p < contentEnd && code[p] == ':') {
                ranges.add(StyledRange(keyStart, key, palette.type))
                valueStart = p + 1
            }
        }

        var v = valueStart
        while (v < contentEnd) {
            val ch = code[v]
            if (ch == '"' || ch == '\'') {
                val end = scanString(code, v, ch, tripleQuotes = false, multiLine = false)
                ranges.add(StyledRange(v, end, palette.string))
                v = end
                continue
            }
            if (ch.isDigit() && (v == lineStart || !isIdentifierPart(code[v - 1]))) {
                val match = NUMBER_PATTERN.matchAt(code, v)
                if (match != null) {
                    ranges.add(StyledRange(v, match.range.last + 1, palette.number))
                    v = match.range.last + 1
                    continue
                }
            }
            if (isIdentifierStart(ch)) {
                val start = v
                v++
                while (v < contentEnd && isIdentifierPart(code[v])) v++
                if (code.substring(start, v).lowercase() in YAML_KEYWORDS) {
                    ranges.add(StyledRange(start, v, palette.keyword))
                }
                continue
            }
            v++
        }

        if (endOfLine >= code.length) break
        lineStart = endOfLine + 1
    }
    return ranges
}

// ---------------------------------------------------------------------------
// 各语言配置
// ---------------------------------------------------------------------------

private val KOTLIN_KEYWORDS = setOf(
    "package", "import", "class", "interface", "object", "fun", "val", "var", "typealias",
    "if", "else", "when", "for", "while", "do", "return", "break", "continue", "throw", "try",
    "catch", "finally", "is", "as", "in", "out", "by", "where", "init", "constructor", "this",
    "super", "override", "open", "final", "abstract", "sealed", "data", "enum", "annotation",
    "companion", "inner", "private", "protected", "public", "internal", "lateinit", "const",
    "suspend", "inline", "noinline", "crossinline", "reified", "operator", "infix", "tailrec",
    "external", "expect", "actual", "vararg", "dynamic", "null", "true", "false", "get", "set",
)

private val KOTLIN_TYPES = setOf(
    "Int", "Long", "Short", "Byte", "Float", "Double", "Boolean", "Char", "String", "Unit",
    "Any", "Nothing", "Array", "List", "MutableList", "Map", "MutableMap", "Set", "MutableSet",
    "Pair", "Triple", "Sequence", "Exception", "Throwable", "Result", "Comparable", "Iterable",
    "Collection", "IntArray", "LongArray", "ByteArray", "FloatArray", "DoubleArray",
    "BooleanArray", "CharArray",
)

private val KotlinConfig = CLikeConfig(
    keywords = KOTLIN_KEYWORDS,
    types = KOTLIN_TYPES,
    annotations = true,
    tripleQuotes = true,
)

private val JAVA_KEYWORDS = setOf(
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally",
    "float", "for", "goto", "if", "implements", "import", "instanceof", "int", "interface",
    "long", "native", "new", "package", "private", "protected", "public", "record", "return",
    "short", "static", "strictfp", "super", "switch", "synchronized", "this", "throw", "throws",
    "transient", "try", "var", "void", "volatile", "while", "true", "false", "null",
)

private val JAVA_TYPES = setOf(
    "String", "Object", "Integer", "Long", "Double", "Float", "Boolean", "Character", "Byte",
    "Short", "List", "ArrayList", "Map", "HashMap", "Set", "HashSet", "Optional", "Stream",
    "Exception", "RuntimeException", "Throwable", "Runnable", "Thread", "Class", "System",
)

private val JavaConfig = CLikeConfig(
    keywords = JAVA_KEYWORDS,
    types = JAVA_TYPES,
    annotations = true,
)

private val PYTHON_KEYWORDS = setOf(
    "def", "class", "return", "if", "elif", "else", "for", "while", "break", "continue",
    "pass", "raise", "try", "except", "finally", "with", "as", "import", "from", "lambda",
    "yield", "global", "nonlocal", "assert", "del", "in", "is", "not", "and", "or", "None",
    "True", "False", "async", "await", "match", "case", "self", "cls",
)

private val PYTHON_TYPES = setOf(
    "int", "str", "float", "bool", "list", "dict", "set", "tuple", "bytes", "bytearray",
    "object", "type", "super", "range", "len", "enumerate", "zip", "map", "filter", "sum",
    "min", "max", "abs", "round", "sorted", "reversed", "open", "print", "input", "format",
    "repr", "isinstance", "issubclass", "getattr", "setattr", "hasattr", "property",
    "staticmethod", "classmethod", "Exception", "ValueError", "TypeError", "KeyError",
    "RuntimeError", "StopIteration", "IndexError", "AttributeError",
)

private val PythonConfig = CLikeConfig(
    keywords = PYTHON_KEYWORDS,
    types = PYTHON_TYPES,
    lineComments = listOf("#"),
    blockComment = false,
    tripleQuotes = true,
    annotations = true,
)

private val JS_KEYWORDS = setOf(
    "const", "let", "var", "function", "return", "if", "else", "for", "while", "do", "switch",
    "case", "default", "break", "continue", "new", "class", "extends", "super", "import",
    "export", "from", "as", "async", "await", "yield", "try", "catch", "finally", "throw",
    "typeof", "instanceof", "in", "of", "this", "null", "undefined", "true", "false", "delete",
    "void", "debugger",
)

private val JS_TYPES = setOf(
    "Array", "Object", "String", "Number", "Boolean", "Symbol", "BigInt", "Date", "RegExp",
    "Map", "Set", "WeakMap", "WeakSet", "Promise", "Error", "JSON", "Math", "console",
)

private val JavaScriptConfig = CLikeConfig(
    keywords = JS_KEYWORDS,
    types = JS_TYPES,
    backtickString = true,
)

private val TS_KEYWORDS = JS_KEYWORDS + setOf(
    "interface", "type", "enum", "implements", "public", "private", "protected", "readonly",
    "static", "abstract", "declare", "namespace", "module", "satisfies", "keyof", "infer",
    "asserts", "override", "accessor", "using",
)

private val TS_TYPES = JS_TYPES + setOf(
    "string", "number", "boolean", "any", "unknown", "never", "object", "symbol", "bigint",
    "Record", "Partial", "Readonly", "Pick", "Omit", "Required", "Exclude", "Extract",
)

private val TypeScriptConfig = CLikeConfig(
    keywords = TS_KEYWORDS,
    types = TS_TYPES,
    backtickString = true,
)

private val JsonConfig = CLikeConfig(
    keywords = setOf("true", "false", "null"),
    lineComments = emptyList(),
    blockComment = false,
    quotes = listOf('"'),
    capitalizedTypes = false,
)

private val BASH_KEYWORDS = setOf(
    "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac",
    "function", "in", "select", "time", "return", "exit", "break", "continue", "local",
    "export", "readonly", "declare", "typeset", "unset", "shift", "set", "source", "alias",
    "eval", "exec", "trap", "wait", "read", "test", "true", "false",
)

private val BASH_COMMANDS = setOf(
    "echo", "printf", "cd", "pwd", "ls", "cat", "grep", "sed", "awk", "mkdir", "rmdir", "rm",
    "cp", "mv", "touch", "chmod", "chown", "curl", "wget", "git", "pnpm", "npm", "yarn", "node",
    "python", "python3", "pip", "docker", "kubectl", "sudo", "find", "xargs", "head", "tail",
    "sort", "uniq", "wc", "tee", "env", "which", "kill", "ps",
)

private val BashConfig = CLikeConfig(
    keywords = BASH_KEYWORDS,
    types = BASH_COMMANDS,
    lineComments = listOf("#"),
    blockComment = false,
    dollarVariables = true,
    capitalizedTypes = false,
)

private val SQL_KEYWORDS = setOf(
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
    "TABLE", "INDEX", "VIEW", "ALTER", "DROP", "ADD", "COLUMN", "JOIN", "LEFT", "RIGHT",
    "INNER", "OUTER", "FULL", "CROSS", "ON", "USING", "GROUP", "BY", "ORDER", "HAVING",
    "LIMIT", "OFFSET", "AS", "AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "BETWEEN",
    "DISTINCT", "COUNT", "SUM", "AVG", "MIN", "MAX", "PRIMARY", "KEY", "FOREIGN",
    "REFERENCES", "UNION", "ALL", "CASE", "WHEN", "THEN", "ELSE", "END", "EXISTS", "WITH",
    "RETURNING", "DEFAULT", "CONSTRAINT", "UNIQUE", "CHECK", "CASCADE", "IF", "BEGIN",
    "COMMIT", "ROLLBACK", "TRANSACTION",
)

private val SqlConfig = CLikeConfig(
    keywords = SQL_KEYWORDS,
    lineComments = listOf("--"),
    quotes = listOf('\'', '"'),
    caseInsensitive = true,
    capitalizedTypes = false,
)

private val GO_KEYWORDS = setOf(
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
    "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
    "return", "select", "struct", "switch", "type", "var",
)

private val GO_TYPES = setOf(
    "bool", "byte", "complex64", "complex128", "error", "float32", "float64", "int", "int8",
    "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16", "uint32",
    "uint64", "uintptr", "any", "comparable",
)

private val GoConfig = CLikeConfig(
    keywords = GO_KEYWORDS,
    types = GO_TYPES,
    backtickString = true,
)

private val RUST_KEYWORDS = setOf(
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
    "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait",
    "true", "type", "unsafe", "use", "where", "while", "yield", "box",
)

private val RUST_TYPES = setOf(
    "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize",
    "f32", "f64", "bool", "char", "str", "String", "Vec", "Option", "Result", "Box", "Rc",
    "Arc", "Cell", "RefCell", "HashMap", "HashSet", "BTreeMap", "Cow", "Pin", "Self",
)

private val RustConfig = CLikeConfig(
    keywords = RUST_KEYWORDS,
    types = RUST_TYPES,
    quotes = listOf('"', '\''),
    charLiteralOnly = true,
    hashAttributes = true,
)

private val C_KEYWORDS = setOf(
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else",
    "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long", "register",
    "restrict", "return", "short", "signed", "sizeof", "static", "struct", "switch", "typedef",
    "union", "unsigned", "void", "volatile", "while",
)

private val C_TYPES = setOf(
    "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
    "size_t", "ssize_t", "ptrdiff_t", "FILE", "bool", "true", "false", "NULL",
)

private val CConfig = CLikeConfig(
    keywords = C_KEYWORDS,
    types = C_TYPES,
    preprocessor = true,
)

private val CPP_KEYWORDS = C_KEYWORDS + setOf(
    "class", "namespace", "using", "template", "typename", "public", "private", "protected",
    "virtual", "override", "final", "new", "delete", "this", "nullptr", "true", "false",
    "constexpr", "consteval", "constinit", "noexcept", "try", "catch", "throw", "operator",
    "friend", "explicit", "mutable", "static_cast", "dynamic_cast", "reinterpret_cast",
    "const_cast", "static_assert", "co_await", "co_return", "co_yield", "concept", "requires",
    "decltype",
)

private val CPP_TYPES = C_TYPES + setOf(
    "string", "vector", "map", "set", "unordered_map", "unordered_set", "unique_ptr",
    "shared_ptr", "weak_ptr", "optional", "variant", "tuple", "pair",
)

private val CppConfig = CLikeConfig(
    keywords = CPP_KEYWORDS,
    types = CPP_TYPES,
    preprocessor = true,
)
