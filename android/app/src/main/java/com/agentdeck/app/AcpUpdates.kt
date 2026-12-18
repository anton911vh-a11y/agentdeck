package com.agentdeck.app

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.serialization.json.*

internal data class ChatImage(
    val id: String,
    val base64Data: String,
    val mimeType: String = "image/jpeg",
    val name: String? = null,
)

internal sealed interface ChatItem {
    data class Text(val text: String, val role: String, val images: List<ChatImage> = emptyList()) : ChatItem
    data class Tool(val id: String, val title: String, val status: String, val detail: String, val name: String? = null) : ChatItem
    data class Plan(val entries: List<String>) : ChatItem
}

internal fun ChatItem.isActivityStep(): Boolean =
    this is ChatItem.Tool || this is ChatItem.Plan || (this is ChatItem.Text && role == "thinking")

internal sealed interface ChatDisplayRow {
    data class Message(val index: Int, val item: ChatItem.Text) : ChatDisplayRow
    data class ActivityGroup(val key: String, val steps: List<ChatItem>, val inProgress: Boolean) : ChatDisplayRow
}

internal fun pluralRu(count: Int, one: String, few: String, many: String): String {
    val mod100 = count % 100
    val mod10 = count % 10
    return when {
        mod100 in 11..14 -> "$count $many"
        mod10 == 1 -> "$count $one"
        mod10 in 2..4 -> "$count $few"
        else -> "$count $many"
    }
}

internal fun groupChatItems(items: List<ChatItem>, prompting: Boolean): List<ChatDisplayRow> {
    val rows = mutableListOf<ChatDisplayRow>()
    val buffer = mutableListOf<ChatItem>()
    var groupStart = -1

    fun flush(isTail: Boolean) {
        if (buffer.isEmpty()) return
        val firstKey = (buffer.first() as? ChatItem.Tool)?.id ?: "idx"
        val hasRunningTool = buffer.any { it is ChatItem.Tool && it.status in setOf("pending", "in_progress", "running") }
        rows += ChatDisplayRow.ActivityGroup(
            key = "group:$groupStart:$firstKey",
            steps = buffer.toList(),
            inProgress = hasRunningTool || (isTail && prompting),
        )
        buffer.clear()
        groupStart = -1
    }

    items.forEachIndexed { index, item ->
        if (item.isActivityStep()) {
            if (buffer.isEmpty()) groupStart = index
            buffer += item
        } else {
            flush(isTail = false)
            rows += ChatDisplayRow.Message(index, item as ChatItem.Text)
        }
    }
    flush(isTail = true)
    return rows
}

internal data class ConfigOption(val id: String, val name: String, val current: String?, val choices: List<Choice>, val category: String? = null)
internal data class Choice(val id: String, val label: String, val group: String? = null)
internal data class QuotaWindow(
    val label: String,
    val usedPercent: Int,
    val windowMinutes: Int? = null,
    val resetsAt: String? = null,
    val group: String? = null,
)
internal data class QuotaAutoContinue(
    val enabled: Boolean = true,
    val scheduledAt: String? = null,
    val sessionId: String? = null,
    val attempts: Int? = null,
    val status: String? = null,
    val reason: String? = null,
)
internal data class AgentQuota(
    val exhausted: Boolean = false,
    val warning: Boolean = false,
    val warningMessage: String? = null,
    val planType: String? = null,
    val summary: String? = null,
    val resetsAt: String? = null,
    val windows: List<QuotaWindow> = emptyList(),
    val creditsBalance: String? = null,
    val autoContinue: QuotaAutoContinue? = null,
)
internal data class Conversation(
    val items: List<ChatItem> = emptyList(),
    val options: List<ConfigOption> = emptyList(),
    val usage: String? = null,
    val stopReason: String? = null,
)

internal fun configOptions(raw: JsonElement?): List<ConfigOption> = raw.items().mapNotNull { item ->
    val option = item.obj()
    if (option.str("type") !in listOf(null, "select")) return@mapNotNull null
    val id = option.str("id") ?: return@mapNotNull null
    val choices = option["options"].items().flatMap { element ->
        val entry = element.obj()
        if ("options" in entry) {
            val groupName = entry.str("name")
            entry["options"].items().mapNotNull { child ->
                val childObj = child.obj()
                val value = childObj.str("value") ?: return@mapNotNull null
                Choice(value, childObj.str("name") ?: value, groupName)
            }
        } else {
            val value = entry.str("value")
            if (value != null) listOf(Choice(value, entry.str("name") ?: value)) else emptyList()
        }
    }
    ConfigOption(id, option.str("name") ?: id, option.str("currentValue"), choices, option.str("category"))
}

internal fun mergeConfigOptions(primary: List<ConfigOption>, fallback: List<ConfigOption>): List<ConfigOption> {
    if (primary.isEmpty()) return fallback
    if (fallback.isEmpty()) return primary
    val fallbackById = fallback.associateBy { it.id }
    val merged = primary.map { opt ->
        val fb = fallbackById[opt.id]
        if (opt.choices.isEmpty() && fb != null && fb.choices.isNotEmpty()) {
            opt.copy(choices = fb.choices, current = opt.current ?: fb.current)
        } else {
            opt
        }
    }.toMutableList()
    val existingIds = merged.mapTo(mutableSetOf()) { it.id }
    fallback.forEach { fb ->
        if (fb.id !in existingIds && fb.choices.isNotEmpty()) merged += fb
    }
    return merged
}

internal fun Conversation.withOptions(result: JsonObject): Conversation =
    if ("configOptions" in result) copy(options = configOptions(result["configOptions"])) else this

internal fun contentText(content: JsonElement?): String = when (content) {
    is JsonArray -> content.joinToString("") { contentText(it) }
    is JsonObject -> content.str("text") ?: when (content.str("type")) {
        "resource_link" -> content.str("name") ?: content.str("uri").orEmpty()
        "image" -> "[Изображение]"
        "audio" -> "[Аудио]"
        "resource" -> content["resource"].obj().str("text") ?: "[Ресурс]"
        else -> contentText(content["content"])
    }
    else -> content.string().orEmpty()
}

internal fun Conversation.update(payload: JsonObject): Conversation {
    val update = (payload["update"] ?: payload).obj()
    return when (update.str("sessionUpdate")) {
        "agent_message_chunk", "agent_thought_chunk", "user_message_chunk" -> {
            val role = when (update.str("sessionUpdate")) {
                "agent_thought_chunk" -> "thinking"
                "user_message_chunk" -> "user"
                else -> "assistant"
            }
            val rawContent = update["content"]
            val objContent = rawContent as? JsonObject
            if (role != "thinking" && objContent?.str("type") == "image") {
                val data = objContent.str("data")
                if (!data.isNullOrBlank()) {
                    val img = ChatImage(
                        id = "stream:${items.size}:${data.hashCode()}",
                        base64Data = data,
                        mimeType = objContent.str("mimeType") ?: "image/jpeg",
                    )
                    return appendText("", role, merge = true, images = listOf(img)).copy(stopReason = null)
                }
            }
            appendText(contentText(rawContent), role, merge = true).copy(stopReason = null)
        }
        "tool_call", "tool_call_update" -> {
            val id = update.str("toolCallId") ?: return this
            val index = items.indexOfLast { it is ChatItem.Tool && it.id == id }
            val old = items.getOrNull(index) as? ChatItem.Tool
            val output = update["rawOutput"]?.takeUnless { it is JsonNull }
            val detail = listOf(contentText(update["content"]), update.str("output").orEmpty(),
                output.string() ?: output?.toString().orEmpty())
                .filter(String::isNotBlank).distinct().joinToString("\n")
            val tool = ChatItem.Tool(id, update.str("title") ?: old?.title ?: "Вызов инструмента",
                update.str("status") ?: old?.status.orEmpty(), detail.ifBlank { old?.detail.orEmpty() }, update.str("name") ?: old?.name)
            copy(items = if (index < 0) items + tool else items.toMutableList().apply { set(index, tool) })
        }
        "plan" -> copy(items = items.filterNot { it is ChatItem.Plan } + ChatItem.Plan(
            update["entries"].items().mapNotNull {
                val row = it.obj()
                row.str("content")?.let { text -> "${toolStatus(row.str("status").orEmpty())}  $text".trim() }
            },
        ))
        "usage_update", "usage" -> copy(usage = usageText(update))
        "config_option_update" -> withOptions(update)
        else -> this
    }
}

internal fun Conversation.appendText(
    text: String,
    role: String,
    merge: Boolean = false,
    images: List<ChatImage> = emptyList(),
): Conversation {
    if (text.isEmpty() && images.isEmpty()) return this
    val last = items.lastOrNull() as? ChatItem.Text
    return copy(items = if (merge && last?.role == role) {
        items.dropLast(1) + last.copy(text = last.text + text, images = last.images + images)
    } else {
        items + ChatItem.Text(text, role, images)
    })
}

internal fun Conversation.completed(result: JsonObject) = copy(
    stopReason = result.str("stopReason") ?: stopReason,
    usage = (result["usage"] as? JsonObject)?.let(::usageText) ?: usage,
)

internal fun rebuildTranscript(entries: JsonElement?, initial: Conversation = Conversation()): Conversation =
    entries.items().sortedBy { it.obj().num("seq") ?: Long.MAX_VALUE }.fold(initial) { chat, entry ->
        val row = entry.obj()
        val payload = row["payload"].obj()
        val params = (payload["params"] ?: payload).obj()
        when (row.str("kind")) {
            "update" -> chat.update(params)
            "user" -> chat.appendText(contentText(params["prompt"] ?: params["content"] ?: params["text"] ?: row["payload"]), "user")
                .copy(stopReason = null)
            "assistant" -> chat.completed((payload["result"] ?: payload).obj())
            else -> chat
        }
    }

private fun usageText(payload: JsonObject): String {
    val usage = (payload["usage"] ?: payload).obj()
    return listOfNotNull(
        usage.num("used")?.let { "Контекст $it / ${usage.num("size") ?: "?"}" },
        usage.num("inputTokens")?.let { "Входные токены $it" },
        usage.num("outputTokens")?.let { "Выходные токены $it" },
        usage.num("totalTokens")?.let { "Всего токенов $it" },
        usage["cost"].obj().let { cost -> (cost["amount"] as? JsonPrimitive)?.contentOrNull?.let {
            "Стоимость $it ${cost.str("currency").orEmpty()}".trimEnd()
        } },
    ).joinToString(" · ").ifBlank { usage.toString() }
}

internal fun toolStatus(value: String) = when (value) {
    "pending" -> "Ожидает"
    "in_progress", "running" -> "Выполняется"
    "completed" -> "Завершено"
    "failed" -> "Ошибка"
    "cancelled" -> "Отменено"
    else -> value
}

internal fun stopLabel(value: String) = when (value) {
    "end_turn" -> "Ответ завершён"
    "cancelled" -> "Ответ остановлен"
    "error" -> "Ошибка выполнения"
    "max_tokens" -> "Достигнут лимит токенов"
    "max_turn_requests" -> "Достигнут лимит запросов"
    "refusal" -> "Агент отказался выполнить запрос"
    else -> value
}

internal fun parseAgentQuota(raw: JsonElement?): AgentQuota? {
    val obj = raw as? JsonObject ?: return null
    val windows = obj["windows"].items().mapNotNull { entry ->
        val w = entry.obj()
        val label = w.str("label") ?: return@mapNotNull null
        val usedPercent = w.num("usedPercent")?.toInt()?.coerceIn(0, 100) ?: return@mapNotNull null
        QuotaWindow(
            label = label,
            usedPercent = usedPercent,
            windowMinutes = w.num("windowMinutes")?.toInt(),
            resetsAt = w.str("resetsAt"),
            group = w.str("group"),
        )
    }
    val exhausted = obj.flag("exhausted")
    val warning = obj.flag("warning")
    val warningMessage = obj.str("warningMessage")
    val summary = obj.str("summary")
    val creditsBalance = obj.str("creditsBalance")
    val autoContinue = (obj["autoContinue"] as? JsonObject)?.let { ac ->
        QuotaAutoContinue(
            enabled = ac.flag("enabled"),
            scheduledAt = ac.str("scheduledAt"),
            sessionId = ac.str("sessionId"),
            attempts = ac.num("attempts")?.toInt(),
            status = ac.str("status"),
            reason = ac.str("reason"),
        )
    }
    if (windows.isEmpty() && summary == null && creditsBalance == null && !exhausted && !warning && autoContinue == null) return null
    return AgentQuota(
        exhausted = exhausted,
        warning = warning,
        warningMessage = warningMessage,
        planType = obj.str("planType"),
        summary = summary,
        resetsAt = obj.str("resetsAt"),
        windows = windows,
        creditsBalance = creditsBalance,
        autoContinue = autoContinue,
    )
}

internal fun selectQuotaChipWindow(quota: AgentQuota, modelLabel: String): QuotaWindow? {
    if (quota.windows.isEmpty()) return null
    val hasGroups = quota.windows.any { !it.group.isNullOrBlank() }
    val candidates = if (hasGroups) {
        val isThirdParty = modelLabel.contains("claude", ignoreCase = true)
            || modelLabel.contains("sonnet", ignoreCase = true)
            || modelLabel.contains("opus", ignoreCase = true)
            || modelLabel.contains("gpt", ignoreCase = true)
        val matched = quota.windows.filter { w ->
            val g = w.group.orEmpty()
            if (isThirdParty) g.contains("claude", ignoreCase = true) || g.contains("gpt", ignoreCase = true)
            else g.contains("gemini", ignoreCase = true)
        }
        matched.ifEmpty { quota.windows }
    } else {
        quota.windows
    }
    return candidates.maxByOrNull { it.usedPercent } ?: candidates.first()
}

internal fun shortQuotaChipLabel(window: QuotaWindow): String {
    val shortWin = when {
        window.windowMinutes == 300 || window.label.contains("5 ч") -> "5ч"
        window.windowMinutes == 10080 || window.label.contains("Неделя") -> "Нед"
        window.windowMinutes == 1440 || window.label.contains("День") -> "День"
        else -> window.label.substringAfter("·").trim().take(6)
    }
    return "$shortWin ${window.usedPercent}%"
}

internal fun formatQuotaReset(
    iso: String?,
    now: Instant = Instant.now(),
    zone: ZoneId = ZoneId.systemDefault(),
): String? {
    val target = iso?.takeIf(String::isNotBlank)?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
    val localTarget = target.atZone(zone)
    val localNow = now.atZone(zone)
    val hhmm = localTarget.format(DateTimeFormatter.ofPattern("HH:mm"))
    val targetDate = localTarget.toLocalDate()
    val nowDate = localNow.toLocalDate()
    val clockPart = when {
        targetDate == nowDate -> "в $hhmm"
        targetDate == nowDate.plusDays(1) -> "завтра в $hhmm"
        else -> {
            val months = listOf("янв.", "фев.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сен.", "окт.", "ноя.", "дек.")
            "${localTarget.dayOfMonth} ${months[localTarget.monthValue - 1]} в $hhmm"
        }
    }
    if (!target.isAfter(now)) return clockPart
    val mins = ((Duration.between(now, target).seconds + 59) / 60).coerceAtLeast(1)
    val relPart = when {
        mins < 60 -> "через $mins мин"
        mins < 24 * 60 -> {
            val h = mins / 60
            val m = mins % 60
            if (m > 0) "через $h ч $m мин" else "через $h ч"
        }
        else -> {
            val d = mins / 1440
            val h = (mins % 1440) / 60
            if (h > 0) "через $d дн. $h ч" else "через $d дн."
        }
    }
    return "$clockPart ($relPart)"
}