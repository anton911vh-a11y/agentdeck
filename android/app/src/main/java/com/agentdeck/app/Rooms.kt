package com.agentdeck.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Send
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal fun topLevelRoomTasks(tasks: List<RoomTask>): List<RoomTask> =
    tasks.filter { it.parentId.isNullOrBlank() }

internal data class RoomsState(
    val rooms: List<Room>? = null,
    val invitations: List<RoomInvitationView> = emptyList(),
    val error: String? = null,
)

internal data class RoomDetailState(
    val room: Room? = null,
    val tasks: List<RoomTask> = emptyList(),
    val knowledge: List<RoomKnowledgeEntry> = emptyList(),
    val messages: List<RoomMessage> = emptyList(),
    val events: List<RoomEvent> = emptyList(),
    val catalog: RoomTeamCatalog? = null,
    val loading: Boolean = true,
    val error: String? = null,
    val spaceError: String? = null,
)

internal class RoomsViewModel(private val relay: Relay) : ActionViewModel() {
    private val mutable = MutableStateFlow(RoomsState())
    val state = mutable.asStateFlow()

    private val browseMutable = MutableStateFlow<WorkspaceBrowseResult?>(null)
    val browse = browseMutable.asStateFlow()

    private val detailMutable = MutableStateFlow<RoomDetailState?>(null)
    val detail = detailMutable.asStateFlow()

    private val hostsMutable = MutableStateFlow<List<Host>>(emptyList())
    val hosts = hostsMutable.asStateFlow()

    private val knowledgeDocMutable = MutableStateFlow<RoomKnowledgeDocument?>(null)
    val knowledgeDoc = knowledgeDocMutable.asStateFlow()

    private val knowledgeDocErrorMutable = MutableStateFlow<String?>(null)
    val knowledgeDocError = knowledgeDocErrorMutable.asStateFlow()

    private val knowledgeDocLoadingMutable = MutableStateFlow(false)
    val knowledgeDocLoading = knowledgeDocLoadingMutable.asStateFlow()

    private val hostsLoading = MutableStateFlow(false)
    private var streamJob: Job? = null
    private var refreshJob: Job? = null

    init {
        reload()
    }

    override fun onCleared() {
        stopStream()
        super.onCleared()
    }

    private fun stopStream() {
        streamJob?.cancel()
        streamJob = null
        refreshJob?.cancel()
        refreshJob = null
    }

    private fun startStream(roomId: String) {
        stopStream()
        streamJob = viewModelScope.launch {
            var backoff = 1_500L
            while (isActive && detailMutable.value?.room?.id == roomId) {
                val feed = try {
                    relay.socket("/v1/rooms/${segment(roomId)}/stream")
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    delay(backoff)
                    backoff = (backoff * 2).coerceAtMost(15_000L)
                    continue
                }
                backoff = 1_500L
                try {
                    for (frame in feed.frames) {
                        val parsed = parseJson(frame) ?: continue
                        val type = parsed.str("type").orEmpty()
                        if (type.isNotBlank() && type != "connected") {
                            scheduleRefresh(roomId)
                        }
                    }
                } catch (e: CancellationException) {
                    feed.close()
                    throw e
                } catch (_: Exception) {
                } finally {
                    feed.close()
                }
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
    }

    private fun scheduleRefresh(roomId: String) {
        refreshJob?.cancel()
        refreshJob = viewModelScope.launch {
            delay(250L)
            if (detailMutable.value?.room?.id == roomId) loadDetail(roomId)
        }
    }

    fun reload() {
        viewModelScope.launch { loadRooms() }
    }

    private suspend fun loadRooms() {
        try {
            val res = relay.request("GET", "/v1/rooms")
            val rooms = res["rooms"].items().mapNotNull { runCatching { it.decode<Room>() }.getOrNull() }
            val invitations = runCatching {
                relay.request("GET", "/v1/rooms/invitations")["invitations"].items()
                    .mapNotNull { runCatching { it.decode<RoomInvitationView>() }.getOrNull() }
            }.getOrDefault(emptyList())
            mutable.value = RoomsState(rooms = rooms, invitations = invitations)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            mutable.value = RoomsState(
                rooms = mutable.value.rooms ?: emptyList(),
                invitations = mutable.value.invitations,
                error = e.russian(),
            )
        }
    }

    val adminUsers = MutableStateFlow<List<AdminUserSummary>>(emptyList())
    val adminUsersLoading = MutableStateFlow(false)
    val adminUsersError = MutableStateFlow<String?>(null)

    fun loadAdminUsers() {
        if (adminUsersLoading.value) return
        adminUsersLoading.value = true
        adminUsersError.value = null
        viewModelScope.launch {
            try {
                adminUsers.value = relay.request("GET", "/v1/admin/users")["users"].decode<List<AdminUserSummary>>()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                adminUsersError.value = e.russian()
            } finally {
                adminUsersLoading.value = false
            }
        }
    }

    fun loadHosts() {
        if (hostsLoading.value) return
        hostsLoading.value = true
        viewModelScope.launch {
            try {
                hostsMutable.value = relay.request("GET", "/v1/hosts")["hosts"].decode<List<Host>>().filter { validId(it.id) }
            } catch (_: Exception) {
            } finally {
                hostsLoading.value = false
            }
        }
    }

    fun browseWorkspaces(hostId: String, path: String? = null) {
        if (hostId.isBlank()) return
        viewModelScope.launch {
            try {
                browseMutable.value = relay.request(
                    "POST", "/v1/hosts/${segment(hostId)}/workspaces/browse",
                    path?.takeIf { it.isNotBlank() }?.let { fields("path" to it) } ?: JsonObject(emptyMap()),
                ).decode()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                browseMutable.value = null
            }
        }
    }

    fun clearBrowse() { browseMutable.value = null }

    fun create(name: String, projectPath: String, hostId: String, onDone: (Room) -> Unit) = launchAction {
        val body = buildJsonObject {
            put("name", name.trim())
            put("projectPath", projectPath.trim())
            if (hostId.isNotBlank()) put("hostIds", strings(listOf(hostId)))
        }
        val room = relay.request("POST", "/v1/rooms", body)["room"].decode<Room>()
        loadRooms()
        onDone(room)
    }

    fun updateRoom(roomId: String, name: String, projectPath: String) = launchAction {
        relay.request(
            "PATCH",
            "/v1/rooms/${segment(roomId)}",
            fields("name" to name.trim(), "projectPath" to projectPath.trim()),
        )
        loadRooms()
        if (detailMutable.value?.room?.id == roomId) loadDetail(roomId)
    }

    fun delete(roomId: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}")
        if (detailMutable.value?.room?.id == roomId) {
            stopStream()
            detailMutable.value = null
        }
        loadRooms()
    }

    fun leave(roomId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/leave")
        if (detailMutable.value?.room?.id == roomId) {
            stopStream()
            detailMutable.value = null
        }
        loadRooms()
    }

    fun joinInvitation(roomId: String) = launchAction {
        val room = relay.request("POST", "/v1/rooms/${segment(roomId)}/join")["room"].decode<Room>()
        loadRooms()
        open(room.id)
    }

    fun declineInvitation(roomId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/invitations/decline")
        loadRooms()
    }

    fun open(roomId: String) {
        stopStream()
        detailMutable.value = RoomDetailState(room = null, loading = true)
        viewModelScope.launch {
            loadDetail(roomId)
            if (detailMutable.value?.room?.id == roomId) startStream(roomId)
        }
    }

    fun close() {
        stopStream()
        detailMutable.value = null
    }

    fun refreshDetail(roomId: String) {
        viewModelScope.launch { loadDetail(roomId) }
    }

    private suspend fun loadDetail(roomId: String) {
        try {
            val room = relay.request("GET", "/v1/rooms/${segment(roomId)}")["room"].decode<Room>()
            val current = detailMutable.value
            val nextBase = if (current == null || current.room?.id != roomId) {
                RoomDetailState(room = room, loading = true)
            } else {
                current.copy(room = room)
            }
            detailMutable.value = nextBase

            val errors = mutableListOf<String>()
            val catalog = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/catalog")["catalog"].decode<RoomTeamCatalog>()
            }.getOrNull()
            val tasks = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/tasks")["tasks"].items().mapNotNull {
                    runCatching { it.decode<RoomTask>() }.getOrNull()
                }
            }.onFailure { if (it !is CancellationException) errors += it.russian() }.getOrDefault(nextBase.tasks)
            val knowledge = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/knowledge")["entries"].items().mapNotNull {
                    runCatching { it.decode<RoomKnowledgeEntry>() }.getOrNull()
                }
            }.onFailure { if (it !is CancellationException) errors += it.russian() }.getOrDefault(nextBase.knowledge)
            val messages = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/messages?limit=100")["messages"].items().mapNotNull {
                    runCatching { it.decode<RoomMessage>() }.getOrNull()
                }
            }.getOrDefault(nextBase.messages)
            val events = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/events?limit=100")["events"].items().mapNotNull {
                    runCatching { it.decode<RoomEvent>() }.getOrNull()
                }
            }.getOrDefault(nextBase.events)

            val latest = detailMutable.value
            if (latest == null || latest.room?.id != roomId) return
            detailMutable.value = latest.copy(
                room = room,
                tasks = tasks,
                knowledge = knowledge,
                messages = messages,
                events = events,
                catalog = catalog ?: latest.catalog,
                loading = false,
                error = null,
                spaceError = errors.firstOrNull(),
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            detailMutable.value = RoomDetailState(room = null, loading = false, error = e.russian())
        }
    }

    fun invite(roomId: String, userId: String, onDone: () -> Unit) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/members", fields("userId" to userId.trim()))
        onDone()
        loadDetail(roomId)
    }

    fun setMemberRole(roomId: String, userId: String, role: String) = launchAction {
        relay.request("PATCH", "/v1/rooms/${segment(roomId)}/members/${segment(userId)}", fields("role" to role))
        loadDetail(roomId)
    }

    fun removeMember(roomId: String, userId: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}/members/${segment(userId)}")
        loadDetail(roomId)
    }

    fun enableHost(roomId: String, hostId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/hosts/${segment(hostId)}/enable")
        loadDetail(roomId)
    }

    fun disableHost(roomId: String, hostId: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}/hosts/${segment(hostId)}/enable")
        loadDetail(roomId)
    }

    fun saveTeam(roomId: String, mode: String, leader: String?, members: List<RoomTeamActor>, onDone: () -> Unit) = launchAction {
        val body = buildJsonObject {
            put("mode", mode)
            if (!leader.isNullOrBlank()) put("leader", leader)
            put("autoFallback", false)
            put("members", buildJsonArray {
                members.forEach { actor ->
                    add(buildJsonObject {
                        put("id", actor.id)
                        put("kind", actor.kind)
                        actor.userId?.let { put("userId", it) }
                        actor.hostId?.let { put("hostId", it) }
                        actor.agentId?.let { put("agentId", it) }
                        actor.model?.let { put("model", it) }
                        actor.role?.let { put("role", it) }
                        if (actor.skills.isNotEmpty()) put("skills", strings(actor.skills))
                    })
                }
            })
        }
        relay.request("POST", "/v1/rooms/${segment(roomId)}/team", body)
        onDone()
        loadDetail(roomId)
    }

    fun sendMessage(roomId: String, text: String, triggerLeader: Boolean, onDone: () -> Unit) = launchAction {
        val body = buildJsonObject {
            put("text", text.trim())
            if (triggerLeader) put("triggerLeader", true)
        }
        relay.request("POST", "/v1/rooms/${segment(roomId)}/messages", body)
        onDone()
        loadDetail(roomId)
    }

    fun createTask(roomId: String, title: String, prompt: String, assignee: String?, dispatch: Boolean, onDone: () -> Unit) = launchAction {
        val body = buildJsonObject {
            put("title", title.trim())
            if (prompt.isNotBlank()) put("prompt", prompt.trim())
            if (!assignee.isNullOrBlank()) put("assignee", assignee)
            put("dispatch", dispatch)
        }
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks", body)
        onDone()
        loadDetail(roomId)
    }

    fun claimTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/claim", JsonObject(emptyMap()))
        loadDetail(roomId)
    }

    fun finishTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/finish", fields("outcome" to "done"))
        loadDetail(roomId)
    }

    fun cancelTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/cancel", JsonObject(emptyMap()))
        loadDetail(roomId)
    }

    fun retryTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/retry", JsonObject(emptyMap()))
        loadDetail(roomId)
    }

    fun dispatchTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/dispatch", JsonObject(emptyMap()))
        loadDetail(roomId)
    }

    fun openKnowledge(roomId: String, filename: String) {
        knowledgeDocMutable.value = null
        knowledgeDocErrorMutable.value = null
        knowledgeDocLoadingMutable.value = true
        viewModelScope.launch {
            try {
                knowledgeDocMutable.value = relay.request(
                    "GET",
                    "/v1/rooms/${segment(roomId)}/knowledge/${segment(filename)}",
                )["document"].decode<RoomKnowledgeDocument>()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                knowledgeDocErrorMutable.value = e.russian()
            } finally {
                knowledgeDocLoadingMutable.value = false
            }
        }
    }

    fun closeKnowledge() {
        knowledgeDocMutable.value = null
        knowledgeDocErrorMutable.value = null
        knowledgeDocLoadingMutable.value = false
    }

    fun publishKnowledge(roomId: String, title: String, content: String, onDone: () -> Unit) = launchAction {
        val body = buildJsonObject {
            if (title.isNotBlank()) put("title", title.trim())
            put("content", content)
        }
        relay.request("POST", "/v1/rooms/${segment(roomId)}/knowledge", body)
        onDone()
        loadDetail(roomId)
    }

    fun deleteKnowledge(roomId: String, filename: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}/knowledge/${segment(filename)}")
        if (knowledgeDocMutable.value?.filename == filename) closeKnowledge()
        loadDetail(roomId)
    }
}

private fun formatRoomTime(epochMs: Long): String {
    if (epochMs <= 0L) return ""
    return runCatching {
        SimpleDateFormat("d MMM, HH:mm", Locale("ru")).format(Date(epochMs))
    }.getOrDefault("")
}

private fun roomRoleOf(room: Room, userId: String): String =
    if (room.ownerId == userId) "owner" else room.members.firstOrNull { it.userId == userId }?.role ?: "member"

private fun canManageRoom(room: Room, userId: String): Boolean {
    val role = roomRoleOf(room, userId)
    return role == "owner" || role == "admin"
}

@Composable
internal fun RoomsScreen(vm: RoomsViewModel, ownerId: String, isServerAdmin: Boolean = false, openDrawer: () -> Unit) {
    val state = vm.state.observe()
    val detail = vm.detail.observe()
    val action = vm.action.observe()
    val hosts = vm.hosts.observe()
    val browse = vm.browse.observe()
    var creating by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<Room?>(null) }
    var deleting by remember { mutableStateOf<Room?>(null) }
    var leaving by remember { mutableStateOf<Room?>(null) }

    LaunchedEffect(Unit) {
        vm.reload()
        vm.loadHosts()
    }

    val active = detail?.room
    val title = active?.name ?: "Комнаты"
    Frame(title, back = if (active != null) ({ vm.close() }) else null, openDrawer = if (active == null) openDrawer else null, actions = {
        if (active != null) {
            IconButton(onClick = { vm.refreshDetail(active.id) }, enabled = detail?.loading != true) {
                Icon(Icons.Default.Refresh, "Обновить комнату")
            }
        } else {
            IconButton(onClick = vm::reload) { Icon(Icons.Default.Refresh, "Обновить комнаты") }
        }
    }) {
        if (active != null) {
            RoomDetailContent(vm, active, detail, action.busy, action.error, ownerId, isServerAdmin, onEdit = { editing = active })
        } else {
            ErrorText(state.error ?: action.error)
            LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                item {
                    Button(onClick = { creating = true; vm.loadHosts() }, enabled = !action.busy) { Text("Создать комнату") }
                    if (state.rooms == null && state.error == null) Busy()
                }
                if (state.invitations.isNotEmpty()) {
                    item {
                        Text("Входящие приглашения", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 6.dp))
                    }
                    items(state.invitations, key = { "inv-${it.roomId}" }) { inv ->
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(inv.roomName, style = MaterialTheme.typography.titleMedium)
                                Text("Пригласил: ${inv.invitedByName ?: inv.invitedBy}",
                                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                Text(inv.projectPath, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Button(onClick = { vm.joinInvitation(inv.roomId) }, enabled = !action.busy) { Text("Присоединиться") }
                                    TextButton(onClick = { vm.declineInvitation(inv.roomId) }, enabled = !action.busy) { Text("Отклонить") }
                                }
                            }
                        }
                    }
                }
                if (state.rooms?.isEmpty() == true) {
                    item {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            "Комнат пока нет. Создайте комнату — это общее пространство проекта для участников и их агентов.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                items(state.rooms.orEmpty(), key = { it.id }) { room ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(room.name, style = MaterialTheme.typography.titleLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text(
                                listOf(
                                    pluralRu(room.members.size, "участник", "участника", "участников"),
                                    room.team?.mode?.let { modeLabel(it) } ?: "Ручной",
                                ).joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(room.projectPath, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                                maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(onClick = { vm.open(room.id) }) { Text("Открыть") }
                                if (canManageRoom(room, ownerId)) {
                                    TextButton(onClick = { editing = room }, enabled = !action.busy) { Text("Настройки") }
                                }
                                if (room.ownerId == ownerId) {
                                    TextButton(onClick = { deleting = room }, enabled = !action.busy) { Text("Удалить") }
                                } else {
                                    TextButton(onClick = { leaving = room }, enabled = !action.busy) { Text("Покинуть") }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (creating) {
        CreateRoomDialog(vm, hosts, browse, action.busy, action.error ?: state.error) { creating = false }
    }
    editing?.let { room ->
        var name by remember(room.id) { mutableStateOf(room.name) }
        var projectPath by remember(room.id) { mutableStateOf(room.projectPath) }
        AlertDialog(
            onDismissRequest = { editing = null },
            title = { Text("Настройки комнаты") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field(name, { name = it }, "Название")
                    Field(projectPath, { projectPath = it }, "Папка проекта")
                }
            },
            confirmButton = {
                TextButton(enabled = name.isNotBlank() && projectPath.isNotBlank() && !action.busy, onClick = {
                    vm.updateRoom(room.id, name, projectPath); editing = null
                }) { Text("Сохранить") }
            },
            dismissButton = { TextButton(onClick = { editing = null }) { Text("Отмена") } },
        )
    }
    deleting?.let { room ->
        Confirm("Удалить комнату «${room.name}»?", "Удалить", { deleting = null }) {
            vm.delete(room.id); deleting = null
        }
    }
    leaving?.let { room ->
        Confirm("Покинуть комнату «${room.name}»?", "Покинуть", { leaving = null }) {
            vm.leave(room.id); leaving = null
        }
    }
}

@Composable
private fun CreateRoomDialog(
    vm: RoomsViewModel, hosts: List<Host>, browse: WorkspaceBrowseResult?, busy: Boolean, error: String?, dismiss: () -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var projectPath by remember { mutableStateOf("") }
    var hostId by remember(hosts) { mutableStateOf(hosts.firstOrNull { it.online }?.id ?: hosts.firstOrNull()?.id ?: "") }
    var browsing by remember { mutableStateOf(false) }
    val onlineHosts = hosts.filter { it.online }

    LaunchedEffect(hostId, hosts.size) {
        if (hostId.isNotBlank()) vm.browseWorkspaces(hostId, null)
    }

    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Создать комнату") },
        text = {
            Column(Modifier.fillMaxWidth().heightIn(max = 480.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                ErrorText(error)
                Field(name, { name = it }, "Название")
                if (onlineHosts.isNotEmpty()) {
                    Text("Компьютер (ведущий)", style = MaterialTheme.typography.labelMedium)
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        onlineHosts.forEach { host ->
                            FilterChip(selected = host.id == hostId, onClick = { if (host.id != hostId) { hostId = host.id; vm.clearBrowse() } },
                                label = { Text(host.name) })
                        }
                    }
                } else {
                    Text("Нет компьютеров в сети — путь к папке можно указать вручную.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Field(projectPath, { projectPath = it }, "Папка проекта (путь)")
                if (onlineHosts.isNotEmpty()) {
                    if (!browsing) {
                        Button(onClick = { browsing = true; vm.browseWorkspaces(hostId, projectPath.takeIf { it.isNotBlank() }) },
                            enabled = hostId.isNotBlank()) { Text("Выбрать папку на компьютере…") }
                    } else {
                        Text("Папка на компьютере", style = MaterialTheme.typography.labelMedium)
                        val current = browse
                        if (current == null) {
                            Text("Загружаем список папок…", style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                            TextButton(onClick = { vm.browseWorkspaces(hostId, null) }) { Text("Повторить") }
                        } else {
                            Text(current.path, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace,
                                maxLines = 2, overflow = TextOverflow.Ellipsis)
                            if (current.drives.isNotEmpty()) {
                                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    current.drives.forEach { drive ->
                                        AssistChip(onClick = { vm.browseWorkspaces(hostId, drive) }, label = { Text(drive) })
                                    }
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                current.parent?.let { parent ->
                                    TextButton(onClick = { vm.browseWorkspaces(hostId, parent) }) { Text("↑ Наверх") }
                                }
                                TextButton(onClick = { vm.browseWorkspaces(hostId, current.path) }) { Text("↻") }
                            }
                            current.entries.forEach { entry ->
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    TextButton(onClick = { vm.browseWorkspaces(hostId, entry.path) }, modifier = Modifier.weight(1f)) {
                                        Text("📁 ${entry.name}", maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    TextButton(onClick = { projectPath = entry.path }) { Text("Выбрать") }
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Button(onClick = { projectPath = current.path; browsing = false }) { Text("Выбрать эту папку") }
                                TextButton(onClick = { browsing = false }) { Text("Отмена") }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = name.isNotBlank() && projectPath.isNotBlank() && !busy,
                onClick = { vm.create(name, projectPath, hostId) { dismiss() } },
            ) { Text("Создать") }
        },
        dismissButton = { TextButton(onClick = dismiss, enabled = !busy) { Text("Отмена") } },
    )
}

@Composable
private fun RoomDetailContent(
    vm: RoomsViewModel,
    room: Room,
    detail: RoomDetailState?,
    busy: Boolean,
    actionError: String?,
    ownerId: String,
    isServerAdmin: Boolean,
    onEdit: () -> Unit,
) {
    val context = LocalContext.current
    val isOwner = room.ownerId == ownerId
    val canManage = canManageRoom(room, ownerId)
    val d = detail
    val hosts = vm.hosts.observe()
    val kbDoc = vm.knowledgeDoc.observe()
    val kbDocError = vm.knowledgeDocError.observe()
    val kbDocLoading = vm.knowledgeDocLoading.observe()

    var tabIndex by remember(room.id) { mutableIntStateOf(0) }
    var taskFilter by remember(room.id) { mutableStateOf("all") }
    var msgDraft by remember(room.id) { mutableStateOf("") }
    var msgTriggerLeader by remember(room.id) { mutableStateOf(false) }

    var inviteOpen by remember { mutableStateOf(false) }
    var taskOpen by remember { mutableStateOf(false) }
    var teamOpen by remember { mutableStateOf(false) }
    var kbCreateOpen by remember { mutableStateOf(false) }
    var kbViewerOpen by remember { mutableStateOf(false) }

    val tabs = listOf(
        "Чат (${d?.messages?.size ?: 0})",
        "Выполнения (${d?.tasks?.size ?: 0})",
        "Команда (${room.members.size})",
        "Знания (${d?.knowledge?.size ?: 0})",
        "События (${d?.events?.size ?: 0})",
    )

    Column(Modifier.fillMaxWidth().fillMaxHeight()) {
        if (d?.loading == true && d.room == null) Busy()
        ErrorText(actionError ?: d?.error ?: d?.spaceError)

        ScrollableTabRow(selectedTabIndex = tabIndex, edgePadding = 0.dp) {
            tabs.forEachIndexed { idx, label ->
                Tab(selected = tabIndex == idx, onClick = { tabIndex = idx }, text = { Text(label, maxLines = 1) })
            }
        }
        Spacer(Modifier.height(8.dp))

        when (tabIndex) {
            0 -> {
                // Chat-first room feed with inline execution status and bottom composer
                Column(Modifier.weight(1f).fillMaxWidth()) {
                    val messages = d?.messages.orEmpty()
                    val allTasks = d?.tasks.orEmpty()
                    val taskById = remember(allTasks) { allTasks.associateBy { it.id } }
                    val shownTaskIds = remember(messages, taskById) {
                        messages.mapNotNull { it.taskId }.filter { taskById.containsKey(it) }.toSet()
                    }
                    val activeTasks = allTasks.filter { it.parentId.isNullOrBlank() && it.status == "in_progress" && it.id !in shownTaskIds }
                    val agentChips = remember(room.team) {
                        room.team?.members.orEmpty()
                            .filter { it.kind == "agent" && !it.agentId.isNullOrBlank() }
                            .mapNotNull { it.agentId }
                            .distinct()
                    }
                    LazyColumn(Modifier.weight(1f).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (messages.isEmpty()) {
                            item {
                                Text(
                                    "Пишите команды прямо в чат: используйте @лидер или имя агента (например @codex) — работа запустится без создания задач вручную.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(vertical = 12.dp),
                                )
                            }
                        }
                        items(messages, key = { it.id }) { msg ->
                            val linkedTask = msg.taskId?.let { taskById[it] }
                            Card(Modifier.fillMaxWidth()) {
                                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text(msg.authorName.ifBlank { msg.authorId }, style = MaterialTheme.typography.labelLarge)
                                        if (msg.kind == "agent") {
                                            AssistChip(onClick = {}, label = { Text("Агент") })
                                        } else if (msg.kind == "system") {
                                            Text("система", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                        Spacer(Modifier.weight(1f))
                                        Text(formatRoomTime(msg.createdAt), style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                    MarkdownMessage(msg.text)
                                    if (linkedTask != null) {
                                        val children = allTasks.filter { it.parentId == linkedTask.id }
                                        val progress = if (children.isNotEmpty()) " (${children.count { it.status == "done" }}/${children.size} шаг.)" else ""
                                        Surface(
                                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                                            shape = MaterialTheme.shapes.small,
                                            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                                        ) {
                                            Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                                    Text(
                                                        "${taskStatusLabel(linkedTask.status)}$progress",
                                                        style = MaterialTheme.typography.labelMedium,
                                                        color = if (linkedTask.status == "error") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                                                        modifier = Modifier.weight(1f),
                                                    )
                                                    if (canManage && linkedTask.status == "in_progress") {
                                                        TextButton(onClick = { vm.cancelTask(room.id, linkedTask.id) }, enabled = !busy) { Text("Остановить") }
                                                    } else if (canManage && (linkedTask.status == "error" || linkedTask.status == "cancelled")) {
                                                        TextButton(onClick = { vm.retryTask(room.id, linkedTask.id) }, enabled = !busy) { Text("Повторить") }
                                                    }
                                                }
                                                if (!linkedTask.summary.isNullOrBlank()) {
                                                    Text(linkedTask.summary.take(240), style = MaterialTheme.typography.bodySmall,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                                                }
                                            }
                                        }
                                    } else if (msg.taskId?.isNotBlank() == true) {
                                        Text("Выполнение: ${msg.taskId}", style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.primary)
                                    }
                                }
                            }
                        }
                        if (activeTasks.isNotEmpty()) {
                            item {
                                Text("Выполняется сейчас", style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 6.dp))
                            }
                            items(activeTasks, key = { "active-${it.id}" }) { task ->
                                val children = allTasks.filter { it.parentId == task.id }
                                val progress = if (children.isNotEmpty()) " (${children.count { it.status == "done" }}/${children.size} шаг.)" else ""
                                Card(Modifier.fillMaxWidth()) {
                                    Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                        Column(Modifier.weight(1f)) {
                                            Text(task.title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            Text("${taskStatusLabel(task.status)}$progress", style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.primary)
                                        }
                                        if (canManage) {
                                            TextButton(onClick = { vm.cancelTask(room.id, task.id) }, enabled = !busy) { Text("Стоп") }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    if (canManage) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            FilterChip(
                                selected = msgTriggerLeader,
                                onClick = { msgTriggerLeader = !msgTriggerLeader },
                                label = { Text(if (msgTriggerLeader) "Команда агентам" else "Сообщение") },
                            )
                            AssistChip(
                                onClick = {
                                    val prefix = "@лидер "
                                    if (!msgDraft.startsWith(prefix)) msgDraft = prefix + msgDraft
                                },
                                label = { Text("@лидер") },
                            )
                            agentChips.forEach { agentId ->
                                AssistChip(
                                    onClick = {
                                        val prefix = "@$agentId "
                                        if (!msgDraft.startsWith(prefix)) msgDraft = prefix + msgDraft
                                    },
                                    label = { Text("@$agentId") },
                                )
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        OutlinedTextField(
                            value = msgDraft,
                            onValueChange = { msgDraft = it },
                            placeholder = { Text(if (msgTriggerLeader) "Команда для агентов…" else "Сообщение или команда (@лидер)…") },
                            modifier = Modifier.weight(1f),
                            maxLines = 3,
                        )
                        IconButton(
                            enabled = msgDraft.isNotBlank() && !busy,
                            onClick = {
                                val text = msgDraft
                                val trigger = canManage && msgTriggerLeader
                                vm.sendMessage(room.id, text, trigger) {
                                    msgDraft = ""
                                    msgTriggerLeader = false
                                }
                            },
                        ) {
                            Icon(Icons.Default.Send, "Отправить")
                        }
                    }
                }
            }
            1 -> {
                // Tasks tab with fixed parent/child grouping
                val allTasks = d?.tasks.orEmpty()
                val topTasks = topLevelRoomTasks(allTasks)
                val filtered = if (taskFilter == "all") topTasks else topTasks.filter { it.status == taskFilter }
                val filters = listOf(
                    "all" to "Все",
                    "open" to "Открытые",
                    "in_progress" to "В работе",
                    "done" to "Готово",
                    "error" to "Ошибки",
                    "cancelled" to "Отменены",
                )
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Button(onClick = { taskOpen = true }, enabled = !busy) { Text("+ Задача") }
                    }
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        filters.forEach { (key, label) ->
                            FilterChip(selected = taskFilter == key, onClick = { taskFilter = key }, label = { Text(label) })
                        }
                    }
                    if (filtered.isEmpty()) {
                        Text("Задач по выбранному фильтру нет", style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    filtered.forEach { task ->
                        val children = allTasks.filter { it.parentId == task.id }
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(task.title, style = MaterialTheme.typography.titleMedium)
                                Text(
                                    listOfNotNull(
                                        taskStatusLabel(task.status),
                                        task.assigneeName?.takeIf(String::isNotBlank) ?: task.assignee?.takeIf(String::isNotBlank),
                                        task.model?.takeIf(String::isNotBlank),
                                    ).joinToString(" · "),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                if (task.summary?.isNotBlank() == true) {
                                    Text(task.summary.take(240), style = MaterialTheme.typography.bodySmall)
                                }
                                if (task.artifact?.isNotBlank() == true) {
                                    TextButton(onClick = {
                                        kbViewerOpen = true
                                        vm.openKnowledge(room.id, task.artifact.removePrefix("knowledge/"))
                                    }, contentPadding = PaddingValues(0.dp)) {
                                        Text("Открыть отчёт: ${task.artifact.removePrefix("knowledge/")}")
                                    }
                                }
                                children.forEach { child ->
                                    Column(Modifier.padding(start = 12.dp, top = 2.dp)) {
                                        Text(
                                            listOfNotNull(
                                                "↳ ${child.title}",
                                                taskStatusLabel(child.status),
                                                child.assigneeName?.takeIf(String::isNotBlank) ?: child.assignee?.takeIf(String::isNotBlank),
                                                child.model?.takeIf(String::isNotBlank),
                                                child.attempts?.takeIf { it > 0 }?.let { "попытка $it" },
                                            ).joinToString(" · "),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                        if (child.artifact?.isNotBlank() == true) {
                                            TextButton(onClick = {
                                                kbViewerOpen = true
                                                vm.openKnowledge(room.id, child.artifact.removePrefix("knowledge/"))
                                            }, contentPadding = PaddingValues(0.dp)) {
                                                Text(child.artifact.removePrefix("knowledge/"), style = MaterialTheme.typography.labelSmall)
                                            }
                                        }
                                    }
                                }
                                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    when (task.status) {
                                        "in_progress" -> {
                                            TextButton(onClick = { vm.finishTask(room.id, task.id) }, enabled = !busy) { Text("Завершить") }
                                            TextButton(onClick = { vm.cancelTask(room.id, task.id) }, enabled = !busy) { Text("Отменить") }
                                        }
                                        "done" -> {
                                            Text(task.outcome ?: "Готово", style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(vertical = 8.dp, horizontal = 4.dp))
                                        }
                                        "error", "cancelled" -> {
                                            if (canManage) {
                                                TextButton(onClick = { vm.retryTask(room.id, task.id) }, enabled = !busy) { Text("Повторить") }
                                            }
                                            TextButton(onClick = { vm.claimTask(room.id, task.id) }, enabled = !busy) { Text("Взять") }
                                        }
                                        else -> {
                                            TextButton(onClick = { vm.claimTask(room.id, task.id) }, enabled = !busy) { Text("Взять") }
                                            if (canManage) {
                                                TextButton(onClick = { vm.dispatchTask(room.id, task.id) }, enabled = !busy) { Text("Лидер") }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            2 -> {
                // Team & Members tab
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(room.name, style = MaterialTheme.typography.titleLarge)
                            Text(modeLabel(room.team?.mode ?: "manual") + " · " +
                                pluralRu(room.members.size, "участник", "участника", "участников"),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(room.projectPath, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                            if (canManage) {
                                TextButton(onClick = onEdit, contentPadding = PaddingValues(0.dp)) { Text("Изменить название и папку") }
                            }
                        }
                    }
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("Команда комнаты", style = MaterialTheme.typography.titleMedium)
                                if (canManage) {
                                    TextButton(onClick = { teamOpen = true }, enabled = !busy) { Text("Настроить") }
                                }
                            }
                            val team = room.team
                            val teamMembers = team?.members.orEmpty()
                            if (teamMembers.isEmpty()) {
                                Text("Команда не собрана.", style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            teamMembers.forEach { actor ->
                                val isLeader = actor.id == team?.leader || actor.role == "leader"
                                Column {
                                    Text(
                                        listOfNotNull(actor.label ?: actor.id, if (isLeader) "лидер" else null).joinToString(" · "),
                                        style = MaterialTheme.typography.bodyMedium,
                                    )
                                    Text(
                                        listOfNotNull(
                                            actorKindLabel(actor.kind),
                                            actor.model?.let { "модель $it" },
                                        ).joinToString(" · "),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                    if (hosts.isNotEmpty()) {
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Ваши компьютеры в комнате", style = MaterialTheme.typography.titleMedium)
                                hosts.forEach { host ->
                                    val isPrimary = host.id == room.hostId
                                    val consented = isPrimary || room.hostConsents.containsKey(host.id)
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                        Column(Modifier.weight(1f)) {
                                            Text(host.name, style = MaterialTheme.typography.bodyMedium)
                                            Text(
                                                if (isPrimary) "Основной" else if (consented) "Разрешён" else "Не разрешён",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                        if (!isPrimary) {
                                            if (consented) {
                                                TextButton(onClick = { vm.disableHost(room.id, host.id) }, enabled = !busy) { Text("Отозвать") }
                                            } else {
                                                TextButton(onClick = { vm.enableHost(room.id, host.id) }, enabled = !busy) { Text("Разрешить") }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("Участники", style = MaterialTheme.typography.titleMedium)
                            room.members.forEach { member ->
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text("${member.displayName.ifBlank { member.email }} · ${roleLabel(member.role)}",
                                            style = MaterialTheme.typography.bodyMedium)
                                        if (member.displayName.isNotBlank() && member.email.isNotBlank()) {
                                            Text(member.email, style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                    }
                                    if (isOwner && member.role != "owner") {
                                        val nextRole = if (member.role == "admin") "member" else "admin"
                                        TextButton(onClick = { vm.setMemberRole(room.id, member.userId, nextRole) }, enabled = !busy) {
                                            Text(if (member.role == "admin") "Участник" else "Админ")
                                        }
                                    }
                                    if (canManage && member.role != "owner") {
                                        TextButton(onClick = { vm.removeMember(room.id, member.userId) }, enabled = !busy) { Text("Исключить") }
                                    }
                                }
                            }
                            if (canManage) {
                                Button(onClick = { inviteOpen = true }, enabled = !busy) { Text("Пригласить") }
                            }
                        }
                    }
                }
            }
            3 -> {
                // Knowledge tab
                val entries = d?.knowledge.orEmpty()
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { kbCreateOpen = true }, enabled = !busy) { Text("+ Заметка") }
                    if (entries.isEmpty()) {
                        Text("Пока нет общих заметок команды", style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    entries.forEach { entry ->
                        Card(Modifier.fillMaxWidth().clickable {
                            kbViewerOpen = true
                            vm.openKnowledge(room.id, entry.filename)
                        }) {
                            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(entry.title?.ifBlank { entry.filename } ?: entry.filename, style = MaterialTheme.typography.titleMedium)
                                if (!entry.preview.isNullOrBlank()) {
                                    Text(entry.preview, style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                }
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text(
                                        listOfNotNull(entry.source, formatRoomTime(entry.updatedAt).takeIf(String::isNotBlank), entry.bytes?.let { "$it Б" }).joinToString(" · "),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    if (canManage) {
                                        TextButton(onClick = { vm.deleteKnowledge(room.id, entry.filename) }, enabled = !busy) { Text("Удалить") }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            else -> {
                // Events tab
                val events = d?.events.orEmpty()
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (events.isEmpty()) {
                        Text("Событий пока нет", style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    events.forEach { ev ->
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text(eventLabel(ev.type), style = MaterialTheme.typography.titleSmall)
                                    Text(formatRoomTime(ev.ts), style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                Text(
                                    listOfNotNull(ev.agent.takeIf(String::isNotBlank), ev.taskId?.takeIf(String::isNotBlank)).joinToString(" · "),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (inviteOpen) {
        var target by remember { mutableStateOf("") }
        var query by remember { mutableStateOf("") }
        val serverUsers = vm.adminUsers.observe()
        val serverUsersLoading = vm.adminUsersLoading.observe()
        val serverUsersError = vm.adminUsersError.observe()
        LaunchedEffect(isServerAdmin) {
            if (isServerAdmin) vm.loadAdminUsers()
        }
        val memberIds = remember(room.members) { room.members.map { it.userId }.toSet() }
        val candidates = remember(serverUsers, memberIds, ownerId, query) {
            val q = query.trim().lowercase()
            serverUsers.filter { user ->
                user.id != ownerId && user.id !in memberIds &&
                    (q.isEmpty() || user.displayName.lowercase().contains(q) || user.email.lowercase().contains(q))
            }
        }
        AlertDialog(
            onDismissRequest = { inviteOpen = false },
            title = { Text("Пригласить участника") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (isServerAdmin) {
                        Text("Пользователи сервера", style = MaterialTheme.typography.labelMedium)
                        Field(query, { query = it }, "Поиск по имени или email")
                        when {
                            serverUsersLoading -> Busy()
                            !serverUsersError.isNullOrBlank() -> ErrorText(serverUsersError)
                            candidates.isEmpty() -> Text(
                                if (query.isNotBlank()) "Никто не найден по запросу." else "Все пользователи сервера уже в комнате.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            else -> candidates.forEach { u ->
                                Card(Modifier.fillMaxWidth()) {
                                    Row(
                                        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Column(Modifier.weight(1f)) {
                                            Text(u.displayName.ifBlank { u.email }, style = MaterialTheme.typography.bodyMedium)
                                            Text(u.email, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                        TextButton(enabled = !busy, onClick = {
                                            vm.invite(room.id, u.id) { inviteOpen = false }
                                        }) { Text("Пригласить") }
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                    }
                    Field(target, { target = it }, if (isServerAdmin) "Или email / ID вручную" else "Email или ID пользователя")
                }
            },
            confirmButton = {
                TextButton(enabled = target.isNotBlank() && !busy, onClick = {
                    vm.invite(room.id, target) { inviteOpen = false }
                }) { Text("Пригласить") }
            },
            dismissButton = { TextButton(onClick = { inviteOpen = false }) { Text("Отмена") } },
        )
    }
    if (taskOpen) {
        var title by remember { mutableStateOf("") }
        var prompt by remember { mutableStateOf("") }
        var assignee by remember { mutableStateOf("") }
        var autoDispatch by remember { mutableStateOf(canManage) }
        val teamMembers = room.team?.members.orEmpty()
        AlertDialog(
            onDismissRequest = { taskOpen = false },
            title = { Text("Новая задача") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field(title, { title = it }, "Название задачи")
                    Field(prompt, { prompt = it }, "Подробности / промпт", multiline = true)
                    if (teamMembers.isNotEmpty()) {
                        Text("Исполнитель", style = MaterialTheme.typography.labelMedium)
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            FilterChip(selected = assignee.isBlank(), onClick = { assignee = "" }, label = { Text("Авто") })
                            teamMembers.forEach { actor ->
                                FilterChip(
                                    selected = assignee == actor.id,
                                    onClick = { assignee = actor.id },
                                    label = { Text(actor.label ?: actor.id, maxLines = 1) },
                                )
                            }
                        }
                    }
                    if (canManage) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Checkbox(checked = autoDispatch, onCheckedChange = { autoDispatch = it })
                            Text("Сразу запустить лидером", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = title.isNotBlank() && !busy, onClick = {
                    vm.createTask(room.id, title, prompt, assignee.takeIf(String::isNotBlank), canManage && autoDispatch) {
                        taskOpen = false
                    }
                }) { Text("Создать") }
            },
            dismissButton = { TextButton(onClick = { taskOpen = false }) { Text("Отмена") } },
        )
    }
    if (kbCreateOpen) {
        var kbTitle by remember { mutableStateOf("") }
        var kbContent by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { kbCreateOpen = false },
            title = { Text("Новая заметка") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field(kbTitle, { kbTitle = it }, "Заголовок")
                    Field(kbContent, { kbContent = it }, "Текст (Markdown)", multiline = true)
                }
            },
            confirmButton = {
                TextButton(enabled = (kbTitle.isNotBlank() || kbContent.isNotBlank()) && !busy, onClick = {
                    vm.publishKnowledge(room.id, kbTitle, kbContent) { kbCreateOpen = false }
                }) { Text("Сохранить") }
            },
            dismissButton = { TextButton(onClick = { kbCreateOpen = false }) { Text("Отмена") } },
        )
    }
    if (kbViewerOpen) {
        AlertDialog(
            onDismissRequest = { kbViewerOpen = false; vm.closeKnowledge() },
            title = { Text(kbDoc?.title ?: kbDoc?.filename ?: "Знание") },
            text = {
                Column(Modifier.heightIn(max = 460.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (kbDocLoading) Busy()
                    ErrorText(kbDocError)
                    kbDoc?.let { doc ->
                        Text(
                            listOfNotNull(doc.filename, doc.source, formatRoomTime(doc.updatedAt).takeIf(String::isNotBlank)).joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        MarkdownMessage(doc.content)
                    }
                }
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    kbDoc?.let { doc ->
                        TextButton(onClick = { copyToClipboard(context, "Знание", doc.content) }) { Text("Копировать") }
                        if (canManage) {
                            TextButton(onClick = { vm.deleteKnowledge(room.id, doc.filename); kbViewerOpen = false }) { Text("Удалить") }
                        }
                    }
                    TextButton(onClick = { kbViewerOpen = false; vm.closeKnowledge() }) { Text("Закрыть") }
                }
            },
        )
    }
    if (teamOpen) {
        RoomTeamBuilderDialog(
            room = room,
            catalog = d?.catalog,
            ownerId = ownerId,
            busy = busy,
            onEnableHost = { hostId -> vm.enableHost(room.id, hostId) },
            onDisableHost = { hostId -> vm.disableHost(room.id, hostId) },
            onSave = { mode, leader, members ->
                vm.saveTeam(room.id, mode, leader, members) { teamOpen = false }
            },
            onDismiss = { teamOpen = false },
        )
    }
}

@Composable
private fun RoomTeamBuilderDialog(
    room: Room,
    catalog: RoomTeamCatalog?,
    ownerId: String,
    busy: Boolean,
    onEnableHost: (String) -> Unit,
    onDisableHost: (String) -> Unit,
    onSave: (String, String?, List<RoomTeamActor>) -> Unit,
    onDismiss: () -> Unit,
) {
    var mode by remember(room.id) { mutableStateOf(room.team?.mode ?: "manual") }
    var members by remember(room.id) { mutableStateOf(room.team?.members.orEmpty()) }
    var leader by remember(room.id) { mutableStateOf(room.team?.leader.orEmpty()) }

    fun toggleActor(actor: RoomTeamActor) {
        val exists = members.any { it.id == actor.id }
        members = if (exists) {
            if (leader == actor.id) leader = ""
            members.filterNot { it.id == actor.id }
        } else {
            if (leader.isBlank()) leader = actor.id
            members + actor
        }
    }

    fun updateModel(actorId: String, model: String) {
        members = members.map { if (it.id == actorId) it.copy(model = model) else it }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Команда комнаты") },
        text = {
            Column(Modifier.fillMaxWidth().heightIn(max = 500.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    FilterChip(selected = mode == "manual", onClick = { mode = "manual" }, label = { Text("Ручной") })
                    FilterChip(selected = mode == "auto", onClick = { mode = "auto" }, label = { Text("Авто") })
                }
                if (catalog == null) {
                    Text("Каталог участников загружается…", style = MaterialTheme.typography.bodySmall)
                } else {
                    catalog.users.forEach { user ->
                        val userActorId = "user:${user.id}"
                        val userSelected = members.any { it.id == userActorId }
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                                    Column(Modifier.weight(1f)) {
                                        Text("${user.displayName.ifBlank { user.email }} · ${roleLabel(user.role)}", style = MaterialTheme.typography.labelLarge)
                                        Text(user.email, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                    FilterChip(
                                        selected = userSelected,
                                        onClick = { toggleActor(RoomTeamActor(id = userActorId, kind = "user", userId = user.id, label = user.displayName)) },
                                        label = { Text(if (userSelected) "В команде" else "Добавить") },
                                    )
                                }
                                user.hosts.forEach { host ->
                                    val isOwn = host.ownerId == ownerId
                                    val consented = host.consented
                                    val hostActorId = "host:${host.id}"
                                    val hostSelected = members.any { it.id == hostActorId }
                                    Column(Modifier.padding(start = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Text(
                                                "${host.name} (${if (host.online) "онлайн" else "офлайн"})",
                                                style = MaterialTheme.typography.bodySmall,
                                                modifier = Modifier.weight(1f),
                                            )
                                            if (isOwn && host.id != room.hostId) {
                                                TextButton(onClick = { if (consented) onDisableHost(host.id) else onEnableHost(host.id) },
                                                    contentPadding = PaddingValues(horizontal = 4.dp)) {
                                                    Text(if (consented) "Отозвать" else "Разрешить", style = MaterialTheme.typography.labelSmall)
                                                }
                                            }
                                            if (consented) {
                                                FilterChip(
                                                    selected = hostSelected,
                                                    onClick = {
                                                        toggleActor(RoomTeamActor(id = hostActorId, kind = "host", hostId = host.id, userId = host.ownerId, label = host.name))
                                                    },
                                                    label = { Text(if (hostSelected) "Хост ✓" else "Хост") },
                                                )
                                            } else if (!isOwn) {
                                                Text("Нет согласия", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                            }
                                        }
                                        if (consented) {
                                            host.agents.forEach { agent ->
                                                val agentActorId = "agent:${host.id}:${agent.id}"
                                                val selected = members.firstOrNull { it.id == agentActorId }
                                                val chosenModel = selected?.model ?: agent.defaultModel ?: agent.models.firstOrNull() ?: agent.id
                                                Column(Modifier.padding(start = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                                                        Text(agent.name, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                                                        FilterChip(
                                                            selected = selected != null,
                                                            onClick = {
                                                                toggleActor(RoomTeamActor(
                                                                    id = agentActorId, kind = "agent", hostId = host.id, agentId = agent.id,
                                                                    userId = host.ownerId, label = "${agent.name} · ${host.name}", model = chosenModel,
                                                                ))
                                                            },
                                                            label = { Text(if (selected != null) "В команде" else "Добавить") },
                                                        )
                                                    }
                                                    if (selected != null && agent.models.isNotEmpty()) {
                                                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                            agent.models.forEach { m ->
                                                                FilterChip(
                                                                    selected = chosenModel == m,
                                                                    onClick = { updateModel(agentActorId, m) },
                                                                    label = { Text(m, style = MaterialTheme.typography.labelSmall) },
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if (members.isNotEmpty()) {
                    Text("Лидер команды", style = MaterialTheme.typography.labelMedium)
                    members.forEach { actor ->
                        Row(
                            Modifier.fillMaxWidth().clickable { leader = actor.id }.padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = leader == actor.id, onClick = { leader = actor.id })
                            Text(actor.label ?: actor.id, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = {
                val normalized = members.map {
                    if (leader.isNotBlank() && it.id == leader) it.copy(role = "leader")
                    else if (it.role == "leader") it.copy(role = "member")
                    else it
                }
                onSave(mode, leader.takeIf(String::isNotBlank), normalized)
            }) { Text("Сохранить") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Отмена") } },
    )
}

private fun modeLabel(mode: String): String = if (mode == "auto") "Авто" else "Ручной"

private fun actorKindLabel(kind: String): String = when (kind) {
    "user" -> "Пользователь"
    "host" -> "Компьютер"
    "agent" -> "Харнес"
    else -> kind
}

private fun roleLabel(role: String) = when (role) {
    "owner" -> "Владелец"
    "admin" -> "Админ"
    else -> "Участник"
}

private fun taskStatusLabel(status: String) = when (status) {
    "done" -> "Готово"
    "in_progress" -> "В работе"
    "error" -> "Ошибка"
    "cancelled" -> "Отменена"
    else -> "Открыта"
}

private fun eventLabel(type: String) = when (type) {
    "task.created" -> "Создана задача"
    "task.claimed" -> "Задача взята"
    "task.done" -> "Задача завершена"
    "task.cancelled" -> "Задача отменена"
    "knowledge.published" -> "Опубликовано знание"
    "knowledge.deleted" -> "Удалено знание"
    "message.posted" -> "Сообщение"
    "team.assigned" -> "Команда обновлена"
    "team.auto_elected" -> "Автовыбор лидера"
    else -> type
}
