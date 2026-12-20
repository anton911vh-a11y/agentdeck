package com.agentdeck.app

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*

internal data class ChatRoom(
    val chatId: String,
    val title: String,
    val cwd: String,
    val sessionId: String? = null,
    val truncated: Boolean = false,
    val readOnly: Boolean = false,
    val canTakeover: Boolean = false,
    val canFork: Boolean = false,
    val autoApprove: Boolean = false,
    val permissionMode: String? = null,
    val notice: String? = null,
    val model: String? = null,
)

internal fun normalizePermissionModeId(raw: String?): String? = when (raw) {
    "plan", "read-only" -> "plan"
    "ask_all", "ask", "default" -> "ask_all"
    "ask_major", "acceptEdits", "accept-edits" -> "ask_major"
    "project", "workspace-write" -> "project"
    "full", "danger-full-access", "bypassPermissions" -> "full"
    else -> null
}

private fun permissionModeFrom(options: List<ConfigOption>, explicit: String?, autoApprove: Boolean): String? =
    normalizePermissionModeId(options.firstOrNull { it.id == "permission_mode" }?.current)
        ?: normalizePermissionModeId(explicit)
        ?: if (autoApprove) "full" else null

internal data class ContextNote(
    val id: String = java.util.UUID.randomUUID().toString(),
    val text: String,
    val role: String? = null,
)

internal data class ChatsState(
    val hosts: List<Host> = emptyList(),
    val agents: List<ChatAgent> = emptyList(),
    val selected: ChatAgentKey? = null,
    val directoryReady: Boolean = false,
    val chats: List<ChatSummary>? = null,
    val room: ChatRoom? = null,
    val conversation: Conversation = Conversation(),
    val contextNotes: List<ContextNote> = emptyList(),
    val knownModels: List<Choice> = emptyList(),
    val defaultOptions: List<ConfigOption> = emptyList(),
    val subagentSettings: SubagentSettings? = null,
    val quota: AgentQuota? = null,
    val gitSummary: GitSummary? = null,
    val gitBusy: Boolean = false,
    val gitError: String? = null,
    val online: Boolean = false,
    val reconnecting: Boolean = false,
    val busy: Boolean = false,
    val prompting: Boolean = false,
    val stopping: Boolean = false,
    val error: String? = null,
    val approvals: List<Approval> = emptyList(),
    val minimizedApprovals: Set<String> = emptySet(),
    val focusedApprovalId: String? = null,
) {
    val agent: ChatAgent? get() = agents.firstOrNull { it.key == selected }
    val activeHost: Host? get() = agent?.host ?: hosts.firstOrNull { it.id == selected?.hostId } ?: hosts.firstOrNull()
}

@OptIn(ExperimentalCoroutinesApi::class)
internal class ChatsViewModel(
    private val container: AppContainer,
    private val session: Credentials,
    private val directory: HostsViewModel,
) : ViewModel() {
    private val repository = ChatsRepository(container.relay)
    private val mutable = MutableStateFlow(ChatsState())
    val state = mutable.asStateFlow()
    val directoryError = directory.offline
    private var preferred: ChatAgentKey? = null
    private val preferenceWrites = MutableStateFlow<ChatAgentKey?>(null)
    private val target = MutableStateFlow<ChatAgentKey?>(null)
    private var link: Link? = null
    private var pendingNav: NotificationTarget? = null
    private val knownModels = mutableMapOf<ChatAgentKey, List<Choice>>()
    private val cachedOptions = mutableMapOf<ChatAgentKey, List<ConfigOption>>()
    private val cachedQuotas = mutableMapOf<ChatAgentKey, AgentQuota>()

    private class Link(val peer: AcpPeer, val scope: CoroutineScope) {
        var action: Job? = null
        var prompt: Job? = null
    }

    init {
        viewModelScope.launch {
            val saved = try {
                container.selectedChatAgent(session)
            } catch (e: java.io.IOException) {
                null
            }
            if (preferred == null) preferred = saved
            directory.hosts.filterNotNull().collect { hosts -> syncDirectory(hosts, hosts.chatAgents()) }
        }
        viewModelScope.launch {
            preferenceWrites.filterNotNull().collect { key ->
                try {
                    container.saveChatAgent(session, key)
                } catch (_: java.io.IOException) {
                    // The selection remains usable for the current launch.
                }
            }
        }
        viewModelScope.launch {
            target.collectLatest { key -> if (key != null) reconnect(key) }
        }
    }

    private fun syncDirectory(hosts: List<Host>, agents: List<ChatAgent>) {
        mutable.update { it.copy(hosts = hosts, agents = agents, directoryReady = true) }
        val selection = preferred?.takeIf { key -> agents.any { it.key == key } }
            ?: agents.firstOrNull { it.key == target.value }?.key
            ?: (agents.firstOrNull { it.host.online } ?: agents.firstOrNull())?.key
        if (preferred == null && selection != null) select(selection)
        else switchTo(selection)
    }

    fun select(key: ChatAgentKey) {
        preferred = key
        preferenceWrites.value = key
        if (mutable.value.agents.any { it.key == key }) switchTo(key)
    }

    fun chooseAgent(key: ChatAgentKey) {
        backToList()
        select(key)
    }

    fun chooseHost(hostId: String) {
        val currentAgentId = mutable.value.selected?.agentId
        val hostAgents = mutable.value.agents.filter { it.host.id == hostId }
        val next = hostAgents.firstOrNull { it.agent.id == currentAgentId } ?: hostAgents.firstOrNull() ?: return
        chooseAgent(next.key)
    }

    private fun switchTo(key: ChatAgentKey?) {
        if (target.value == key) return
        link = null
        DeckKeepAliveService.setRunning(container.context, false)
        mutable.update {
            ChatsState(
                hosts = it.hosts,
                agents = it.agents,
                selected = key,
                directoryReady = it.directoryReady,
                knownModels = knownModels[key].orEmpty(),
                defaultOptions = cachedOptions[key].orEmpty(),
                quota = cachedQuotas[key],
            )
        }
        target.value = key
    }

    private suspend fun reconnect(key: ChatAgentKey) {
        var delayMs = 1_000L
        while (currentCoroutineContext().isActive) {
            var peer: AcpPeer? = null
            try {
                lateinit var active: Link
                peer = repository.connect(key) { call -> if (link === active) receive(active, call) }
                coroutineScope {
                    active = Link(peer, this)
                    link = active
                    val reader = async { active.peer.read() }
                    try {
                        active.peer.initialize()
                        delayMs = 1_000L
                        mutable.update { it.copy(online = true, reconnecting = false, error = null) }
                        loadCurrent(active)
                        reader.await()
                        throw RelayError("Соединение с агентом закрыто")
                    } finally {
                        if (link === active) {
                            link = null
                            DeckKeepAliveService.setRunning(container.context, false)
                            mutable.update {
                                it.copy(
                                    online = false, busy = false, prompting = false, stopping = false,
                                    approvals = emptyList(), minimizedApprovals = emptySet(), focusedApprovalId = null,
                                )
                            }
                        }
                        reader.cancel()
                    }
                }
            } catch (e: CancellationException) {
                if (e !is TimeoutCancellationException || !currentCoroutineContext().isActive) throw e
                reconnectError(key, e)
            } catch (e: Exception) {
                reconnectError(key, e)
            } finally {
                peer?.close()
            }
            delay(delayMs)
            delayMs = (delayMs * 2).coerceAtMost(30_000L)
        }
    }

    private fun reconnectError(key: ChatAgentKey, e: Exception) {
        if (target.value == key) mutable.update {
            it.copy(reconnecting = true, error = "${e.russian()} · переподключение…")
        }
    }

    private fun loadCurrent(active: Link) = act(active) {
        val room = mutable.value.room
        if (room == null) {
            loadList(active)
            loadOptionsSilently(active)
        } else {
            openRoom(active, room)
        }
        syncPermissions(active)
        applyPendingNavigation(active)
    }

    private suspend fun syncPermissions(active: Link) {
        val remote = runCatching { repository.pendingPermissions(active.peer) }.getOrNull() ?: return
        if (link !== active) return
        val liveIds = remote.map { it.id.content }.toSet()
        mutable.value.approvals
            .filter { it.id.content !in liveIds }
            .forEach { container.notifications.cancelPermission(it.id.content) }
        mutable.update { state ->
            val nextMinimized = state.minimizedApprovals.intersect(liveIds)
            val nextFocused = state.focusedApprovalId?.takeIf { it in liveIds }
            state.copy(
                approvals = remote,
                minimizedApprovals = nextMinimized,
                focusedApprovalId = nextFocused,
            )
        }
    }

    fun onAppResumed() {
        val active = link ?: return
        if (!mutable.value.online) return
        active.scope.launch { syncPermissions(active) }
    }

    fun handleNotificationTap(target: NotificationTarget) {
        pendingNav = target
        mutable.update { state ->
            state.copy(
                minimizedApprovals = if (target.approvalId != null) state.minimizedApprovals - target.approvalId else emptySet(),
                focusedApprovalId = target.approvalId ?: state.approvals.firstOrNull()?.id?.content,
            )
        }
        val targetKey = if (!target.hostId.isNullOrBlank() && !target.agentId.isNullOrBlank()) {
            ChatAgentKey(target.hostId, target.agentId)
        } else null
        if (targetKey != null && targetKey != mutable.value.selected) {
            select(targetKey)
            return
        }
        val active = link
        if (active != null && mutable.value.online) {
            active.scope.launch {
                syncPermissions(active)
                applyPendingNavigation(active)
            }
        }
    }

    private suspend fun applyPendingNavigation(active: Link) {
        val nav = pendingNav ?: return
        if (link !== active) return
        val targetKey = if (!nav.hostId.isNullOrBlank() && !nav.agentId.isNullOrBlank()) {
            ChatAgentKey(nav.hostId, nav.agentId)
        } else null
        if (targetKey != null && targetKey != mutable.value.selected) return
        pendingNav = null
        val targetSession = nav.sessionId
        if (!targetSession.isNullOrBlank() && mutable.value.room?.sessionId != targetSession) {
            val summary = mutable.value.chats?.firstOrNull { it.id == targetSession }
            val room = if (summary != null) {
                ChatRoom(summary.id, summary.displayTitle, summary.cwd, model = summary.model)
            } else {
                ChatRoom(targetSession, "Чат", "")
            }
            mutable.update { it.copy(room = room, conversation = Conversation(), gitSummary = null, gitError = null) }
            runCatching { openRoom(active, room) }
        }
        mutable.update { state ->
            val match = nav.approvalId
                ?: state.approvals.firstOrNull { it.sessionId == targetSession }?.id?.content
                ?: state.approvals.firstOrNull()?.id?.content
            state.copy(
                minimizedApprovals = if (match != null) state.minimizedApprovals - match else emptySet(),
                focusedApprovalId = match,
            )
        }
    }

    private suspend fun loadOptionsSilently(active: Link) {
        val snap = runCatching { repository.options(active.peer) }.getOrNull() ?: return
        if (link !== active) return
        val key = mutable.value.selected
        val models = snap.options.firstOrNull { it.isModel }?.choices.orEmpty()
        if (key != null) {
            if (models.isNotEmpty()) knownModels[key] = models
            if (snap.options.isNotEmpty()) cachedOptions[key] = snap.options
            if (snap.quota != null) cachedQuotas[key] = snap.quota
        }
        mutable.update {
            val merged = mergeConfigOptions(it.conversation.options, snap.options.ifEmpty { it.defaultOptions })
            val detectedMode = it.room?.permissionMode ?: permissionModeFrom(merged, null, it.room?.autoApprove == true)
            it.copy(
                knownModels = models.ifEmpty { it.knownModels },
                defaultOptions = snap.options.ifEmpty { it.defaultOptions },
                subagentSettings = snap.subagentSettings ?: it.subagentSettings,
                quota = snap.quota ?: it.quota,
                room = it.room?.copy(
                    permissionMode = detectedMode,
                    autoApprove = detectedMode == "full" || it.room.autoApprove,
                ),
            )
        }
    }

    private suspend fun loadList(active: Link) {
        val chats = repository.list(active.peer)
        if (link === active) mutable.update { it.copy(chats = chats) }
    }

    fun refresh() {
        directory.refresh()
        link?.let(::loadCurrent)
    }

    fun open(chat: ChatSummary) {
        val active = readyLink() ?: return
        val room = ChatRoom(chat.id, chat.displayTitle, chat.cwd, model = chat.model)
        mutable.update { it.copy(room = room, conversation = Conversation(), contextNotes = emptyList(), gitSummary = null, gitError = null) }
        act(active) { openRoom(active, room) }
    }

    private suspend fun openRoom(active: Link, room: ChatRoom) {
        mutable.update { it.copy(room = room.copy(sessionId = null)) }
        repository.open(active.peer, room.chatId) { snapshot ->
            if (mutable.value.room?.chatId == room.chatId) applySnapshot(active, room, snapshot)
        }
        loadOptionsSilently(active)
        syncPermissions(active)
    }

    fun forkCurrentChat() {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        act(active) {
            repository.fork(active.peer, room.chatId) { snapshot ->
                applySnapshot(active, room.copy(chatId = snapshot.sessionId), snapshot)
            }
        }
    }

    fun branchCurrentChat(quote: String? = null, messageText: String? = null, messageRole: String? = null) {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val targetChatId = room.sessionId ?: room.chatId
        val cleanQuote = quote?.trim()?.takeIf(String::isNotEmpty)?.take(1500)
        act(active) {
            repository.branch(active.peer, targetChatId, cleanQuote, messageText, messageRole) { snapshot ->
                applySnapshot(active, room.copy(chatId = snapshot.sessionId), snapshot)
                val seed = snapshot.seedQuote?.trim()?.takeIf(String::isNotEmpty) ?: cleanQuote
                mutable.update { state ->
                    state.copy(
                        contextNotes = if (seed != null) listOf(ContextNote(text = seed, role = messageRole)) else emptyList(),
                    )
                }
            }
        }
    }

    fun addContextNote(rawText: String, role: String? = null) {
        val clean = rawText.trim().take(1500)
        if (clean.isEmpty()) return
        mutable.update { state ->
            if (state.contextNotes.any { it.text == clean }) return@update state
            state.copy(contextNotes = (state.contextNotes + ContextNote(text = clean, role = role)).takeLast(6))
        }
    }

    fun removeContextNote(id: String) {
        mutable.update { state -> state.copy(contextNotes = state.contextNotes.filterNot { it.id == id }) }
    }

    fun clearContextNotes() {
        mutable.update { state -> state.copy(contextNotes = emptyList()) }
    }

    fun takeoverCurrentChat() {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        act(active) {
            repository.takeover(active.peer, room.chatId) { snapshot ->
                applySnapshot(active, room.copy(chatId = snapshot.sessionId), snapshot)
            }
        }
    }

    fun renameChat(chatId: String, title: String) {
        val active = readyLink() ?: return
        val clean = title.trim()
        act(active) {
            repository.renameChat(active.peer, chatId, clean)
            mutable.update { state ->
                val updatedRoom = state.room?.let { room ->
                    if (room.chatId == chatId || room.sessionId == chatId) {
                        room.copy(title = clean.ifBlank { room.title })
                    } else room
                }
                val updatedChats = state.chats?.map { chat ->
                    if (chat.id == chatId) chat.copy(title = clean.ifBlank { chat.title }) else chat
                }
                state.copy(room = updatedRoom, chats = updatedChats)
            }
            loadList(active)
        }
    }

    fun renameProject(projectPath: String, title: String) {
        val active = readyLink() ?: return
        val clean = title.trim()
        val key = workspaceGroupingKey(workspaceKey(projectPath))
        act(active) {
            repository.renameProject(active.peer, projectPath, clean)
            mutable.update { state ->
                val updatedChats = state.chats?.map { chat ->
                    if (workspaceGroupingKey(chat.workspaceId) == key) {
                        chat.copy(project = clean.ifBlank { null })
                    } else chat
                }
                state.copy(chats = updatedChats)
            }
            loadList(active)
        }
    }

    fun create(agent: ChatAgentKey, cwd: String, model: String?) {
        if (agent != target.value || cwd.isBlank()) return
        val active = readyLink() ?: return
        act(active) {
            repository.create(active.peer, cwd, model) { snapshot ->
                applySnapshot(active, ChatRoom(snapshot.sessionId, "Новый чат", cwd, model = model), snapshot)
            }
            val room = mutable.value.room ?: return@act
            val option = mutable.value.conversation.options.firstOrNull { it.isModel }
            val choice = option?.choices?.firstOrNull { it.id == model && it.id != option.current }
            if (!room.readOnly && option != null && choice != null && room.sessionId != null) {
                updateOption(active, room.sessionId, option, choice)
            }
        }
    }

    private fun applySnapshot(active: Link, room: ChatRoom, snapshot: ChatSnapshot) {
        if (link !== active) return
        mutable.update {
            val choices = snapshot.conversation.options.firstOrNull { it.isModel }?.choices.orEmpty()
            if (choices.isNotEmpty()) it.selected?.let { key -> knownModels[key] = choices }
            if (snapshot.conversation.options.isNotEmpty()) it.selected?.let { key -> cachedOptions[key] = snapshot.conversation.options }
            if (snapshot.quota != null) it.selected?.let { key -> cachedQuotas[key] = snapshot.quota }
            val mergedOpts = mergeConfigOptions(snapshot.conversation.options, cachedOptions[it.selected].orEmpty())
            val detectedMode = permissionModeFrom(mergedOpts, snapshot.permissionMode, snapshot.autoApprove)
            it.copy(
                knownModels = knownModels[it.selected].orEmpty(),
                defaultOptions = cachedOptions[it.selected].orEmpty(),
                quota = snapshot.quota ?: it.quota,
                room = room.copy(
                    sessionId = snapshot.sessionId,
                    title = snapshot.title?.takeIf(String::isNotBlank) ?: room.title,
                    cwd = snapshot.cwd,
                    truncated = snapshot.truncated,
                    readOnly = snapshot.readOnly,
                    canTakeover = snapshot.canTakeover,
                    canFork = snapshot.canFork,
                    autoApprove = snapshot.autoApprove || detectedMode == "full",
                    permissionMode = detectedMode,
                    notice = snapshot.notice,
                ),
                conversation = snapshot.conversation,
            )
        }
    }

    fun backToList() {
        val currentRoom = mutable.value.room ?: return
        val active = link
        val sid = currentRoom.sessionId
        val wasPrompting = mutable.value.prompting
        active?.action?.cancel()
        active?.prompt?.cancel()
        if (sid != null && active != null && mutable.value.online && !wasPrompting) {
            send(active, rpcCall("session/close", fields("sessionId" to sid)))
        }
        DeckKeepAliveService.setRunning(container.context, false)
        mutable.update {
            it.copy(
                room = null, conversation = Conversation(), contextNotes = emptyList(), busy = false, prompting = false,
                stopping = false, error = null, gitSummary = null, gitError = null,
            )
        }
        if (active != null && mutable.value.online) act(active) { loadList(active) }
    }

    fun prompt(text: String, attachments: List<PendingAttachment> = emptyList()): Boolean {
        val active = readyLink() ?: return false
        val room = mutable.value.room ?: return false
        val id = room.sessionId ?: return false
        val notes = mutable.value.contextNotes
        if (room.readOnly || (text.isBlank() && attachments.isEmpty() && notes.isEmpty())) return false
        val composedPromptText = buildString {
            if (notes.isNotEmpty()) {
                notes.forEachIndexed { idx, note ->
                    if (idx > 0) append("\n\n")
                    val header = if (notes.size > 1) "Выделенный фрагмент #${idx + 1}:" else "Выделенный фрагмент:"
                    append(header).append("\n")
                    note.text.lines().forEach { line -> append("> ").append(line).append("\n") }
                }
                if (text.isNotBlank()) append("\n")
            }
            append(text.trim())
        }.trim()
        val chatImages = attachments.mapNotNull { item ->
            if (item.isImage && !item.base64Data.isNullOrBlank()) {
                ChatImage(item.id, item.base64Data, item.mimeType, item.name)
            } else null
        }
        val nonImageAttachments = attachments.filterNot { it.isImage && !it.base64Data.isNullOrBlank() }
        val displayUserText = buildString {
            if (composedPromptText.isNotBlank()) append(composedPromptText)
            if (nonImageAttachments.isNotEmpty()) {
                if (isNotEmpty()) append("\n")
                append(nonImageAttachments.joinToString(" ") { "[Файл: ${it.name}]" })
            }
        }
        mutable.update {
            it.copy(
                prompting = true, error = null, contextNotes = emptyList(),
                conversation = it.conversation.appendText(displayUserText, "user", images = chatImages).copy(stopReason = null),
            )
        }
        DeckKeepAliveService.setRunning(container.context, true, "${mutable.value.agent?.appName ?: "Агент"}: ${room.title}")
        active.prompt = active.scope.launch {
            try {
                repository.prompt(active.peer, id, composedPromptText, attachments) { result ->
                    if (link === active && mutable.value.room?.sessionId == id) {
                        val sel = mutable.value.selected
                        val stop = result.str("stopReason")
                        val errDetail = result.str("error")
                        val nextQuota = parseAgentQuota(result["quota"])
                        if (nextQuota != null && sel != null) cachedQuotas[sel] = nextQuota
                        mutable.update {
                            it.copy(
                                conversation = it.conversation.completed(result),
                                quota = nextQuota ?: it.quota,
                                error = if (stop == "error") (errDetail ?: it.error) else it.error,
                            )
                        }
                        if (stop == "error") {
                            val isLimit = nextQuota?.exhausted == true || errDetail?.contains("лимит", ignoreCase = true) == true
                            val notifTitle = if (isLimit) "Лимит агента исчерпан" else "Ошибка агента"
                            container.notifications.post(notifTitle, errDetail ?: room.title, sel?.hostId, sel?.agentId, id)
                        } else {
                            container.notifications.post("Ответ агента готов", room.title, sel?.hostId, sel?.agentId, id)
                        }
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (link === active) mutable.update { it.copy(error = e.russian()) }
            } finally {
                if (link === active && mutable.value.room?.sessionId == id) {
                    mutable.update { it.copy(prompting = false, stopping = false) }
                    DeckKeepAliveService.setRunning(container.context, false)
                    if (mutable.value.online) active.scope.launch { loadOptionsSilently(active) }
                }
            }
        }
        return true
    }

    fun stop() {
        val active = link ?: return
        val current = mutable.value
        val id = current.room?.sessionId ?: return
        if (!current.prompting || current.stopping) return
        if (send(active, rpcCall("session/cancel", fields("sessionId" to id)))) {
            mutable.update { it.copy(stopping = true) }
        }
    }

    fun setOption(option: ConfigOption, choice: Choice) {
        if (option.id == "permission_mode") {
            setPermissionMode(normalizePermissionModeId(choice.id) ?: choice.id)
            return
        }
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val id = room.sessionId ?: return
        if (!room.readOnly && option.current != choice.id) {
            act(active) {
                updateOption(active, id, option, choice)
            }
        }
    }

    fun setPermissionMode(mode: String) {
        val normalized = normalizePermissionModeId(mode) ?: return
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val activeOptions = mergeConfigOptions(mutable.value.conversation.options, mutable.value.defaultOptions)
        val permOpt = activeOptions.firstOrNull { it.id == "permission_mode" }
        act(active) {
            var hostTooOld = false
            try {
                repository.setPermissionMode(active.peer, room.sessionId, normalized, all = true)
            } catch (e: RelayError) {
                if (e.message?.contains("Method not found", ignoreCase = true) == true) hostTooOld = true
                else throw e
            }
            if (permOpt != null && room.sessionId != null) {
                val targetChoice = permOpt.choices.firstOrNull { normalizePermissionModeId(it.id) == normalized }
                    ?: Choice(normalized, normalized)
                try {
                    updateOption(active, room.sessionId, permOpt, targetChoice)
                    hostTooOld = false
                } catch (e: RelayError) {
                    if (!hostTooOld) throw e
                }
            }
            if (hostTooOld) {
                throw RelayError("Обновите и перезапустите agentdeck-host на компьютере, чтобы заработало управление правами")
            }
            mutable.update { state ->
                val updatedDefault = state.defaultOptions.map { opt ->
                    if (opt.id == "permission_mode") opt.copy(current = normalized) else opt
                }
                val updatedConvOpts = state.conversation.options.map { opt ->
                    if (opt.id == "permission_mode") opt.copy(current = normalized) else opt
                }
                state.selected?.let { key -> cachedOptions[key] = updatedDefault }
                state.copy(
                    defaultOptions = updatedDefault,
                    conversation = state.conversation.copy(options = updatedConvOpts),
                    room = state.room?.copy(permissionMode = normalized, autoApprove = normalized == "full"),
                )
            }
        }
    }

    fun toggleAutoApprove(enabled: Boolean) {
        setPermissionMode(if (enabled) "full" else "ask_all")
    }

    fun setAutoContinue(enabled: Boolean) {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val id = room.sessionId ?: return
        act(active) {
            active.peer.request("x/chats/auto_continue", buildJsonObject {
                put("enabled", enabled)
                put("sessionId", id)
                put("cwd", room.cwd)
            })
            loadOptionsSilently(active)
        }
    }

    fun cancelAutoContinue() {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val id = room.sessionId ?: return
        act(active) {
            active.peer.request("x/chats/auto_continue", buildJsonObject {
                put("action", "cancel")
                put("sessionId", id)
            })
            loadOptionsSilently(active)
        }
    }

    fun resumeAutoContinueNow() {
        val active = readyLink() ?: return
        val room = mutable.value.room ?: return
        val id = room.sessionId ?: return
        act(active) {
            active.peer.request("x/chats/auto_continue", buildJsonObject {
                put("action", "resume")
                put("sessionId", id)
                put("cwd", room.cwd)
            }, timeout = 120_000)
            loadOptionsSilently(active)
        }
    }

    fun updateSubagents(enabled: Boolean, allowedModels: List<SubagentModelRef>) {
        val active = readyLink() ?: return
        act(active) {
            val updated = repository.updateSubagents(active.peer, enabled, allowedModels)
            mutable.update { it.copy(subagentSettings = updated) }
            loadOptionsSilently(active)
        }
    }

    fun loadGitSummary() {
        val hostId = mutable.value.selected?.hostId ?: return
        val cwd = mutable.value.room?.cwd ?: return
        if (mutable.value.gitBusy) return
        mutable.update { it.copy(gitBusy = true, gitError = null) }
        viewModelScope.launch {
            try {
                val summary = container.relay.request("POST", "/v1/hosts/${segment(hostId)}/git", fields("cwd" to cwd))
                    .decode<GitSummary>()
                mutable.update { it.copy(gitSummary = summary, gitBusy = false) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                mutable.update { it.copy(gitError = e.russian(), gitBusy = false) }
            }
        }
    }

    fun clearGitSummary() {
        mutable.update { it.copy(gitSummary = null, gitError = null) }
    }

    private suspend fun updateOption(active: Link, id: String, option: ConfigOption, choice: Choice) {
        active.peer.request("session/set_config_option",
            fields("sessionId" to id, "configId" to option.id, "value" to choice.id),
            onResult = { result ->
                if (link === active && mutable.value.room?.sessionId == id) {
                    mutable.update { state ->
                        val nextConv = state.conversation.withOptions(result)
                        val mode = permissionModeFrom(nextConv.options, state.room?.permissionMode, state.room?.autoApprove == true)
                        state.copy(
                            conversation = nextConv,
                            room = state.room?.copy(permissionMode = mode, autoApprove = mode == "full"),
                        )
                    }
                }
            })
    }

    private fun receive(active: Link, call: Rpc.Call) {
        val current = mutable.value
        val id = call.params.str("sessionId")
        when (call.method) {
            "session/update" -> if (id != null && id == current.room?.sessionId) {
                val upd = call.params["update"].obj()
                val kind = upd.str("sessionUpdate")
                if (kind == "quota_update") {
                    parseAgentQuota(upd["quota"])?.let { q ->
                        current.selected?.let { key -> cachedQuotas[key] = q }
                        mutable.update { it.copy(quota = q) }
                    }
                } else if (kind != "user_message_chunk" || !current.prompting) {
                    mutable.update { state ->
                        val nextConv = state.conversation.update(call.params)
                        val mode = permissionModeFrom(nextConv.options, state.room?.permissionMode, state.room?.autoApprove == true)
                        state.copy(
                            conversation = nextConv,
                            room = state.room?.copy(permissionMode = mode, autoApprove = mode == "full"),
                        )
                    }
                }
            }
            "session/request_permission" -> {
                val approval = call.approval() ?: return
                val permId = approval.id.content
                if (current.approvals.any { it.id == approval.id }) return
                mutable.update { state ->
                    state.copy(
                        approvals = state.approvals + approval,
                        minimizedApprovals = state.minimizedApprovals - permId,
                    )
                }
                container.notifications.postPermission(
                    approvalId = permId,
                    title = approval.title,
                    hostId = current.selected?.hostId,
                    agentId = current.selected?.agentId,
                    sessionId = approval.sessionId,
                )
            }
            "x/permission/resolved" -> {
                val permId = call.params.str("id") ?: return
                container.notifications.cancelPermission(permId)
                mutable.update { state ->
                    state.copy(
                        approvals = state.approvals.filterNot { item -> item.id.content == permId },
                        minimizedApprovals = state.minimizedApprovals - permId,
                        focusedApprovalId = state.focusedApprovalId?.takeUnless { it == permId },
                    )
                }
            }
            else -> call.id?.let { send(active, rpcUnsupported(it)) }
        }
    }

    fun minimizeApproval(approval: Approval) {
        val permId = approval.id.content
        mutable.update { state ->
            state.copy(
                minimizedApprovals = state.minimizedApprovals + permId,
                focusedApprovalId = state.focusedApprovalId?.takeUnless { it == permId },
            )
        }
    }

    fun reopenApproval(approval: Approval) {
        val permId = approval.id.content
        mutable.update { state ->
            state.copy(
                minimizedApprovals = state.minimizedApprovals - permId,
                focusedApprovalId = permId,
            )
        }
    }

    fun answer(approval: Approval, choice: Choice?) {
        val active = link ?: return
        if (approval !in mutable.value.approvals) return
        if (send(active, approval.reply(choice))) {
            container.notifications.cancelPermission(approval.id.content)
            removeApproval(approval)
        }
    }

    fun answerAndAllowProject(approval: Approval) {
        val active = link ?: return
        val allowOnce = approval.choices.firstOrNull {
            it.id.contains("once", ignoreCase = true) || it.label.contains("один", ignoreCase = true)
        } ?: approval.choices.firstOrNull {
            !it.id.contains("always", ignoreCase = true) && !it.id.contains("reject", ignoreCase = true) && !it.id.contains("cancel", ignoreCase = true)
        } ?: approval.choices.firstOrNull {
            !it.id.contains("reject", ignoreCase = true) && !it.id.contains("cancel", ignoreCase = true)
        }
        answer(approval, allowOnce)
        val sid = approval.sessionId ?: mutable.value.room?.sessionId
        active.scope.launch {
            runCatching { repository.setPermissionMode(active.peer, sid, "project", all = false) }
                .onFailure { err ->
                    if (err is RelayError && err.message?.contains("Method not found", ignoreCase = true) == true) {
                        mutable.update { it.copy(error = "Обновите и перезапустите agentdeck-host на компьютере, чтобы заработал режим проекта") }
                    }
                }
            mutable.update { state -> state.copy(room = state.room?.copy(permissionMode = "project", autoApprove = false)) }
        }
    }

    fun answerAndAllowAll(approval: Approval) {
        val active = link ?: return
        val allowAlways = approval.choices.firstOrNull {
            it.id.contains("always", ignoreCase = true) || it.label.contains("всегда", ignoreCase = true) || it.label.contains("полностью", ignoreCase = true)
        } ?: approval.choices.firstOrNull {
            !it.id.contains("reject", ignoreCase = true) && !it.id.contains("cancel", ignoreCase = true)
        }
        answer(approval, allowAlways)
        val sid = approval.sessionId ?: mutable.value.room?.sessionId
        active.scope.launch {
            runCatching { repository.setPermissionMode(active.peer, sid, "full", all = false) }
                .recoverCatching { repository.setAutoApprove(active.peer, sid, enabled = true, all = false) }
                .onFailure { err ->
                    if (err is RelayError && err.message?.contains("Method not found", ignoreCase = true) == true) {
                        mutable.update { it.copy(error = "Обновите и перезапустите agentdeck-host на компьютере, чтобы заработал авто-режим") }
                    }
                }
            mutable.update { state -> state.copy(room = state.room?.copy(permissionMode = "full", autoApprove = true)) }
        }
    }

    private fun removeApproval(approval: Approval) {
        val permId = approval.id.content
        mutable.update { state ->
            state.copy(
                approvals = state.approvals.filterNot { item -> item == approval },
                minimizedApprovals = state.minimizedApprovals - permId,
                focusedApprovalId = state.focusedApprovalId?.takeUnless { it == permId },
            )
        }
    }

    private fun send(active: Link, frame: JsonObject): Boolean = try {
        active.peer.send(frame)
        true
    } catch (e: RelayError) {
        mutable.update { it.copy(error = e.russian()) }
        false
    }

    private fun readyLink(): Link? = link?.takeIf {
        val current = mutable.value
        current.online && !current.busy && !current.prompting
    }

    private fun act(active: Link, block: suspend () -> Unit) {
        if (readyLink() !== active) return
        mutable.update { it.copy(busy = true, error = null) }
        active.scope.launch(start = CoroutineStart.LAZY) {
            val job = currentCoroutineContext().job
            try {
                block()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (link === active) mutable.update { it.copy(error = e.russian()) }
            } finally {
                if (link === active && active.action === job) mutable.update { it.copy(busy = false) }
            }
        }.also { job ->
            active.action = job
            job.start()
        }
    }
}

internal fun Rpc.Call.approval(): Approval? {
    val requestId = id ?: return null
    val choices = params["options"].items().mapNotNull { item ->
        val entry = item.obj()
        val optionId = entry.str("optionId") ?: return@mapNotNull null
        Choice(optionId, entry.str("name") ?: optionId)
    }
    return Approval(
        requestId,
        params.str("sessionId"),
        params["toolCall"].obj().str("title") ?: "Агент запрашивает разрешение",
        choices,
    )
}

internal fun Approval.reply(choice: Choice?) = rpcResult(id, buildJsonObject {
    put(
        "outcome",
        if (choice == null) fields("outcome" to "cancelled")
        else fields("outcome" to "selected", "optionId" to choice.id),
    )
})