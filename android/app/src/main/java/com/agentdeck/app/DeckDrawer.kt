package com.agentdeck.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

internal val deckColors = darkColorScheme(
    primary = Color(0xFF91A9FF), onPrimary = Color(0xFF101A3A),
    primaryContainer = Color(0xFF232F52), onPrimaryContainer = Color(0xFFE2E9FF),
    background = Color(0xFF0F0F10), onBackground = Color(0xFFF3F3F4),
    surface = Color(0xFF0F0F10), onSurface = Color(0xFFF3F3F4),
    surfaceVariant = Color(0xFF1A1A1D), onSurfaceVariant = Color(0xFFA8A8B1),
    surfaceContainerLowest = Color(0xFF0F0F10), surfaceContainerLow = Color(0xFF151517),
    surfaceContainer = Color(0xFF1A1A1D), surfaceContainerHigh = Color(0xFF202024),
    surfaceContainerHighest = Color(0xFF26262B),
    outline = Color(0xFF74747E), outlineVariant = Color(0xFF2C2C31),
)
internal val DeckCardShape = RoundedCornerShape(22.dp)

private enum class DeckAppSource(val id: String, val title: String, val icon: Int, val tint: Color) {
    DeepSeek("dsh", "DeepSeek Harness", R.drawable.ic_harness, Color(0xFF91A9FF)),
    Antigravity("antigravity", "Antigravity", R.drawable.ic_antigravity, Color(0xFFD0BAF8)),
    Codex("codex", "Codex", R.drawable.ic_codex, Color(0xFFC9CBD6)),
    Claude("claude", "Claude Code", R.drawable.ic_claude, Color(0xFFE5A473)),
    OpenCode("opencode", "OpenCode", R.drawable.ic_opencode, Color(0xFF7AC6E8)),
    ZCode("zcode", "ZCode", R.drawable.ic_zcode, Color(0xFF8FD0A8)),
    MultiTool("multitool", "MultiTool", R.drawable.ic_multitool, Color(0xFFE3C46B)),
}

internal val ChatAgent.appName: String
    get() = DeckAppSource.entries.firstOrNull { it.id == agent.id }?.title ?: agent.name

private val WINDOWS_PLATFORM_REGEX = Regex("\\b(win32|win64|windows)\\b", RegexOption.IGNORE_CASE)

internal fun hostOsIcon(platform: String): Int = when {
    platform.contains("darwin", ignoreCase = true) ||
        platform.contains("macos", ignoreCase = true) ||
        platform.contains("mac os", ignoreCase = true) -> R.drawable.ic_apple
    WINDOWS_PLATFORM_REGEX.containsMatchIn(platform) ||
        platform.trimStart().startsWith("win", ignoreCase = true) -> R.drawable.ic_windows
    else -> R.drawable.ic_computer
}

internal fun hostOsLabel(platform: String): String {
    val trimmed = platform.trim()
    val detail = trimmed.substringAfter(" · ", "").trim()
    if (detail.isNotBlank()) return detail
    return when {
        trimmed.contains("darwin", ignoreCase = true) ||
            trimmed.contains("macos", ignoreCase = true) ||
            trimmed.contains("mac os", ignoreCase = true) -> "macOS"
        WINDOWS_PLATFORM_REGEX.containsMatchIn(trimmed) ||
            trimmed.startsWith("win", ignoreCase = true) -> "Windows"
        trimmed.contains("linux", ignoreCase = true) -> "Linux"
        else -> trimmed
    }
}

internal data class ChatHistory(
    val projects: List<ChatProject>,
    val selectedProject: ChatProject?,
    val matches: List<ChatProject>,
    val query: String,
    val search: (String) -> Unit,
)

@Composable
internal fun DeckDrawer(
    user: User, vm: ChatsViewModel, openChats: () -> Unit, openHosts: () -> Unit, openSettings: () -> Unit,
    openRooms: () -> Unit, openTask: (String, String) -> Unit,
    content: @Composable (openDrawer: () -> Unit, history: ChatHistory, state: ChatsState) -> Unit,
) {
    val state = vm.state.observe()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    var query by rememberSaveable { mutableStateOf("") }
    var allFolders by rememberSaveable(state.selected?.hostId, state.selected?.agentId) { mutableStateOf(false) }
    var projectId by rememberSaveable(state.selected?.hostId, state.selected?.agentId) { mutableStateOf<String?>(null) }
    val projects = remember(state.chats) { state.chats.orEmpty().chatProjects() }
    val selected = projects.firstOrNull { it.id == projectId }
    val matches = remember(projects, selected, query) {
        (selected?.let(::listOf) ?: projects).mapNotNull { project ->
            val chats = project.chats.filter {
                it.displayTitle.contains(query.trim(), ignoreCase = true) ||
                    project.name.contains(query.trim(), ignoreCase = true)
            }
            project.copy(chats = chats).takeIf { chats.isNotEmpty() }
        }
    }
    val history = ChatHistory(projects, selected, matches, query) { query = it }
    var renameChatTarget by remember { mutableStateOf<ChatSummary?>(null) }
    var renameProjectTarget by remember { mutableStateOf<ChatProject?>(null) }
    renameChatTarget?.let { target ->
        RenameLabelDialog(
            title = "Переименовать чат",
            initial = target.title,
            placeholder = "Название чата (пусто — сбросить)",
            onDismiss = { renameChatTarget = null },
            onSave = { newTitle ->
                renameChatTarget = null
                vm.renameChat(target.id, newTitle)
            },
        )
    }
    renameProjectTarget?.let { target ->
        RenameLabelDialog(
            title = "Переименовать проект",
            initial = target.name,
            placeholder = "Название проекта (пусто — сбросить)",
            onDismiss = { renameProjectTarget = null },
            onSave = { newTitle ->
                renameProjectTarget = null
                vm.renameProject(target.path, newTitle)
            },
        )
    }
    fun closeThen(action: () -> Unit) {
        action()
        scope.launch { drawer.close() }
    }
    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = drawer.isOpen,
        drawerContent = {
            ModalDrawerSheet(
                modifier = Modifier.widthIn(max = 400.dp).fillMaxWidth(.90f).imePadding(),
                drawerContainerColor = MaterialTheme.colorScheme.surfaceContainerLow,
            ) {
                val name = user.displayName.ifBlank { user.email }
                Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Surface(shape = CircleShape, color = MaterialTheme.colorScheme.primaryContainer) {
                            Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                                Text(name.take(1).uppercase(), style = MaterialTheme.typography.titleLarge)
                            }
                        }
                        Column(Modifier.weight(1f)) {
                            Text(name, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                            if (name != user.email) Text(user.email, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    state.activeHost?.let { host ->
                        HostSwitcherBar(host, state.hosts) { chosen ->
                            query = ""
                            vm.chooseHost(chosen.id)
                            openChats()
                        }
                    }
                }
                HorizontalDivider(Modifier.padding(horizontal = 16.dp))
                val activeHostId = state.activeHost?.id
                // Harnesses come from the host directory itself (chat and exec-only),
                // so the drawer mirrors exactly what is installed on the computer.
                val hostHarnesses = remember(state.hosts, activeHostId) {
                    val hosts = if (activeHostId != null) state.hosts.filter { it.id == activeHostId } else state.hosts
                    val agents = hosts.allAgents()
                    val known = DeckAppSource.entries.mapNotNull { source ->
                        val matches = agents.filter { it.agent.id == source.id }
                        matches.takeIf { it.isNotEmpty() }?.let { source to it }
                    }
                    val unknown = agents.filter { item -> DeckAppSource.entries.none { it.id == item.agent.id } }
                        .groupBy { it.agent.id }
                        .values
                        .sortedBy { group -> group.first().appName }
                        .map { (null as DeckAppSource?) to it }
                    known + unknown
                }
                LazyColumn(
                    Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    item { DrawerHeading("Приложения") }
                    hostHarnesses.forEachIndexed { index, (source, agents) ->
                        val title = source?.title ?: agents.first().appName
                        val tint = source?.tint ?: Color(0xFF91A9FF)
                        val chatCapable = agents.any { it.agent.capabilities.chat }
                        val execCapable = agents.any { it.agent.capabilities.exec }
                        item(key = "app:${source?.id ?: agents.first().agent.id}:$index") {
                            AppSwitchRow(
                                title = title,
                                tint = tint,
                                agents = agents,
                                selected = state.selected,
                                chatCapable = chatCapable,
                                icon = {
                                    if (source != null) Icon(painterResource(source.icon), null, Modifier.size(19.dp), tint = tint)
                                    else Icon(Icons.Default.Build, null, Modifier.size(18.dp), tint = tint)
                                },
                            ) { picked ->
                                if (chatCapable) {
                                    val target = agents.firstOrNull { it.host.id == picked.host.id && it.agent.capabilities.chat }
                                        ?: agents.firstOrNull { it.agent.capabilities.chat }
                                        ?: picked
                                    query = ""
                                    vm.chooseAgent(target.key)
                                    openChats()
                                } else if (execCapable) {
                                    query = ""
                                    closeThen { openTask(picked.host.id, picked.agent.id) }
                                }
                            }
                        }
                    }
                    item { DrawerHeading("Проекты") }
                    if (projects.isNotEmpty()) item {
                        DrawerRow("Все проекты", selected == null, leading = {
                            Icon(Icons.AutoMirrored.Filled.List, null, Modifier.size(19.dp))
                        }) { closeThen { projectId = null; vm.backToList(); openChats() } }
                    }
                    val shownProjects = if (allFolders || projects.size <= 4) projects else
                        (projects.take(3) + listOfNotNull(selected)).distinctBy { it.id }
                    items(shownProjects, key = { "project:${it.id}" }) { project ->
                        DrawerRow(project.name, selected?.id == project.id, leading = { FolderIcon() },
                            trailing = {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                    SecondaryText(project.chats.size.toString())
                                    if (project.path.isNotBlank()) {
                                        IconButton(
                                            onClick = { renameProjectTarget = project },
                                            enabled = state.online && !state.busy,
                                            modifier = Modifier.size(26.dp),
                                        ) {
                                            Icon(
                                                Icons.Default.Edit,
                                                contentDescription = "Переименовать проект",
                                                modifier = Modifier.size(14.dp),
                                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                }
                            }) {
                            closeThen { projectId = project.id; vm.backToList(); openChats() }
                        }
                    }
                    if (projects.size > 4) item {
                        TextButton(onClick = { allFolders = !allFolders }, modifier = Modifier.padding(start = 4.dp)) {
                            Text(if (allFolders) "Свернуть проекты" else "Показать все проекты")
                        }
                    }
                    item { DrawerHeading("История чатов") }
                    if (matches.isEmpty()) item {
                        Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
                            SecondaryText(when {
                                query.isNotBlank() -> "Ничего не найдено"
                                state.chats != null -> "Пока нет чатов"
                                state.error != null -> "История недоступна"
                                state.directoryReady && state.agents.isEmpty() -> "Нет подключённых приложений"
                                else -> "Загрузка…"
                            })
                        }
                    }
                    groupedHistory(
                        projects = matches,
                        compact = true,
                        enabled = state.online && !state.busy && !state.prompting,
                        onRenameChat = { renameChatTarget = it },
                        onRenameProject = { renameProjectTarget = it },
                    ) { chat ->
                        closeThen { vm.open(chat); openChats() }
                    }
                }
                HorizontalDivider(Modifier.padding(horizontal = 16.dp))
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    ChatSearch(query, history.search, Modifier.fillMaxWidth())
                    Row(Modifier.fillMaxWidth()) {
                        TextButton(onClick = { closeThen(openHosts) }, modifier = Modifier.weight(1f),
                            contentPadding = PaddingValues(horizontal = 4.dp)) {
                            Icon(painterResource(R.drawable.ic_computer), null, Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Компьютеры", maxLines = 1)
                        }
                        TextButton(onClick = { closeThen(openRooms) }, modifier = Modifier.weight(1f),
                            contentPadding = PaddingValues(horizontal = 4.dp)) {
                            Icon(Icons.AutoMirrored.Filled.List, null, Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Комнаты", maxLines = 1)
                        }
                        TextButton(onClick = { closeThen(openSettings) }, modifier = Modifier.weight(1f),
                            contentPadding = PaddingValues(horizontal = 4.dp)) {
                            Icon(Icons.Default.Settings, null, Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Настройки", maxLines = 1)
                        }
                    }
                }
            }
        },
    ) {
        content({ scope.launch { drawer.open() } }, history, state)
        BackHandler(enabled = drawer.isOpen) { scope.launch { drawer.close() } }
    }
}

@Composable
private fun HostSwitcherBar(active: Host, hosts: List<Host>, onSelect: (Host) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val onlineCount = hosts.count { it.online }
    Box {
        Surface(
            onClick = { if (hosts.size > 1) expanded = true },
            shape = RoundedCornerShape(12.dp),
            color = MaterialTheme.colorScheme.surfaceContainer,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    painterResource(hostOsIcon(active.platform)), null,
                    Modifier.size(16.dp),
                    tint = if (active.online) Color(0xFF77C5A2) else MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Column(Modifier.weight(1f)) {
                    Text(active.name, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        listOf(hostOsLabel(active.platform), if (active.online) "В сети" else "Не в сети")
                            .filter(String::isNotBlank).joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (hosts.size > 1) {
                    Text("$onlineCount/${hosts.size}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Icon(Icons.Default.KeyboardArrowDown, "Выбрать компьютер", Modifier.size(18.dp))
                }
            }
        }
        DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
            hosts.forEach { host ->
                DropdownMenuItem(
                    leadingIcon = {
                        Icon(painterResource(hostOsIcon(host.platform)), null, Modifier.size(18.dp),
                            tint = if (host.online) Color(0xFF77C5A2) else MaterialTheme.colorScheme.onSurfaceVariant)
                    },
                    text = { Text(host.name) },
                    trailingIcon = { SecondaryText(if (host.online) "В сети" else "Не в сети") },
                    onClick = { expanded = false; onSelect(host) },
                )
            }
        }
    }
}

@Composable
private fun AppSwitchRow(
    title: String, tint: Color, agents: List<ChatAgent>, selected: ChatAgentKey?,
    chatCapable: Boolean, icon: @Composable () -> Unit, pick: (ChatAgent) -> Unit,
) {
    val active = agents.firstOrNull { it.agent.capabilities.chat && it.key == selected }
    val online = active?.host?.online ?: agents.any { it.host.online }
    val kind = if (chatCapable) "" else " · Задачи"
    DrawerRow(title, active != null, enabled = agents.isNotEmpty(), leading = {
        Surface(color = tint.copy(alpha = .14f), shape = RoundedCornerShape(10.dp)) {
            Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                icon()
            }
        }
    }, subtitle = when {
        online -> "В сети$kind"
        agents.isNotEmpty() -> "Не в сети$kind"
        else -> "Не установлено"
    }, trailing = {
        Box(Modifier.size(6.dp).background(
            if (online) Color(0xFF77C5A2) else MaterialTheme.colorScheme.outline, CircleShape))
    }) {
        (active ?: agents.firstOrNull { it.host.online } ?: agents.firstOrNull())?.let(pick)
    }
}

@Composable
private fun DrawerHeading(title: String) {
    Text(title, Modifier.padding(start = 12.dp, top = 14.dp, bottom = 5.dp),
        style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun DrawerRow(
    title: String, selected: Boolean, enabled: Boolean = true, leading: @Composable () -> Unit,
    subtitle: String? = null, trailing: @Composable () -> Unit = {}, click: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp))
        .background(if (selected) colors.primaryContainer else Color.Transparent)
        .clickable(enabled = enabled, onClick = click)
        .heightIn(min = 40.dp).padding(horizontal = 12.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        leading()
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium,
                color = if (enabled) colors.onSurface else colors.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            subtitle?.let { SecondaryText(it) }
        }
        trailing()
    }
}

@Composable
internal fun SecondaryText(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun FolderIcon() {
    Icon(painterResource(R.drawable.ic_workspace), null, Modifier.size(19.dp), tint = MaterialTheme.colorScheme.primary)
}

@Composable
internal fun ChatSearch(query: String, change: (String) -> Unit, modifier: Modifier = Modifier) {
    TextField(
        value = query, onValueChange = change, modifier = modifier, singleLine = true,
        placeholder = { Text("Поиск по заголовку", style = MaterialTheme.typography.bodyMedium) },
        leadingIcon = { Icon(Icons.Default.Search, "Поиск чатов", Modifier.size(20.dp)) },
        trailingIcon = if (query.isNotEmpty()) {
            { IconButton(onClick = { change("") }) { Icon(Icons.Default.Clear, "Очистить поиск", Modifier.size(20.dp)) } }
        } else null,
        shape = DeckCardShape,
        colors = TextFieldDefaults.colors(
            focusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
            unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
            focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
        ),
    )
}
