package com.agentdeck.app

import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

@Serializable
internal data class ChatAgentKey(val hostId: String, val agentId: String)

internal data class ChatAgent(val host: Host, val agent: Agent) {
    val key = ChatAgentKey(host.id, agent.id)
    val label = "${agent.name} · ${host.name}"
}

internal fun List<Host>.chatAgents(): List<ChatAgent> = flatMap { host ->
    host.agents.filter { it.capabilities.chat && validId(it.id) }.map { ChatAgent(host, it) }
}

@Serializable
internal data class ChatSummary(
    val id: String,
    val title: String,
    val cwd: String,
    val preview: String? = null,
    val updatedAt: String? = null,
    val model: String? = null,
    val project: String? = null,
    val projectPath: String? = null,
    val main: Boolean? = null,
    val order: Long? = null,
    val source: String? = null,
    val agentId: String? = null,
) {
    val time: Instant? get() = updatedAt?.let { runCatching { Instant.parse(it) }.getOrNull() }
    val displayTitle: String get() = title.ifBlank { "Без названия" }
    val workspacePath: String get() = projectPath?.takeIf(String::isNotBlank) ?: cwd
    val workspaceId: String get() = workspaceKey(workspacePath).ifBlank { project.orEmpty() }
}

internal fun workspaceKey(path: String): String = path.trim().replace('\\', '/').trimEnd('/')
    .ifEmpty { if (path.startsWith('/')) "/" else "" }

internal fun workspaceName(path: String): String = workspaceKey(path).substringAfterLast('/')
    .ifBlank { if (path.isBlank()) "Без проекта" else "Корневая папка" }

internal data class ChatProject(
    val id: String, val name: String, val path: String, val chats: List<ChatSummary>,
)

internal fun workspaceGroupingKey(id: String): String =
    if (id.length >= 2 && id[1] == ':' && id[0].isLetter()) id.lowercase() else id

internal fun List<ChatSummary>.chatProjects(): List<ChatProject> =
    groupBy { workspaceGroupingKey(it.workspaceId) }.values
        .sortedBy { group -> group.mapNotNull { it.order }.minOrNull() ?: Long.MAX_VALUE }
        .map { group ->
            val first = group.first()
            val name = group.firstNotNullOfOrNull { it.project?.takeIf(String::isNotBlank) }
                ?: workspaceName(first.workspacePath)
            ChatProject(first.workspaceId, name, first.workspacePath, group)
        }

internal fun visibleChats(chats: List<ChatSummary>): List<ChatSummary> =
    chats.filter { it.id.isNotBlank() && it.main != false && it.source !in setOf("subagent", "test") }
        .distinctBy { it.id }.sortedByDescending { it.time }

@Serializable
private data class HistoryTool(
    val id: String, val name: String, val title: String? = null, val status: String? = null,
    val input: String? = null, val output: String? = null,
)

@Serializable
private data class HistoryImage(
    val data: String,
    val mimeType: String = "image/jpeg",
    val name: String? = null,
)

@Serializable
private data class HistoryMessage(
    val role: String, val text: String, val thinking: String? = null,
    val tools: List<HistoryTool> = emptyList(), val images: List<HistoryImage> = emptyList(),
)

@Serializable
private data class OpenChat(
    val sessionId: String, val cwd: String, val title: String? = null,
    val messages: List<HistoryMessage>, val truncated: Boolean = false,
    val readOnly: Boolean = false, val canTakeover: Boolean = false, val canFork: Boolean = false,
    val autoApprove: Boolean = false, val permissionMode: String? = null, val notice: String? = null,
    val seedQuote: String? = null,
)

internal data class ChatSnapshot(
    val sessionId: String, val cwd: String, val title: String?, val conversation: Conversation,
    val truncated: Boolean, val readOnly: Boolean = false, val canTakeover: Boolean = false, val canFork: Boolean = false,
    val autoApprove: Boolean = false, val permissionMode: String? = null, val notice: String? = null,
    val quota: AgentQuota? = null, val seedQuote: String? = null,
)

internal data class ChatOptionsSnapshot(
    val options: List<ConfigOption> = emptyList(),
    val subagentSettings: SubagentSettings? = null,
    val quota: AgentQuota? = null,
)

internal fun chatSnapshot(result: JsonObject): ChatSnapshot {
    val snapshot = result.decode<OpenChat>()
    if (snapshot.sessionId.isBlank()) throw RelayError("Агент не вернул идентификатор сессии")
    val items = buildList {
        snapshot.messages.forEachIndexed { msgIdx, message ->
            message.thinking?.takeIf(String::isNotEmpty)?.let { add(ChatItem.Text(it, "thinking")) }
            message.tools.forEach { tool ->
                val detail = listOfNotNull(tool.input, tool.output).filter(String::isNotBlank).joinToString("\n\n")
                add(ChatItem.Tool(tool.id, tool.title ?: tool.name, tool.status.orEmpty(), detail, tool.name))
            }
            val imgs = message.images.mapIndexedNotNull { imgIdx, img ->
                img.data.takeIf(String::isNotBlank)?.let {
                    ChatImage("hist:$msgIdx:$imgIdx:${it.hashCode()}", it, img.mimeType, img.name)
                }
            }
            if (message.text.isNotEmpty() || imgs.isNotEmpty()) add(ChatItem.Text(message.text, message.role, imgs))
        }
    }
    return ChatSnapshot(snapshot.sessionId, snapshot.cwd, snapshot.title, Conversation(items).withOptions(result),
        snapshot.truncated, snapshot.readOnly, snapshot.canTakeover, snapshot.canFork, snapshot.autoApprove,
        snapshot.permissionMode, snapshot.notice, parseAgentQuota(result["quota"]), snapshot.seedQuote)
}

internal fun buildPromptBlocks(text: String, attachments: List<PendingAttachment>): JsonArray = buildJsonArray {
    if (text.isNotBlank()) add(fields("type" to "text", "text" to text))
    attachments.forEach { item ->
        if (item.isImage && !item.base64Data.isNullOrBlank()) {
            add(buildJsonObject {
                put("type", "image")
                put("data", item.base64Data)
                put("mimeType", item.mimeType)
            })
        } else {
            add(buildJsonObject {
                put("type", "resource")
                put("resource", buildJsonObject {
                    put("uri", "file:///${item.name}")
                    put("name", item.name)
                    put("mimeType", item.mimeType)
                    item.textContent?.let { put("text", it) }
                    item.base64Data?.let { put("blob", it) }
                })
            })
        }
    }
}

internal class ChatsRepository(private val relay: Relay) {
    suspend fun connect(key: ChatAgentKey, receive: (Rpc.Call) -> Unit): AcpPeer =
        AcpPeer(relay.socket("/v1/acp/${segment(key.hostId)}/${segment(key.agentId)}"), receive)

    suspend fun list(peer: AcpPeer): List<ChatSummary> {
        val result = peer.request("x/chats/list")
        return visibleChats(result["chats"].decode<List<ChatSummary>>())
    }

    suspend fun options(peer: AcpPeer): ChatOptionsSnapshot {
        val result = peer.request("x/chats/options")
        val opts = configOptions(result["configOptions"])
        val sub = runCatching { result["subagentSettings"].takeUnless { it == null || it is JsonNull }?.decode<SubagentSettings>() }.getOrNull()
        return ChatOptionsSnapshot(opts, sub, parseAgentQuota(result["quota"]))
    }

    suspend fun open(peer: AcpPeer, id: String, apply: (ChatSnapshot) -> Unit) {
        peer.request("x/chats/open", fields("chatId" to id), timeout = 120_000, onResult = { apply(chatSnapshot(it)) })
    }

    suspend fun fork(peer: AcpPeer, id: String, apply: (ChatSnapshot) -> Unit) {
        peer.request("x/chats/fork", fields("chatId" to id), timeout = 120_000, onResult = { apply(chatSnapshot(it)) })
    }

    suspend fun branch(
        peer: AcpPeer,
        id: String,
        quote: String? = null,
        messageText: String? = null,
        messageRole: String? = null,
        apply: (ChatSnapshot) -> Unit,
    ) {
        peer.request("x/chats/branch", buildJsonObject {
            put("chatId", id)
            quote?.takeIf(String::isNotBlank)?.let { put("quote", it) }
            messageText?.takeIf(String::isNotBlank)?.let { put("messageText", it) }
            messageRole?.takeIf(String::isNotBlank)?.let { put("messageRole", it) }
        }, timeout = 120_000, onResult = { apply(chatSnapshot(it)) })
    }

    suspend fun takeover(peer: AcpPeer, id: String, apply: (ChatSnapshot) -> Unit) {
        peer.request("x/chats/takeover", fields("chatId" to id), timeout = 120_000, onResult = { apply(chatSnapshot(it)) })
    }

    suspend fun renameChat(peer: AcpPeer, chatId: String, title: String) {
        peer.request("x/chats/rename", fields("chatId" to chatId, "title" to title))
    }

    suspend fun renameProject(peer: AcpPeer, projectPath: String, title: String) {
        peer.request("x/projects/rename", fields("projectPath" to projectPath, "title" to title))
    }

    suspend fun create(peer: AcpPeer, cwd: String, model: String?, apply: (ChatSnapshot) -> Unit) {
        peer.request("x/chats/new", buildJsonObject {
            put("cwd", cwd)
            model?.let { put("model", it) }
        }, timeout = 120_000, onResult = { result ->
            apply(chatSnapshot(JsonObject(result + ("messages" to JsonArray(emptyList())))))
        })
    }

    suspend fun setAutoApprove(peer: AcpPeer, sessionId: String?, enabled: Boolean, all: Boolean = false) {
        peer.request("x/session/auto_approve", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
            put("enabled", enabled)
            put("all", all)
        })
    }

    suspend fun setPermissionMode(peer: AcpPeer, sessionId: String?, mode: String, all: Boolean = false) {
        peer.request("x/session/permission_mode", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
            put("mode", mode)
            put("all", all)
        })
    }

    suspend fun pendingPermissions(peer: AcpPeer, sessionId: String? = null): List<Approval> {
        val result = peer.request("x/permissions", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
        })
        return result["permissions"].items().mapNotNull { entry ->
            val obj = entry.obj()
            val permId = obj.str("id") ?: return@mapNotNull null
            val params = obj["params"].obj()
            val choices = params["options"].items().mapNotNull { item ->
                val opt = item.obj()
                val optionId = opt.str("optionId") ?: return@mapNotNull null
                Choice(optionId, opt.str("name") ?: optionId)
            }
            Approval(
                id = JsonPrimitive(permId),
                sessionId = obj.str("sessionId") ?: params.str("sessionId"),
                title = params["toolCall"].obj().str("title") ?: "Агент запрашивает разрешение",
                choices = choices,
            )
        }
    }

    suspend fun updateSubagents(peer: AcpPeer, enabled: Boolean, allowedModels: List<SubagentModelRef>): SubagentSettings {
        val result = peer.request("x/chats/subagents", buildJsonObject {
            put("enabled", enabled)
            put("allowedModels", buildJsonArray {
                allowedModels.forEach { ref ->
                    add(buildJsonObject {
                        put("provider", ref.provider)
                        put("model", ref.model)
                    })
                }
            })
        })
        return result.decode()
    }

    suspend fun prompt(
        peer: AcpPeer, id: String, text: String, attachments: List<PendingAttachment> = emptyList(),
        apply: (JsonObject) -> Unit,
    ) {
        peer.request("session/prompt", buildJsonObject {
            put("sessionId", id)
            put("prompt", buildPromptBlocks(text, attachments))
        }, timeout = 3_600_000, onResult = apply)
    }
}

/**
 * Every harness the host actually reports (chat or terminal-only such as ZCode).
 * The drawer uses this list so only harnesses installed on the computer are shown.
 */
internal fun List<Host>.allAgents(): List<ChatAgent> = flatMap { host ->
    host.agents.filter { validId(it.id) && (it.capabilities.chat || it.capabilities.exec) }
        .map { ChatAgent(host, it) }
}
