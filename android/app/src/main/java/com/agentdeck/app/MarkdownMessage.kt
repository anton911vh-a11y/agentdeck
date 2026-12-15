package com.agentdeck.app

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.ClickableText
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal sealed interface MdBlock {
    data class Code(val lang: String, val code: String) : MdBlock
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Bullet(val prefix: String, val text: String) : MdBlock
    data class Quote(val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
}

internal fun parseMarkdownBlocks(raw: String): List<MdBlock> {
    if (raw.isEmpty()) return emptyList()
    val lines = raw.replace("\r\n", "\n").split("\n")
    val out = mutableListOf<MdBlock>()
    val para = mutableListOf<String>()
    var inCode = false
    var codeLang = ""
    val codeLines = mutableListOf<String>()

    fun flushPara() {
        if (para.isNotEmpty()) {
            out += MdBlock.Paragraph(para.joinToString("\n"))
            para.clear()
        }
    }

    for (line in lines) {
        val trimmed = line.trimStart()
        if (inCode) {
            if (trimmed.startsWith("```")) {
                out += MdBlock.Code(codeLang, codeLines.joinToString("\n"))
                codeLines.clear()
                codeLang = ""
                inCode = false
            } else {
                codeLines += line
            }
            continue
        }
        if (trimmed.startsWith("```")) {
            flushPara()
            inCode = true
            codeLang = trimmed.removePrefix("```").trim()
            continue
        }
        if (trimmed.isBlank()) {
            flushPara()
            continue
        }
        val heading = Regex("^(#{1,3})\\s+(.+)$").matchEntire(trimmed)
        if (heading != null) {
            flushPara()
            out += MdBlock.Heading(heading.groupValues[1].length, heading.groupValues[2].trim())
            continue
        }
        val bullet = Regex("^([-*•]|\\d+\\.)\\s+(.+)$").matchEntire(trimmed)
        if (bullet != null) {
            flushPara()
            val marker = if (bullet.groupValues[1] in listOf("-", "*", "•")) "•" else bullet.groupValues[1]
            out += MdBlock.Bullet(marker, bullet.groupValues[2])
            continue
        }
        if (trimmed.startsWith("> ")) {
            flushPara()
            out += MdBlock.Quote(trimmed.removePrefix("> ").trim())
            continue
        }
        para += line
    }
    if (inCode && codeLines.isNotEmpty()) {
        out += MdBlock.Code(codeLang, codeLines.joinToString("\n"))
    }
    flushPara()
    return out
}

private val inlineTokenRegex = Regex(
    """(`[^`\n]+`)|(\[[^\]\n]+\]\((?:https?://|file:///)[^)\n]+\))|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(~~[^~\n]+~~)"""
)

internal fun parseInlineMarkdown(text: String): AnnotatedString = buildAnnotatedString {
    var cursor = 0
    for (match in inlineTokenRegex.findAll(text)) {
        if (match.range.first > cursor) append(text.substring(cursor, match.range.first))
        val token = match.value
        when {
            token.startsWith("`") && token.endsWith("`") -> {
                val inner = token.substring(1, token.length - 1)
                pushStyle(SpanStyle(
                    fontFamily = FontFamily.Monospace,
                    fontSize = 13.5.sp,
                    background = Color(0xFF1F222C),
                    color = Color(0xFFE2E8F0),
                ))
                append(inner)
                pop()
            }
            token.startsWith("[") -> {
                val sep = token.indexOf("](")
                val label = token.substring(1, sep)
                val url = token.substring(sep + 2, token.length - 1)
                val display = if (url.startsWith("file://") && label == url) url.substringAfterLast('/') else label
                pushStringAnnotation("URL", url)
                pushStyle(SpanStyle(color = Color(0xFF91A9FF), textDecoration = TextDecoration.Underline))
                append(display)
                pop()
                pop()
            }
            token.startsWith("**") && token.endsWith("**") -> {
                pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = Color.White))
                append(token.substring(2, token.length - 2))
                pop()
            }
            token.startsWith("~~") && token.endsWith("~~") -> {
                pushStyle(SpanStyle(textDecoration = TextDecoration.LineThrough, color = Color(0xFF8C91A0)))
                append(token.substring(2, token.length - 2))
                pop()
            }
            token.startsWith("*") && token.endsWith("*") -> {
                pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                append(token.substring(1, token.length - 1))
                pop()
            }
            else -> append(token)
        }
        cursor = match.range.last + 1
    }
    if (cursor < text.length) append(text.substring(cursor))
}

internal fun copyToClipboard(context: Context, label: String, text: String, sensitive: Boolean = false) {
    val cm = context.getSystemService(ClipboardManager::class.java)
    val clip = ClipData.newPlainText(label, text)
    if (sensitive && Build.VERSION.SDK_INT >= 33) {
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
    }
    cm?.setPrimaryClip(clip)
    Toast.makeText(context, "Скопировано", Toast.LENGTH_SHORT).show()
}

@Composable
internal fun MarkdownMessage(text: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val blocks = remember(text) { parseMarkdownBlocks(text) }

    @Suppress("DEPRECATION")
    @Composable
    fun RichLine(raw: String, style: TextStyle) {
        val annotated = remember(raw) { parseInlineMarkdown(raw) }
        ClickableText(
            text = annotated,
            style = style,
            onClick = { offset ->
                annotated.getStringAnnotations("URL", offset, offset).firstOrNull()?.let { ann ->
                    val url = ann.item
                    if (url.startsWith("http://") || url.startsWith("https://")) {
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
                        }
                    } else if (url.startsWith("file://")) {
                        copyToClipboard(context, "Путь", url.removePrefix("file://"))
                    }
                }
            },
        )
    }

    SelectionContainer(modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            blocks.forEach { block ->
                when (block) {
                    is MdBlock.Heading -> {
                        val size = when (block.level) {
                            1 -> 19.sp
                            2 -> 17.sp
                            else -> 15.5.sp
                        }
                        RichLine(
                            block.text,
                            MaterialTheme.typography.titleMedium.copy(fontSize = size, fontWeight = FontWeight.SemiBold, color = Color.White),
                        )
                    }
                    is MdBlock.Paragraph -> RichLine(
                        block.text,
                        MaterialTheme.typography.bodyLarge.copy(color = Color(0xFFE8EAF0), lineHeight = 23.sp),
                    )
                    is MdBlock.Bullet -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(block.prefix, color = Color(0xFF91A9FF), style = MaterialTheme.typography.bodyLarge)
                        Box(Modifier.weight(1f)) {
                            RichLine(block.text, MaterialTheme.typography.bodyLarge.copy(color = Color(0xFFE8EAF0), lineHeight = 22.sp))
                        }
                    }
                    is MdBlock.Quote -> Row(Modifier.fillMaxWidth()) {
                        Box(Modifier.width(3.dp).heightIn(min = 20.dp).background(Color(0xFF3E4558), RoundedCornerShape(2.dp)))
                        Spacer(Modifier.width(10.dp))
                        RichLine(block.text, MaterialTheme.typography.bodyMedium.copy(color = Color(0xFFB4B9C8), lineHeight = 20.sp))
                    }
                    is MdBlock.Code -> Column(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(Color(0xFF16181E))
                            .border(1.dp, Color(0xFF262934), RoundedCornerShape(12.dp)),
                    ) {
                        Row(
                            Modifier.fillMaxWidth().background(Color(0xFF1B1D25)).padding(horizontal = 12.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(block.lang.ifBlank { "code" }, style = MaterialTheme.typography.labelSmall, color = Color(0xFF8C91A0))
                            TextButton(
                                onClick = { copyToClipboard(context, "Код", block.code) },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                modifier = Modifier.height(28.dp),
                            ) { Text("Копировать", fontSize = 11.5.sp) }
                        }
                        Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(12.dp)) {
                            Text(
                                block.code,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.5.sp,
                                lineHeight = 18.sp,
                                color = Color(0xFFDDE2EE),
                            )
                        }
                    }
                }
            }
        }
    }
}
