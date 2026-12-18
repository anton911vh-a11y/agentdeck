package com.agentdeck.app

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

internal data class RoomsState(
    val rooms: List<Room>? = null,
    val error: String? = null,
)

internal data class RoomDetailState(
    val room: Room? = null,
    val tasks: List<RoomTask> = emptyList(),
    val knowledge: List<String> = emptyList(),
    val loading: Boolean = true,
    val error: String? = null,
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

    private val hostsLoading = MutableStateFlow(false)

    init {
        reload()
    }

    fun reload() {
        viewModelScope.launch { loadRooms() }
    }

    private suspend fun loadRooms() {
        try {
            val res = relay.request("GET", "/v1/rooms")
            mutable.value = RoomsState(rooms = res["rooms"].items().mapNotNull { runCatching { it.decode<Room>() }.getOrNull() })
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            mutable.value = RoomsState(rooms = mutable.value.rooms ?: emptyList(), error = e.russian())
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
                if (e is kotlinx.coroutines.CancellationException) throw e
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

    fun rename(roomId: String, name: String) = launchAction {
        relay.request("PATCH", "/v1/rooms/${segment(roomId)}", fields("name" to name.trim()))
        loadRooms()
        if (detailMutable.value?.room?.id == roomId) loadDetail(roomId)
    }

    fun delete(roomId: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}")
        if (detailMutable.value?.room?.id == roomId) detailMutable.value = null
        loadRooms()
    }

    fun leave(roomId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/leave")
        if (detailMutable.value?.room?.id == roomId) detailMutable.value = null
        loadRooms()
    }

    fun open(roomId: String) {
        detailMutable.value = RoomDetailState(room = null, loading = true)
        viewModelScope.launch { loadDetail(roomId) }
    }

    fun close() { detailMutable.value = null }

    fun refreshDetail(roomId: String) {
        viewModelScope.launch { loadDetail(roomId) }
    }

    private suspend fun loadDetail(roomId: String) {
        try {
            val room = relay.request("GET", "/v1/rooms/${segment(roomId)}")["room"].decode<Room>()
            val current = detailMutable.value
            if (current == null || current.room?.id != roomId) {
                detailMutable.value = RoomDetailState(room = room, loading = true)
            } else {
                detailMutable.value = current.copy(room = room)
            }
            val tasks = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/tasks")["tasks"].items().mapNotNull {
                    runCatching { it.decode<RoomTask>() }.getOrNull()
                }
            }.getOrDefault(emptyList())
            val knowledge = runCatching {
                relay.request("GET", "/v1/rooms/${segment(roomId)}/knowledge")["entries"].items().mapNotNull {
                    val obj = it as? JsonObject ?: return@mapNotNull null
                    listOfNotNull(obj.str("title") ?: obj.str("key") ?: obj.str("filename"), obj.str("text") ?: obj.str("content") ?: obj.str("value"), obj.str("source"))
                        .joinToString(" — ").ifBlank { null }
                }
            }.getOrDefault(emptyList())
            val latest = detailMutable.value
            if (latest == null || latest.room?.id != roomId) return
            detailMutable.value = latest.copy(tasks = tasks, knowledge = knowledge, loading = false, error = null)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            detailMutable.value = RoomDetailState(room = null, loading = false, error = e.russian())
        }
    }

    fun invite(roomId: String, userId: String, onDone: () -> Unit) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/members", fields("userId" to userId.trim()))
        onDone()
        loadDetail(roomId)
    }

    fun removeMember(roomId: String, userId: String) = launchAction {
        relay.request("DELETE", "/v1/rooms/${segment(roomId)}/members/${segment(userId)}")
        loadDetail(roomId)
    }

    fun createTask(roomId: String, title: String, onDone: () -> Unit) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks", fields("title" to title.trim()))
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

    fun dispatchTask(roomId: String, taskId: String) = launchAction {
        relay.request("POST", "/v1/rooms/${segment(roomId)}/tasks/${segment(taskId)}/dispatch", JsonObject(emptyMap()))
        loadDetail(roomId)
    }
}

@Composable
internal fun RoomsScreen(vm: RoomsViewModel, ownerId: String, openDrawer: () -> Unit) {
    val state = vm.state.observe()
    val detail = vm.detail.observe()
    val action = vm.action.observe()
    val hosts = vm.hosts.observe()
    val browse = vm.browse.observe()
    var creating by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf<Room?>(null) }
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
            RoomDetailContent(vm, active, detail, action.busy, action.error, ownerId)
        } else {
            ErrorText(state.error ?: action.error)
            LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                item {
                    Button(onClick = { creating = true; vm.loadHosts() }, enabled = !action.busy) { Text("Создать комнату") }
                    if (state.rooms == null && state.error == null) Busy()
                    if (state.rooms?.isEmpty() == true) {
                        Spacer(Modifier.height(8.dp))
                        Text("Комнат пока нет. Создайте комнату — это общее пространство проекта для участников и их агентов.",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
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
                                TextButton(onClick = { renaming = room }, enabled = !action.busy) { Text("Имя") }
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
        CreateRoomDialog(vm, hosts, browse, action.busy, action.error ?: state.error, { creating = false })
    }
    renaming?.let { room ->
        var name by remember(room.id) { mutableStateOf(room.name) }
        AlertDialog(onDismissRequest = { renaming = null }, title = { Text("Переименовать комнату") },
            text = { Field(name, { name = it }, "Название") },
            confirmButton = {
                TextButton(enabled = name.isNotBlank() && !action.busy, onClick = {
                    vm.rename(room.id, name); renaming = null
                }) { Text("Сохранить") }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text("Отмена") } })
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
                            if (current.entries.isEmpty()) {
                                Text("Вложенных папок нет", style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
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

private fun modeLabel(mode: String): String = if (mode == "auto") "Авто" else "Ручной"

private fun actorKindLabel(kind: String): String = when (kind) {
    "user" -> "Пользователь"
    "host" -> "Компьютер"
    "agent" -> "Харнес"
    else -> kind
}

@Composable
private fun RoomDetailContent(
    vm: RoomsViewModel, room: Room, detail: RoomDetailState?, busy: Boolean, actionError: String?, ownerId: String,
) {
    var inviteOpen by remember { mutableStateOf(false) }
    var taskOpen by remember { mutableStateOf(false) }
    val d = detail
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (d?.loading == true && d.room == null) Busy()
        ErrorText(actionError ?: d?.error)
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(room.name, style = MaterialTheme.typography.titleLarge)
                Text(modeLabel(room.team?.mode ?: "manual") + " · " +
                    pluralRu(room.members.size, "участник", "участника", "участников"),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(room.projectPath, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
            }
        }
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Команда комнаты", style = MaterialTheme.typography.titleMedium)
                val team = room.team
                val teamMembers = team?.members.orEmpty()
                if (teamMembers.isEmpty()) {
                    Text("Команда не собрана. Добавьте пользователей, их компьютеры и харнесы с моделями — в настройках команды комнаты.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                teamMembers.forEach { actor ->
                    val isLeader = actor.id == team?.leader || actor.role == "leader"
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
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
                if (teamMembers.isNotEmpty()) {
                    Text(
                        "Режим: " + modeLabel(team?.mode ?: "manual") + " · " +
                            pluralRu(teamMembers.size, "участник", "участника", "участников"),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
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
                            if (member.displayName.isNotBlank() && member.email.isNotBlank())
                                Text(member.email, style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        if (member.role != "owner" && room.ownerId == ownerId) {
                            TextButton(onClick = { vm.removeMember(room.id, member.userId) }, enabled = !busy) { Text("Исключить") }
                        }
                    }
                }
                Button(onClick = { inviteOpen = true }, enabled = !busy) { Text("Пригласить") }
            }
        }
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Задачи", style = MaterialTheme.typography.titleMedium)
                val tasks = d?.tasks.orEmpty()
                val childIds = tasks.mapNotNull { it.parentId?.takeIf(String::isNotBlank) }.toSet()
                val topTasks = tasks.filter { it.id !in childIds }
                if (tasks.isEmpty()) Text("Задач нет", style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                topTasks.forEach { task ->
                    val children = tasks.filter { it.parentId == task.id }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(task.title, style = MaterialTheme.typography.bodyMedium)
                            val details = listOfNotNull(
                                taskStatusLabel(task.status),
                                task.assignee?.takeIf(String::isNotBlank),
                                task.model?.takeIf(String::isNotBlank),
                                task.summary?.takeIf(String::isNotBlank)?.let { it.take(160) },
                            ).joinToString(" · ")
                            Text(details, style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                            if (task.artifact?.isNotBlank() == true) {
                                Text(task.artifact, style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            children.forEach { child ->
                                val childDetails = listOfNotNull(
                                    "↳ ${child.title}",
                                    taskStatusLabel(child.status),
                                    child.assignee?.takeIf(String::isNotBlank),
                                    child.model?.takeIf(String::isNotBlank),
                                    child.attempts?.takeIf { it > 0 }?.let { "попытка $it" },
                                ).joinToString(" · ")
                                Text(childDetails, style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        if (task.status == "done") {
                            Text(task.outcome ?: "Готово", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                        } else if (task.status == "in_progress" || task.assignee != null) {
                            TextButton(onClick = { vm.finishTask(room.id, task.id) }, enabled = !busy) { Text("Завершить") }
                        } else {
                            TextButton(onClick = { vm.claimTask(room.id, task.id) }, enabled = !busy) { Text("Взять") }
                            TextButton(onClick = { vm.dispatchTask(room.id, task.id) }, enabled = !busy) { Text("Лидер") }
                        }
                    }
                }
                Button(onClick = { taskOpen = true }, enabled = !busy) { Text("Добавить задачу") }
            }
        }
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Знания", style = MaterialTheme.typography.titleMedium)
                val knowledge = d?.knowledge.orEmpty()
                if (knowledge.isEmpty()) Text("Пока нет общих заметок", style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                knowledge.forEach { line ->
                    Text(line, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
    if (inviteOpen) {
        var target by remember { mutableStateOf("") }
        AlertDialog(onDismissRequest = { inviteOpen = false }, title = { Text("Пригласить участника") },
            text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { Field(target, { target = it }, "Email или ID пользователя") } },
            confirmButton = {
                TextButton(enabled = target.isNotBlank() && !busy, onClick = {
                    vm.invite(room.id, target) { inviteOpen = false }
                }) { Text("Пригласить") }
            },
            dismissButton = { TextButton(onClick = { inviteOpen = false }) { Text("Отмена") } })
    }
    if (taskOpen) {
        var title by remember { mutableStateOf("") }
        AlertDialog(onDismissRequest = { taskOpen = false }, title = { Text("Новая задача") },
            text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { Field(title, { title = it }, "Что нужно сделать?", multiline = true) } },
            confirmButton = {
                TextButton(enabled = title.isNotBlank() && !busy, onClick = {
                    vm.createTask(room.id, title) { taskOpen = false }
                }) { Text("Создать") }
            },
            dismissButton = { TextButton(onClick = { taskOpen = false }) { Text("Отмена") } })
    }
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
    else -> "Открыта"
}
