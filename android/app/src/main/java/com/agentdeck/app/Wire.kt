package com.agentdeck.app

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

internal val wireJson = Json { ignoreUnknownKeys = true }
internal fun JsonElement?.obj() = this as? JsonObject ?: JsonObject(emptyMap())
internal fun JsonElement?.items() = (this as? JsonArray).orEmpty()
internal fun JsonElement?.string() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
internal fun JsonObject.str(key: String) = get(key).string()
internal fun JsonObject.num(key: String) = (get(key) as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
internal fun JsonObject.flag(key: String) = (get(key) as? JsonPrimitive)?.booleanOrNull == true
internal fun parseJson(raw: String) = runCatching { wireJson.parseToJsonElement(raw) as? JsonObject }.getOrNull()
internal fun fields(vararg values: Pair<String, String>) = JsonObject(values.associate { it.first to JsonPrimitive(it.second) })
internal fun strings(values: List<String>) = JsonArray(values.map(::JsonPrimitive))

@Serializable internal data class User(
    val id: String,
    val email: String,
    val displayName: String = "",
    val role: String = "user",
) {
    val isAdmin: Boolean get() = role == "admin"
}

@Serializable internal data class AdminUserSummary(
    val id: String,
    val email: String,
    val displayName: String = "",
    val role: String = "user",
    val createdAt: String = "",
    val hostCount: Int = 0,
) {
    val isAdmin: Boolean get() = role == "admin"
}

@Serializable internal data class IssuedCredentials(
    val user: AdminUserSummary,
    val password: String,
)
@Serializable internal data class Login(val user: User, val accessToken: String, val refreshToken: String, val expiresIn: Long)
@Serializable internal data class Credentials(
    val origin: String, val user: User, val access: String, val refresh: String,
    val expiresAt: Long, val cookie: String? = null,
)
@Serializable internal data class Capabilities(
    val acp: Boolean = false, val webUi: Boolean = false, val chat: Boolean = false, val exec: Boolean = false,
)
@Serializable internal data class Agent(
    val id: String, val name: String, val kind: String, val status: String = "stopped",
    val builtin: Boolean = false, val capabilities: Capabilities = Capabilities(),
    val version: String? = null, val lastError: String? = null, val cwd: String? = null,
    val allowedWorkspaces: List<String>? = null, val command: String? = null, val args: List<String>? = null,
)
internal fun List<Agent>.agentOrNull(agentId: String): Agent? = firstOrNull { it.id == agentId }

@Serializable internal data class Host(
    val id: String, val name: String, val platform: String = "", val version: String = "",
    val online: Boolean = false, val agents: List<Agent> = emptyList(),
)
@Serializable internal data class SessionInfo(
    val sessionId: String, val cwd: String, val title: String? = null, val updatedAt: String? = null,
)
@Serializable internal data class Pairing(val code: String, val expiresAt: String, val hostCommandHint: String = "")
@Serializable internal data class TaskRecord(val id: String, val status: String, val prompt: String = "")
@Serializable internal data class WorkspaceBrowseEntry(val name: String, val path: String, val isDir: Boolean = true)
@Serializable internal data class WorkspaceBrowseResult(
    val path: String,
    val parent: String? = null,
    val entries: List<WorkspaceBrowseEntry> = emptyList(),
    val roots: List<String> = emptyList(),
    val drives: List<String> = emptyList(),
)
@Serializable internal data class GitSummary(
    val branch: String = "",
    val status: String = "",
    val diffStat: String = "",
    val diff: String = "",
    val truncated: Boolean = false,
    val clean: Boolean = true,
)
@Serializable internal data class HostLogs(val lines: List<String> = emptyList(), val path: String = "")
@Serializable internal data class RoomMember(
    val userId: String, val displayName: String = "", val email: String = "",
    val role: String = "member", val joinedAt: String = "",
)
@Serializable internal data class RoomSubordinate(val harness: String = "", val model: String? = null)
@Serializable internal data class RoomTeamActor(
    val id: String, val kind: String = "user", val label: String? = null,
    val userId: String? = null, val hostId: String? = null, val agentId: String? = null,
    val model: String? = null, val role: String? = null,
    val skills: List<String> = emptyList(),
)
@Serializable internal data class RoomTeam(
    val mode: String = "manual", val leader: String? = null,
    val members: List<RoomTeamActor>? = null,
    val experts: Map<String, String>? = null,
    val subordinates: List<JsonElement>? = null,
    val autoFallback: Boolean = false,
)
@Serializable internal data class Room(
    val id: String, val name: String, val projectPath: String = "",
    val ownerId: String = "", val hostId: String = "", val members: List<RoomMember> = emptyList(),
    val hostConsents: Map<String, String> = emptyMap(),
    val team: RoomTeam? = null, val createdAt: String = "",
)
@Serializable internal data class RoomInvitationView(
    val roomId: String,
    val roomName: String = "",
    val projectPath: String = "",
    val ownerId: String = "",
    val invitedBy: String = "",
    val invitedByName: String? = null,
    val createdAt: String = "",
    val expiresAt: String = "",
)
@Serializable internal data class RoomTeamCatalogAgent(
    val id: String,
    val name: String = "",
    val kind: String = "exec",
    val version: String? = null,
    val models: List<String> = emptyList(),
    val defaultModel: String? = null,
    val canExecute: Boolean = true,
)
@Serializable internal data class RoomTeamCatalogHost(
    val id: String,
    val name: String = "",
    val platform: String = "",
    val version: String = "",
    val online: Boolean = false,
    val consented: Boolean = true,
    val ownerId: String = "",
    val ownerName: String = "",
    val agents: List<RoomTeamCatalogAgent> = emptyList(),
)
@Serializable internal data class RoomTeamCatalogUser(
    val id: String,
    val displayName: String = "",
    val email: String = "",
    val role: String = "member",
    val hosts: List<RoomTeamCatalogHost> = emptyList(),
)
@Serializable internal data class RoomTeamCatalog(
    val roomId: String,
    val users: List<RoomTeamCatalogUser> = emptyList(),
)
@Serializable internal data class RoomTask(
    val id: String, val title: String = "", val prompt: String? = null, val status: String = "open",
    val assignee: String? = null, val assigneeName: String? = null, val outcome: String? = null,
    val model: String? = null, val parentId: String? = null,
    val attempts: Int? = null, val maxAttempts: Int? = null,
    val summary: String? = null, val artifact: String? = null,
    val createdAt: Long? = null,
)
@Serializable internal data class RoomKnowledgeEntry(
    val id: String = "",
    val path: String = "",
    val filename: String = "",
    val updatedAt: Long = 0L,
    val source: String = "system",
    val title: String? = null,
    val preview: String? = null,
    val bytes: Long? = null,
)
@Serializable internal data class RoomKnowledgeDocument(
    val filename: String,
    val path: String = "",
    val source: String = "system",
    val updatedAt: Long = 0L,
    val content: String = "",
    val bytes: Long = 0L,
    val title: String? = null,
)
@Serializable internal data class RoomMessage(
    val id: String,
    val authorId: String = "",
    val authorName: String = "",
    val authorRole: String? = null,
    val kind: String = "user",
    val text: String = "",
    val taskId: String? = null,
    val createdAt: Long = 0L,
)
@Serializable internal data class RoomEvent(
    val ts: Long = 0L,
    val type: String = "",
    val agent: String = "",
    val taskId: String? = null,
    val payload: JsonObject? = null,
)
@Serializable internal data class SubagentModelRef(val provider: String, val model: String, val label: String? = null)
@Serializable internal data class SubagentSettings(
    val enabled: Boolean = false,
    val allowedModels: List<SubagentModelRef> = emptyList(),
    val availableModels: List<SubagentModelRef> = emptyList(),
)

@Serializable internal data class ServerProfile(
    val url: String,
    val label: String = "",
    val pinnedCertSha256: String? = null,
)

internal data class PendingAttachment(
    val id: String,
    val name: String,
    val mimeType: String,
    val sizeBytes: Long,
    val isImage: Boolean,
    val base64Data: String? = null,
    val textContent: String? = null,
)

internal inline fun <reified T> JsonElement?.decode(): T =
    try {
        wireJson.decodeFromJsonElement<T>(this ?: JsonNull)
    } catch (e: IllegalArgumentException) {
        throw RelayError("Некорректный ответ сервера")
    }

internal open class RelayError(message: String, val status: Int = 0) : Exception(message)
internal fun Throwable.russian(): String = when (this) {
    is RelayError -> message.orEmpty()
    is java.net.SocketTimeoutException, is kotlinx.coroutines.TimeoutCancellationException -> "Сервер не ответил вовремя"
    is javax.net.ssl.SSLException -> "Не удалось проверить защищённое соединение с сервером"
    is java.io.IOException -> "Нет соединения с сервером"
    else -> "Не удалось выполнить операцию"
}

internal sealed interface Rpc {
    data class Call(val id: JsonPrimitive?, val method: String, val params: JsonObject) : Rpc
    data class Reply(val id: JsonPrimitive, val result: JsonElement?, val error: JsonObject?) : Rpc
}

internal fun parseRpc(raw: String): Rpc? {
    val frame = parseJson(raw) ?: return null
    if (frame.str("jsonrpc") != "2.0") return null
    val id = (frame["id"] as? JsonPrimitive)?.takeIf { it.isString || it.longOrNull != null }
    if ("id" in frame && id == null) return null
    if ("method" in frame) {
        val method = frame.str("method")?.takeIf { it.isNotBlank() } ?: return null
        if ("result" in frame || "error" in frame) return null
        return Rpc.Call(id, method, frame["params"].obj())
    }
    id ?: return null
    val error = frame["error"] as? JsonObject
    if ("error" in frame && (error?.num("code") == null || error.str("message") == null)) return null
    if (("result" in frame) == (error != null)) return null
    return Rpc.Reply(id, frame["result"], error)
}

internal fun rpcCall(method: String, params: JsonObject, id: Long? = null) = buildJsonObject {
    put("jsonrpc", "2.0")
    put("method", method)
    put("params", params)
    id?.let { put("id", it) }
}

internal fun rpcResult(id: JsonPrimitive, result: JsonObject) = buildJsonObject {
    put("jsonrpc", "2.0")
    put("id", id)
    put("result", result)
}

internal fun rpcUnsupported(id: JsonPrimitive) = buildJsonObject {
    put("jsonrpc", "2.0")
    put("id", id)
    put("error", buildJsonObject {
        put("code", -32601)
        put("message", "Method not supported")
    })
}
