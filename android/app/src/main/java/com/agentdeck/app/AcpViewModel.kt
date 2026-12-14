package com.agentdeck.app

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*

internal data class Approval(val id: JsonPrimitive, val sessionId: String?, val title: String, val choices: List<Choice>)
internal data class AcpState(
    val online: Boolean = false, val error: String? = null, val sessions: List<SessionInfo> = emptyList(),
    val session: SessionInfo? = null, val chat: Conversation = Conversation(), val prompting: Boolean = false,
    val busy: Boolean = false, val approvals: List<Approval> = emptyList(), val resumeSupported: Boolean? = null,
)

internal class AcpViewModel(
    private val container: AppContainer, private val hostId: String, private val agentId: String,
) : ViewModel() {
    private val relay = container.relay
    private val mutable = MutableStateFlow(AcpState())
    val state = mutable.asStateFlow()
    private var connection: AcpPeer? = null
    private var operation: Job? = null
    private var promptJob: Job? = null
    private var rebuilding = false

    init { viewModelScope.launch { reconnect() } }

    private suspend fun reconnect() {
        var backoff = 1000L
        while (currentCoroutineContext().isActive) {
            var peer: AcpPeer? = null
            try {
                peer = AcpPeer(relay.socket("/v1/acp/${segment(hostId)}/${segment(agentId)}"), ::receive)
                connection = peer
                coroutineScope {
                    val reader = async { peer.read() }
                    try {
                        val initialized = peer.initialize()
                        val sessionCapabilities = initialized["agentCapabilities"].obj()["sessionCapabilities"].obj()
                        val known = sessionCapabilities["resume"]
                        mutable.update { it.copy(resumeSupported = known?.let { capability -> capability !is JsonNull && capability != JsonPrimitive(false) }) }
                        val activeSession = mutable.value.session
                        mutable.update { it.copy(error = null) }
                        if (activeSession != null) readHistory(peer, activeSession)
                        backoff = 1000L
                        mutable.update { it.copy(online = true) }
                        if (activeSession == null) loadSessions(peer)
                        syncPermissions(peer)
                        reader.await()
                    } finally {
                        reader.cancel()
                    }
                }
                throw RelayError("Соединение с агентом закрыто")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                mutable.update { it.copy(online = false, error = "${e.russian()} · переподключение…") }
            } finally {
                connection = null
                peer?.close()
                mutable.update { it.copy(online = false, approvals = emptyList()) }
            }
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(60_000)
        }
    }

    private fun receive(call: Rpc.Call) {
        val sessionId = call.params.str("sessionId")
        when (call.method) {
            "session/update" -> if (sessionId != null && sessionId == mutable.value.session?.sessionId) {
                mutable.update { it.copy(chat = it.chat.update(call.params)) }
            }
            "session/request_permission" -> {
                val approval = call.approval() ?: return
                val id = approval.id
                if (mutable.value.approvals.none { it.id == id }) {
                    mutable.update { it.copy(approvals = it.approvals + approval) }
                    container.notifications.postPermission(id.content, approval.title, hostId, agentId, approval.sessionId)
                }
            }
            "x/permission/resolved" -> {
                val permId = call.params.str("id") ?: return
                container.notifications.cancelPermission(permId)
                mutable.update { it.copy(approvals = it.approvals.filterNot { item -> item.id.content == permId }) }
            }
            else -> call.id?.let { connection?.send(rpcUnsupported(it)) }
        }
    }

    private suspend fun syncPermissions(peer: AcpPeer) {
        val result = runCatching { peer.request("x/permissions") }.getOrNull() ?: return
        val remote = result["permissions"].items().mapNotNull { entry ->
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
        val liveIds = remote.map { it.id.content }.toSet()
        mutable.value.approvals.filter { it.id.content !in liveIds }.forEach {
            container.notifications.cancelPermission(it.id.content)
        }
        mutable.update { it.copy(approvals = remote) }
    }

    fun answer(approval: Approval, option: Choice?) {
        val peer = connection ?: return
        try {
            peer.send(approval.reply(option))
            container.notifications.cancelPermission(approval.id.content)
            mutable.update { it.copy(approvals = it.approvals.filterNot { item -> item.id == approval.id }) }
        } catch (e: Exception) {
            mutable.update { it.copy(error = e.russian()) }
        }
    }

    private suspend fun loadSessions(peer: AcpPeer) {
        try {
            val result = try {
                peer.request("x/sessions")
            } catch (e: RpcFailure) {
                if (e.rpcCode != -32601L) throw e
                peer.request("session/list")
            }
            mutable.update { it.copy(sessions = result["sessions"].items().mapNotNull { entry ->
                runCatching { entry.decode<SessionInfo>() }.getOrNull()
            }) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            mutable.update { it.copy(error = e.russian()) }
        }
    }

    private suspend fun readHistory(peer: AcpPeer, session: SessionInfo) {
        rebuilding = true
        try {
            peer.request("x/transcript", fields("sessionId" to session.sessionId), onResult = { result ->
                // Apply the snapshot on the reader before processing subsequent live frames.
                mutable.update { current ->
                    val restored = rebuildTranscript(result["entries"])
                    if (result["entries"].items().isEmpty()) current
                    else current.copy(chat = restored.copy(
                        options = restored.options.ifEmpty { current.chat.options },
                        stopReason = restored.stopReason ?: current.chat.stopReason,
                        usage = restored.usage ?: current.chat.usage,
                    ))
                }
            })
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            mutable.update { it.copy(error = "Не удалось восстановить историю. ${e.russian()}") }
        } finally {
            rebuilding = false
        }
    }

    fun refresh() = act { loadSessions(it) }

    fun create(cwd: String) = act { peer ->
        peer.request("session/new", buildJsonObject {
            put("cwd", cwd)
            put("mcpServers", JsonArray(emptyList()))
        }, onResult = { result ->
            val id = result.str("sessionId") ?: throw RelayError("Агент не вернул идентификатор сессии")
            mutable.update { it.copy(session = SessionInfo(id, cwd), chat = Conversation().withOptions(result)) }
        })
    }

    fun resume(session: SessionInfo) = act { peer ->
        mutable.update { it.copy(session = session, chat = Conversation()) }
        try {
            if (mutable.value.resumeSupported != false) {
                peer.request("session/resume", buildJsonObject {
                    put("sessionId", session.sessionId)
                    put("cwd", session.cwd)
                    put("mcpServers", JsonArray(emptyList()))
                }, onResult = { result -> mutable.update { it.copy(chat = it.chat.withOptions(result)) } })
            }
        } catch (e: RpcFailure) {
            if (e.rpcCode !in listOf(-32601L, -32602L, -32000L)) throw e
            mutable.update { it.copy(error = e.russian()) }
        } finally {
            if (currentCoroutineContext().isActive && connection === peer) readHistory(peer, session)
        }
    }

    fun backToSessions() {
        if (mutable.value.busy || rebuilding) return
        promptJob?.cancel()
        mutable.update { it.copy(session = null, chat = Conversation(), prompting = false) }
        refresh()
    }

    fun closeSession() = act { peer ->
        val sessionId = mutable.value.session?.sessionId ?: return@act
        peer.request("session/close", fields("sessionId" to sessionId))
        promptJob?.cancel()
        mutable.update { it.copy(session = null, chat = Conversation(), prompting = false) }
        loadSessions(peer)
    }

    fun setOption(option: ConfigOption, choice: Choice) = act { peer ->
        val sessionId = mutable.value.session?.sessionId ?: return@act
        peer.request("session/set_config_option",
            fields("sessionId" to sessionId, "configId" to option.id, "value" to choice.id),
            onResult = { result -> mutable.update { it.copy(chat = it.chat.withOptions(result)) } })
    }

    fun prompt(text: String): Boolean {
        val current = mutable.value
        val session = current.session ?: return false
        val peer = connection ?: return false
        if (!current.online || current.busy || current.prompting || text.isBlank()) return false
        mutable.update { it.copy(prompting = true, error = null,
            chat = it.chat.appendText(text, "user").copy(stopReason = null)) }
        promptJob = viewModelScope.launch {
            try {
                peer.request("session/prompt", buildJsonObject {
                    put("sessionId", session.sessionId)
                    put("prompt", JsonArray(listOf(fields("type" to "text", "text" to text))))
                }, timeout = 60 * 60 * 1000L, onResult = { result ->
                    mutable.update { it.copy(chat = it.chat.completed(result)) }
                    container.notifications.post("Ответ агента готов", session.title ?: agentId)
                })
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                mutable.update { it.copy(error = e.russian()) }
            } finally {
                mutable.update { it.copy(prompting = false) }
            }
        }
        return true
    }

    fun cancelPrompt() {
        val id = mutable.value.session?.sessionId ?: return
        val peer = connection ?: return
        try {
            peer.send(rpcCall("session/cancel", fields("sessionId" to id)))
        } catch (e: Exception) {
            mutable.update { it.copy(error = e.russian()) }
        }
    }

    private fun act(block: suspend (AcpPeer) -> Unit) {
        val peer = connection ?: return
        if (!mutable.value.online || operation?.isActive == true) return
        mutable.update { it.copy(busy = true, error = null) }
        operation = viewModelScope.launch {
            try {
                block(peer)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                mutable.update { it.copy(error = e.russian()) }
            } finally {
                mutable.update { it.copy(busy = false) }
            }
        }
    }
}
