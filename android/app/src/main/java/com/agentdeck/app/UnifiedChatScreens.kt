package com.agentdeck.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import android.speech.RecognizerIntent
import android.util.Base64
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.io.ByteArrayOutputStream
import java.time.Duration
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun UnifiedChatsScreen(
    vm: ChatsViewModel, state: ChatsState, history: ChatHistory, openDrawer: () -> Unit, openWeb: (ChatAgentKey) -> Unit,
) {
    val directoryError = vm.directoryError.observe()
    val room = state.room
    val saveable = rememberSaveableStateHolder()
    var creating by rememberSaveable { mutableStateOf(false) }
    if (room != null) {
        LaunchedEffect(room.chatId) { creating = false }
        BackHandler(onBack = vm::backToList)
        key(room.chatId) { ChatRoomScreen(state, room, vm, openDrawer, openWeb) }
    } else {
        saveable.SaveableStateProvider("chat-list") {
            ChatDirectoryScreen(state, history, directoryError, vm, openDrawer) { creating = true }
        }
        if (creating) NewChatSheet(state, history, vm) { creating = false }
    }
    val dialogApproval = state.focusedApprovalId?.let { fid ->
        state.approvals.firstOrNull { it.id.content == fid && fid !in state.minimizedApprovals }
    } ?: state.approvals.firstOrNull { approval ->
        approval.id.content !in state.minimizedApprovals &&
            (approval.sessionId == null || approval.sessionId == room?.sessionId)
    }
    dialogApproval?.let { approval ->
        ApprovalDialog(
            approval = approval,
            answer = vm::answer,
            dismiss = { vm.minimizeApproval(approval) },
            allowAll = vm::answerAndAllowAll,
            allowProject = vm::answerAndAllowProject,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatDirectoryScreen(
    state: ChatsState, history: ChatHistory, directoryError: String?, vm: ChatsViewModel,
    openDrawer: () -> Unit, create: () -> Unit,
) {
    val liveState by rememberUpdatedState(state)
    val liveHistory by rememberUpdatedState(history)
    val liveDirectoryError by rememberUpdatedState(directoryError)
    val list = key(state.selected) { rememberLazyListState() }
    val focus = LocalFocusManager.current
    var renameChatTarget by remember { mutableStateOf<ChatSummary?>(null) }
    var renameProjectTarget by remember { mutableStateOf<ChatProject?>(null) }
    LaunchedEffect(history.query, history.selectedProject?.id) { list.scrollToItem(0) }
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

    val hostBadge = state.activeHost?.name?.let { "$it · " }.orEmpty()
    Frame(history.selectedProject?.name ?: "$hostBadge${state.agent?.appName ?: "Чаты"}", openDrawer = {
        focus.clearFocus()
        openDrawer()
    }, actions = {
        FilledTonalIconButton(onClick = create, enabled = state.agents.isNotEmpty() && !state.busy,
            modifier = Modifier.padding(end = 12.dp), colors = IconButtonDefaults.filledTonalIconButtonColors(
                containerColor = MaterialTheme.colorScheme.primaryContainer,
                contentColor = MaterialTheme.colorScheme.primary,
            )) {
            Icon(Icons.Default.Add, "Новый чат")
        }
    }) {
        Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Чаты", Modifier.padding(start = 4.dp, top = 7.dp).semantics { heading() },
                style = MaterialTheme.typography.headlineMedium)
            if (liveState.approvals.isNotEmpty()) {
                PendingApprovalBanner(
                    approvals = liveState.approvals,
                    currentSessionId = null,
                    onOpen = vm::reopenApproval,
                    onReject = { vm.answer(it, null) },
                )
            }
            ChatSearch(history.query, history.search, Modifier.fillMaxWidth())
            PullToRefreshBox(
                isRefreshing = liveState.busy && liveState.chats != null,
                onRefresh = vm::refresh,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(), state = list,
                    contentPadding = PaddingValues(bottom = 16.dp),
                ) {
                    item(key = "status") {
                        val error = liveState.error ?: liveDirectoryError
                        if (error != null) {
                            ErrorText(error)
                            TextButton(onClick = vm::refresh, enabled = !liveState.busy) { Text("Повторить") }
                        }
                        when {
                            !liveState.directoryReady && liveDirectoryError == null -> Busy()
                            liveState.directoryReady && liveState.agents.isEmpty() ->
                                ListNotice("Нет подключённых приложений", "Подключите агента в разделе «Компьютеры».")
                            liveState.chats == null && liveState.error == null -> {
                                ListNotice(if (liveState.online) "Загрузка чатов…" else "Подключение к приложению…")
                                LinearProgressIndicator(Modifier.fillMaxWidth())
                            }
                            liveState.chats?.isEmpty() == true ->
                                ListNotice("Пока нет чатов", "Нажмите «+», чтобы начать разговор.")
                            liveState.chats != null && liveHistory.matches.isEmpty() -> ListNotice("Чаты не найдены")
                        }
                    }
                    groupedHistory(
                        projects = liveHistory.matches,
                        compact = false,
                        enabled = liveState.online && !liveState.busy,
                        onRenameChat = { renameChatTarget = it },
                        onRenameProject = { renameProjectTarget = it },
                    ) { chat ->
                        focus.clearFocus()
                        vm.open(chat)
                    }
                }
            }
        }
    }
}

internal fun LazyListScope.groupedHistory(
    projects: List<ChatProject>,
    compact: Boolean,
    enabled: Boolean,
    onRenameChat: ((ChatSummary) -> Unit)? = null,
    onRenameProject: ((ChatProject) -> Unit)? = null,
    open: (ChatSummary) -> Unit,
) {
    projects.forEach { project ->
        item(key = "heading:${project.id}") {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = if (compact) 12.dp else 4.dp)
                    .padding(top = if (compact) 8.dp else 15.dp, bottom = 8.dp).semantics { heading() },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp),
            ) {
                FolderIcon()
                Text(project.name, Modifier.weight(1f), style = if (compact) MaterialTheme.typography.labelLarge else MaterialTheme.typography.titleMedium,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (onRenameProject != null && project.path.isNotBlank()) {
                    IconButton(
                        onClick = { onRenameProject(project) },
                        enabled = enabled,
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            Icons.Default.Edit,
                            contentDescription = "Переименовать проект",
                            modifier = Modifier.size(16.dp),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
        itemsIndexed(project.chats, key = { _, chat -> "chat:${chat.id}" }) { index, chat ->
            val corner = 22.dp
            val top = if (index == 0) corner else 0.dp
            val bottom = if (index == project.chats.lastIndex) corner else 0.dp
            Surface(
                onClick = { open(chat) }, enabled = enabled,
                shape = if (compact) RoundedCornerShape(10.dp) else RoundedCornerShape(top, top, bottom, bottom),
                color = if (compact) Color.Transparent else MaterialTheme.colorScheme.surfaceContainer,
                contentColor = MaterialTheme.colorScheme.onSurface,
            ) {
                Column(Modifier.fillMaxWidth()) {
                    if (index > 0 && !compact) HorizontalDivider(Modifier.padding(horizontal = 16.dp))
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = if (compact) 40.dp else 57.dp)
                            .padding(horizontal = if (compact) 12.dp else 16.dp, vertical = 7.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(chat.displayTitle, Modifier.weight(1f),
                            style = if (compact) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.bodyLarge,
                            maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis)
                        chat.time?.let { SecondaryText(relativeChatTime(it)) }
                        if (onRenameChat != null) {
                            IconButton(
                                onClick = { onRenameChat(chat) },
                                enabled = enabled,
                                modifier = Modifier.size(if (compact) 24.dp else 30.dp),
                            ) {
                                Icon(
                                    Icons.Default.Edit,
                                    contentDescription = "Переименовать чат",
                                    modifier = Modifier.size(if (compact) 14.dp else 16.dp),
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun RenameLabelDialog(
    title: String,
    initial: String,
    placeholder: String,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
) {
    var value by remember(initial) { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            OutlinedTextField(
                value = value,
                onValueChange = { value = it },
                singleLine = true,
                placeholder = { Text(placeholder) },
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(onClick = { onSave(value) }) { Text("Сохранить") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Отмена") }
        },
    )
}

private fun relativeChatTime(time: Instant, now: Instant = Instant.now()): String {
    val elapsed = Duration.between(time, now).seconds.coerceAtLeast(0)
    return when {
        elapsed < 60 -> "Только что"
        elapsed < 3600 -> "${elapsed / 60} мин назад"
        elapsed < 86_400 -> "${elapsed / 3600} ч назад"
        elapsed < 2_592_000 -> "${elapsed / 86_400} дн назад"
        elapsed < 31_536_000 -> "${elapsed / 2_592_000} мес назад"
        else -> "${elapsed / 31_536_000} г назад"
    }
}

@Composable
private fun ListNotice(title: String, detail: String? = null) {
    Column(Modifier.fillMaxWidth().padding(vertical = 18.dp, horizontal = 4.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        detail?.let { SecondaryText(it) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NewChatSheet(state: ChatsState, history: ChatHistory, vm: ChatsViewModel, dismiss: () -> Unit) {
    val agent = state.agent
    val workspaces = remember(agent, history.projects) {
        val known = history.projects.filter { it.path.isNotBlank() }.map { Choice(it.path, it.name) }
        val allowed = agent?.agent?.allowedWorkspaces.orEmpty().filter(String::isNotBlank)
            .map { Choice(it, workspaceName(it)) }
        (known + allowed).ifEmpty {
            listOfNotNull(agent?.agent?.cwd?.takeIf(String::isNotBlank)?.let { Choice(it, workspaceName(it)) })
        }.distinctBy { workspaceGroupingKey(workspaceKey(it.id)) }
    }
    var cwd by rememberSaveable(agent?.key) { mutableStateOf("") }
    val selectedPath = workspaces.firstOrNull { it.id == cwd }
        ?: workspaces.firstOrNull { workspaceGroupingKey(workspaceKey(it.id)) == history.selectedProject?.id?.let(::workspaceGroupingKey) }
        ?: workspaces.firstOrNull()
    val models = remember(state.knownModels, state.chats) {
        (state.knownModels + state.chats.orEmpty().mapNotNull { it.model?.takeIf(String::isNotBlank)?.let { id ->
            Choice(id, id)
        } }).distinctBy { it.id }
    }
    var modelId by rememberSaveable(agent?.key) { mutableStateOf("") }
    var manualModel by rememberSaveable(agent?.key) { mutableStateOf(false) }

    ModalBottomSheet(onDismissRequest = { if (!state.busy) dismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Новый чат", style = MaterialTheme.typography.headlineMedium)
            val appChoices = state.agents.map { entry ->
                val multipleHosts = state.agents.count { it.appName == entry.appName } > 1
                Choice(entry.key.toString(), if (multipleHosts) "${entry.appName} · ${entry.host.name}" else entry.appName)
            }
            SheetChoice("Приложение", appChoices, agent?.key?.toString(), "Выбрать приложение", !state.busy) { choice ->
                state.agents.firstOrNull { it.key.toString() == choice.id }?.let { vm.select(it.key) }
            }
            SheetChoice("Проект", workspaces, selectedPath?.id, "Выбрать папку", !state.busy) { cwd = it.id }
            if (workspaces.isEmpty() && state.online && !state.busy && state.chats != null) {
                SecondaryText("Добавьте рабочую папку для этого компьютера в разделе «Компьютеры».")
            }
            SheetChoice(
                "Модель", listOf(Choice("", "По умолчанию")) + models + Choice("manual", "Указать идентификатор"),
                if (manualModel) "manual" else modelId, "По умолчанию", !state.busy,
            ) {
                manualModel = it.id == "manual"
                modelId = if (manualModel) "" else it.id
            }
            if (manualModel) Field(modelId, { modelId = it }, "Идентификатор модели")
            ErrorText(state.error)
            if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (agent != null && !state.online && state.error == null) SecondaryText("Подключение к приложению…")
            Button(onClick = {
                if (agent != null && selectedPath != null) vm.create(agent.key, selectedPath.id, modelId.trim().ifBlank { null })
            }, enabled = agent != null && selectedPath != null && state.online && !state.busy,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Text("Создать чат")
            }
        }
    }
}

@Composable
private fun SheetChoice(
    label: String, choices: List<Choice>, selected: String?, placeholder: String, enabled: Boolean, select: (Choice) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SecondaryText(label)
        Box {
            Surface(onClick = { expanded = true }, modifier = Modifier.fillMaxWidth(),
                enabled = enabled && choices.isNotEmpty(), shape = DeckCardShape,
                color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(choices.firstOrNull { it.id == selected }?.label ?: placeholder, Modifier.weight(1f),
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(Icons.Default.KeyboardArrowDown, null, Modifier.size(19.dp))
                }
            }
            DropdownMenu(expanded, onDismissRequest = { expanded = false }, modifier = Modifier.heightIn(max = 350.dp)) {
                choices.forEach { choice ->
                    DropdownMenuItem(text = { Text(choice.label) }, onClick = { expanded = false; select(choice) })
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun ChatRoomScreen(
    state: ChatsState, room: ChatRoom, vm: ChatsViewModel, openDrawer: () -> Unit, openWeb: (ChatAgentKey) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var attachMenu by remember { mutableStateOf(false) }
    var optionsSheet by rememberSaveable { mutableStateOf(false) }
    var gitSheet by rememberSaveable { mutableStateOf(false) }
    var renameChatDialog by rememberSaveable { mutableStateOf(false) }
    var text by rememberSaveable { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<PendingAttachment>>(emptyList()) }
    var previewAttachment by remember { mutableStateOf<ChatImage?>(null) }
    previewAttachment?.let { img -> FullscreenImageDialog(img) { previewAttachment = null } }
    if (renameChatDialog) {
        RenameLabelDialog(
            title = "Переименовать чат",
            initial = room.title,
            placeholder = "Название чата (пусто — сбросить)",
            onDismiss = { renameChatDialog = false },
            onSave = { newTitle ->
                renameChatDialog = false
                vm.renameChat(room.sessionId ?: room.chatId, newTitle)
            },
        )
    }
    val list = rememberLazyListState()
    val focus = LocalFocusManager.current
    val conversation = state.conversation
    val ready = state.online && room.sessionId != null && !state.busy && !state.prompting && !room.readOnly
    val activeOptions = remember(conversation.options, state.defaultOptions) {
        mergeConfigOptions(conversation.options, state.defaultOptions)
    }
    val modelOption = activeOptions.firstOrNull { it.isModel }
    val modelLabel = modelOption?.let { opt ->
        opt.choices.firstOrNull { it.id == opt.current }?.label ?: opt.current
    } ?: room.model ?: state.agent?.appName ?: "Модель"
    val currentPermMode = room.permissionMode
        ?: normalizePermissionModeId(activeOptions.firstOrNull { it.id == "permission_mode" }?.current)
        ?: if (room.autoApprove) "full" else null
    val permBadge = permissionModeBadge(currentPermMode)

    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val loaded = withContext(Dispatchers.IO) { uris.mapNotNull { readImageAttachment(context, it) } }
            if (loaded.isEmpty()) Toast.makeText(context, "Не удалось прочитать изображение", Toast.LENGTH_SHORT).show()
            else attachments = attachments + loaded
        }
    }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val results = withContext(Dispatchers.IO) { uris.map { readFileAttachment(context, it) } }
            val loaded = results.mapNotNull { it.first }
            val errorMsg = results.firstNotNullOfOrNull { it.second }
            if (errorMsg != null) Toast.makeText(context, errorMsg, Toast.LENGTH_LONG).show()
            if (loaded.isNotEmpty()) attachments = attachments + loaded
        }
    }

    val speechLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val spoken = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
            if (!spoken.isNullOrBlank()) {
                text = if (text.isBlank()) spoken else "${text.trimEnd()} $spoken"
            }
        }
    }

    val browseApps = {
        focus.clearFocus()
        openDrawer()
    }
    val showScrollBottom by remember { derivedStateOf { list.firstVisibleItemIndex > 1 } }

    Scaffold(
        topBar = {
            Column {
                TopAppBar(
                    title = {
                        Surface(
                            onClick = browseApps,
                            shape = CircleShape,
                            color = MaterialTheme.colorScheme.surfaceContainerHigh,
                        ) {
                            Row(
                                Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(state.agent?.appName ?: "Приложение", maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.labelLarge, modifier = Modifier.widthIn(max = 148.dp))
                                Icon(Icons.Default.KeyboardArrowDown, "Выбрать приложение", Modifier.size(16.dp))
                            }
                        }
                    },
                    navigationIcon = {
                        IconButton(onClick = vm::backToList) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Назад к чатам") }
                    },
                    actions = {
                        state.quota?.takeIf { it.windows.isNotEmpty() || !it.creditsBalance.isNullOrBlank() }?.let { quota ->
                            val mainWin = selectQuotaChipWindow(quota, modelLabel)
                            val isExhausted = quota.exhausted || (mainWin != null && mainWin.usedPercent >= 100)
                            val isHigh = mainWin != null && mainWin.usedPercent >= 80
                            val isBalanceOnly = mainWin == null && !quota.creditsBalance.isNullOrBlank()
                            val chipLabel = when {
                                isBalanceOnly -> quota.creditsBalance!!
                                isExhausted -> "Лимит 0%"
                                mainWin != null -> shortQuotaChipLabel(mainWin)
                                else -> ""
                            }
                            if (chipLabel.isNotBlank()) {
                                Surface(
                                    onClick = { optionsSheet = true },
                                    shape = CircleShape,
                                    color = when {
                                        isExhausted -> Color(0xFF3B1D1D)
                                        isBalanceOnly -> Color(0xFF172E2B)
                                        isHigh -> Color(0xFF362916)
                                        else -> MaterialTheme.colorScheme.surfaceContainerHigh
                                    },
                                ) {
                                    Text(
                                        chipLabel,
                                        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = when {
                                            isExhausted -> Color(0xFFFCA5A5)
                                            isBalanceOnly -> Color(0xFF5EEAD4)
                                            isHigh -> Color(0xFFFCD34D)
                                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                                        },
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                        if (permBadge != null) {
                            val isPermissive = currentPermMode == "full" || currentPermMode == "project"
                            Surface(
                                onClick = { optionsSheet = true },
                                shape = CircleShape,
                                color = if (isPermissive) Color(0xFF1A3429) else MaterialTheme.colorScheme.surfaceContainerHigh,
                            ) {
                                Text(
                                    permBadge,
                                    Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (isPermissive) Color(0xFF6EE7B7) else MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                        Box {
                            IconButton(onClick = { menu = true }) { Icon(Icons.Default.MoreVert, "Меню чата") }
                            DropdownMenu(menu, onDismissRequest = { menu = false }) {
                                DropdownMenuItem(text = { Text("Переименовать чат") }, enabled = state.online && !state.busy,
                                    onClick = { menu = false; renameChatDialog = true })
                                DropdownMenuItem(text = { Text("Модель, права и субагенты") }, onClick = { menu = false; optionsSheet = true })
                                DropdownMenuItem(text = { Text("Изменения Git") }, onClick = { menu = false; vm.loadGitSummary(); gitSheet = true })
                                DropdownMenuItem(text = { Text("Открыть боковое меню") }, onClick = { menu = false; browseApps() })
                                DropdownMenuItem(text = { Text("Обновить чат") }, enabled = state.online && !state.busy && !state.prompting,
                                    onClick = { menu = false; vm.refresh() })
                                state.agent?.takeIf { it.agent.capabilities.webUi }?.let { agent ->
                                    DropdownMenuItem(text = { Text("Полный интерфейс") }, onClick = { menu = false; openWeb(agent.key) })
                                }
                            }
                        }
                    },
                )
                val hostLabel = state.activeHost?.name
                val projectLabel = workspaceName(room.cwd)
                val contextText = listOfNotNull(hostLabel, projectLabel, room.title).joinToString(" · ")
                Text(
                    contextText,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding().padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val activeQuota = state.quota
            if (activeQuota?.exhausted == true) {
                Surface(color = Color(0xFF2B1B19), shape = DeckCardShape, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            "Лимит использования исчерпан",
                            style = MaterialTheme.typography.titleSmall,
                            color = Color(0xFFFCA5A5),
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            formatQuotaReset(activeQuota.resetsAt)?.let { "Доступ восстановится $it" }
                                ?: activeQuota.summary
                                ?: "Дождитесь обновления лимита или выберите другую модель.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        if (activeQuota.windows.isNotEmpty()) {
                            SecondaryText(activeQuota.windows.joinToString(" · ") { "${it.label}: ${it.usedPercent}%" })
                        }
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            FilledTonalButton(onClick = { optionsSheet = true }) { Text("Сменить модель / лимиты") }
                            if (state.online && !state.busy) {
                                TextButton(onClick = vm::refresh) { Text("Обновить") }
                            }
                        }
                    }
                }
            }
            if (activeQuota?.warning == true && activeQuota.exhausted != true) {
                Surface(color = Color(0xFF352A15), shape = DeckCardShape, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Лимит скоро закончится", style = MaterialTheme.typography.titleSmall, color = Color(0xFFFCD34D), fontWeight = FontWeight.SemiBold)
                        Text(activeQuota.warningMessage ?: "Лимит использования почти исчерпан.", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            activeQuota?.autoContinue?.let { auto ->
                if (auto.scheduledAt != null || auto.status == "resuming") {
                    Surface(color = Color(0xFF1B2438), shape = DeckCardShape, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(if (auto.status == "resuming") "Автопродолжение выполняется…" else "Автопродолжение запланировано", style = MaterialTheme.typography.titleSmall, color = Color(0xFF93C5FD), fontWeight = FontWeight.SemiBold)
                            val whenText = formatQuotaReset(auto.scheduledAt)
                            if (auto.status != "resuming") {
                                Text(listOfNotNull(auto.reason, whenText?.let { "Продолжу $it" }).joinToString(" · "), style = MaterialTheme.typography.bodySmall)
                            }
                            if (auto.attempts != null) SecondaryText("Попытка " + auto.attempts)
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (auto.status != "resuming") TextButton(onClick = vm::resumeAutoContinueNow) { Text("Продолжить сейчас") }
                                TextButton(onClick = vm::cancelAutoContinue) { Text("Отменить автопродолжение") }
                            }
                        }
                    }
                }
            }
            val hideDuplicateLimitError = activeQuota?.exhausted == true && state.error?.contains("лимит", ignoreCase = true) == true
            if (!hideDuplicateLimitError) {
                ErrorText(state.error)
            }
            if (state.approvals.isNotEmpty()) {
                PendingApprovalBanner(
                    approvals = state.approvals,
                    currentSessionId = room.sessionId,
                    onOpen = vm::reopenApproval,
                    onReject = { vm.answer(it, null) },
                )
            }
            if (room.readOnly) Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = DeckCardShape) {
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ListNotice("Только чтение", room.notice ?: "Отправка сообщений для этого чата недоступна.")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (room.canTakeover && state.online && !state.busy) {
                            Button(onClick = vm::takeoverCurrentChat) { Text("Продолжить здесь (закрыть на ПК)") }
                        }
                        if (room.canFork && state.online && !state.busy) {
                            FilledTonalButton(onClick = vm::forkCurrentChat) { Text("Продолжить в копии") }
                        }
                        if (state.online && !state.busy) TextButton(onClick = vm::refresh) { Text("Проверить снова") }
                    }
                }
            }
            if (!room.readOnly && !room.notice.isNullOrBlank()) {
                Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = DeckCardShape, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        room.notice,
                        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (state.error != null && room.sessionId == null && state.online && !state.busy) {
                TextButton(onClick = vm::refresh) { Text("Повторить открытие") }
            }
            if (!state.online) SecondaryText(if (state.reconnecting) "Восстанавливаем соединение…" else "Подключение к приложению…")
            if (state.busy || state.prompting || !state.online) LinearProgressIndicator(Modifier.fillMaxWidth())

            val displayRows = remember(conversation.items, state.prompting) {
                groupChatItems(conversation.items, state.prompting)
            }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LazyColumn(
                    state = list, modifier = Modifier.fillMaxSize(), reverseLayout = true,
                    verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.Top),
                ) {
                    item(key = "footer") {
                        if (state.prompting) SecondaryText(if (state.stopping) "Останавливаем ответ…" else "Готовим ответ…")
                        conversation.stopReason?.takeUnless { it == "end_turn" }?.let { SecondaryText(stopLabel(it)) }
                        if (room.sessionId != null && conversation.items.isEmpty() && !state.prompting && !room.readOnly) {
                            ListNotice("Напишите первое сообщение")
                        }
                        Spacer(Modifier.height(1.dp))
                    }
                    items(displayRows.size, key = { reversed ->
                        when (val row = displayRows[displayRows.lastIndex - reversed]) {
                            is ChatDisplayRow.ActivityGroup -> row.key
                            is ChatDisplayRow.Message -> "msg:${row.index}"
                        }
                    }) { reversed ->
                        when (val row = displayRows[displayRows.lastIndex - reversed]) {
                            is ChatDisplayRow.ActivityGroup -> ActivityGroupCard(row)
                            is ChatDisplayRow.Message -> {
                                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                                    Box(Modifier.fillMaxWidth(if (row.item.role == "user") .88f else 1f)) {
                                        ChatRow(
                                            item = row.item,
                                            plainAssistant = true,
                                            onAddContext = if (!room.readOnly) { quote, role -> vm.addContextNote(quote, role) } else null,
                                            onBranch = if (state.online && !state.busy && !state.prompting) { quote, fullText, role ->
                                                vm.branchCurrentChat(quote = quote, messageText = fullText, messageRole = role)
                                            } else null,
                                        )
                                    }
                                }
                            }
                        }
                    }
                    if (room.truncated) item {
                        SecondaryText("Показаны последние сообщения")
                    }
                }
                if (showScrollBottom) {
                    SmallFloatingActionButton(
                        onClick = { scope.launch { list.animateScrollToItem(0) } },
                        modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp),
                        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                    ) {
                        Icon(Icons.Default.KeyboardArrowDown, "В конец чата")
                    }
                }
            }

            if (!room.readOnly) Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = DeckCardShape,
                modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp)) {
                Column(Modifier.padding(horizontal = 8.dp, vertical = 4.dp)) {
                    if (state.contextNotes.isNotEmpty()) {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            state.contextNotes.forEachIndexed { idx, note ->
                                Surface(
                                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                                    shape = RoundedCornerShape(10.dp),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Row(
                                        Modifier.fillMaxWidth().padding(start = 8.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Box(
                                            Modifier.width(3.dp).height(30.dp)
                                                .clip(RoundedCornerShape(2.dp))
                                                .background(MaterialTheme.colorScheme.primary),
                                        )
                                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                            Text(
                                                if (state.contextNotes.size > 1) "Контекст #${idx + 1}" else "Заметка по тексту",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.primary,
                                            )
                                            Text(
                                                note.text,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                        IconButton(onClick = { vm.removeContextNote(note.id) }, Modifier.size(24.dp)) {
                                            Icon(Icons.Default.Close, "Убрать заметку", Modifier.size(14.dp))
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (attachments.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            attachments.forEach { item ->
                                val thumb = remember(item.id, item.base64Data) {
                                    if (item.isImage && !item.base64Data.isNullOrBlank()) {
                                        decodeBase64Image("draft:${item.id}", item.base64Data, 256)
                                    } else null
                                }
                                if (thumb != null && item.base64Data != null) {
                                    Box(Modifier.size(68.dp)) {
                                        Image(
                                            bitmap = thumb,
                                            contentDescription = item.name,
                                            contentScale = ContentScale.Crop,
                                            modifier = Modifier
                                                .fillMaxSize()
                                                .clip(RoundedCornerShape(12.dp))
                                                .clickable {
                                                    previewAttachment = ChatImage(item.id, item.base64Data, item.mimeType, item.name)
                                                },
                                        )
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.TopEnd)
                                                .padding(3.dp)
                                                .size(20.dp)
                                                .clip(CircleShape)
                                                .background(Color(0xCC0D0E12))
                                                .clickable { attachments = attachments.filterNot { it.id == item.id } },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Icon(Icons.Default.Close, "Убрать", Modifier.size(13.dp), tint = Color.White)
                                        }
                                    }
                                } else {
                                    InputChip(
                                        selected = false,
                                        onClick = {},
                                        label = { Text(item.name, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 140.dp)) },
                                        trailingIcon = {
                                            IconButton(onClick = { attachments = attachments.filterNot { it.id == item.id } }, Modifier.size(18.dp)) {
                                                Icon(Icons.Default.Close, "Убрать", Modifier.size(14.dp))
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                    TextField(text, { text = it }, Modifier.fillMaxWidth(), placeholder = { Text("Сообщение") },
                        maxLines = 6, colors = TextFieldDefaults.colors(
                            focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
                            focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                        ))
                    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 3.dp, bottom = 3.dp),
                        horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Row(Modifier.weight(1f, fill = false), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                            Box {
                                IconButton(onClick = { attachMenu = true }, enabled = ready) {
                                    Icon(painterResource(R.drawable.ic_attach), "Прикрепить", Modifier.size(20.dp))
                                }
                                DropdownMenu(attachMenu, onDismissRequest = { attachMenu = false }) {
                                    DropdownMenuItem(text = { Text("Скриншот / Фото") }, onClick = {
                                        attachMenu = false
                                        imagePicker.launch("image/*")
                                    })
                                    DropdownMenuItem(text = { Text("Файл") }, onClick = {
                                        attachMenu = false
                                        filePicker.launch(arrayOf("*/*"))
                                    })
                                }
                            }
                            IconButton(onClick = {
                                val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                                    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                                    putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ru-RU")
                                    putExtra(RecognizerIntent.EXTRA_PROMPT, "Говорите…")
                                }
                                try {
                                    speechLauncher.launch(intent)
                                } catch (_: ActivityNotFoundException) {
                                    Toast.makeText(context, "Голосовой ввод недоступен на устройстве", Toast.LENGTH_SHORT).show()
                                }
                            }, enabled = ready) {
                                Icon(painterResource(R.drawable.ic_mic), "Голосовой ввод", Modifier.size(20.dp))
                            }
                            AssistChip(onClick = { optionsSheet = true }, label = {
                                Text(modelLabel, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
                            }, trailingIcon = { Icon(Icons.Default.KeyboardArrowDown, "Модель и параметры", Modifier.size(16.dp)) }, shape = CircleShape)
                        }
                        if (state.prompting) OutlinedButton(onClick = vm::stop, enabled = state.online && !state.stopping) {
                            Text("Стоп")
                        } else FilledIconButton(onClick = {
                            if (vm.prompt(text, attachments)) {
                                text = ""
                                attachments = emptyList()
                                focus.clearFocus()
                                scope.launch { list.animateScrollToItem(0) }
                            }
                        }, enabled = ready && (text.isNotBlank() || attachments.isNotEmpty() || state.contextNotes.isNotEmpty())) {
                            Icon(Icons.AutoMirrored.Filled.Send, "Отправить")
                        }
                    }
                }
            }
        }
    }

    if (optionsSheet) {
        ModelAndOptionsSheet(state, room, activeOptions, ready, vm) { optionsSheet = false }
    }
    if (gitSheet) {
        GitDiffSheet(state, vm) {
            gitSheet = false
            vm.clearGitSummary()
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun ModelAndOptionsSheet(
    state: ChatsState,
    room: ChatRoom,
    options: List<ConfigOption>,
    ready: Boolean,
    vm: ChatsViewModel,
    dismiss: () -> Unit,
) {
    val modelOption = options.firstOrNull { it.isModel }
    val nonModelOptions = options.filter { !it.isModel && it.id != "permission_mode" && it.choices.isNotEmpty() }
    val activePermMode = room.permissionMode
        ?: normalizePermissionModeId(options.firstOrNull { it.id == "permission_mode" }?.current)
        ?: if (room.autoApprove) "full" else "ask_major"
    val subSettings = state.subagentSettings
    var subEnabled by remember(subSettings) { mutableStateOf(subSettings?.enabled ?: false) }
    var subSelected by remember(subSettings) {
        mutableStateOf(subSettings?.allowedModels?.map { "${it.provider}:${it.model}" }?.toSet() ?: emptySet())
    }

    ModalBottomSheet(
        onDismissRequest = dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text("Параметры сессии", style = MaterialTheme.typography.headlineSmall)

            state.quota?.takeIf { it.windows.isNotEmpty() || !it.creditsBalance.isNullOrBlank() }?.let { quota ->
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        if (quota.windows.isNotEmpty()) "Лимиты использования" else "Баланс аккаунта",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    quota.planType?.takeIf(String::isNotBlank)?.let { plan ->
                        Surface(shape = CircleShape, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                            Text(
                                plan.uppercase(),
                                Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                style = MaterialTheme.typography.labelSmall,
                            )
                        }
                    }
                }
                Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(14.dp)) {
                    Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (!quota.creditsBalance.isNullOrBlank()) {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text("Доступный баланс", style = MaterialTheme.typography.titleSmall)
                                    quota.summary?.takeIf(String::isNotBlank)?.let { SecondaryText(it) }
                                }
                                Text(
                                    quota.creditsBalance,
                                    style = MaterialTheme.typography.headlineSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (quota.exhausted) Color(0xFFFCA5A5) else Color(0xFF5EEAD4),
                                )
                            }
                        }
                        quota.windows.forEach { w ->
                            val remaining = (100 - w.usedPercent).coerceAtLeast(0)
                            val barColor = when {
                                w.usedPercent >= 100 -> Color(0xFFF87171)
                                w.usedPercent >= 80 -> Color(0xFFFBBF24)
                                else -> MaterialTheme.colorScheme.primary
                            }
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(w.label, style = MaterialTheme.typography.titleSmall)
                                    Text(
                                        "${w.usedPercent}% · осталось $remaining%",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (w.usedPercent >= 100) Color(0xFFFCA5A5) else MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                LinearProgressIndicator(
                                    progress = { (w.usedPercent / 100f).coerceIn(0f, 1f) },
                                    modifier = Modifier.fillMaxWidth(),
                                    color = barColor,
                                    trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                                )
                                formatQuotaReset(w.resetsAt)?.let { reset ->
                                    SecondaryText("Обновится $reset")
                                }
                            }
                        }
                    }
                }
            }

            state.quota?.let { quota ->
                val auto = quota.autoContinue
                if (quota.warning == true || auto != null) {
                    Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(14.dp)) {
                        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f).padding(end = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text("Автопродолжение при лимите", style = MaterialTheme.typography.titleSmall)
                                    SecondaryText("Продолжить задачу после обновления лимита")
                                }
                                Switch(
                                    checked = auto?.enabled ?: true,
                                    onCheckedChange = { vm.setAutoContinue(it) },
                                    enabled = state.online && !state.busy && !room.readOnly,
                                )
                            }
                            quota.warningMessage?.takeIf { it.isNotBlank() }?.let { message ->
                                Text(message, style = MaterialTheme.typography.bodySmall, color = Color(0xFFFCD34D))
                            }
                            auto?.let { item ->
                                if (item.scheduledAt != null || item.status == "resuming") {
                                    val whenText = formatQuotaReset(item.scheduledAt)
                                    SecondaryText(
                                        if (item.status == "resuming") "Продолжаю задачу…"
                                        else listOfNotNull(item.reason, whenText?.let { "Продолжу $it" }).joinToString(" · "),
                                    )
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        if (item.status != "resuming") TextButton(onClick = vm::resumeAutoContinueNow) { Text("Продолжить сейчас") }
                                        TextButton(onClick = vm::cancelAutoContinue) { Text("Отменить") }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Text("Режим разрешений", style = MaterialTheme.typography.titleMedium)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                PERMISSION_MODES.forEach { preset ->
                    val selected = activePermMode == preset.id
                    Surface(
                        onClick = { vm.setPermissionMode(preset.id) },
                        enabled = state.online && !state.busy && !room.readOnly,
                        shape = RoundedCornerShape(14.dp),
                        color = if (selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainer,
                    ) {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(Modifier.weight(1f).padding(end = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(preset.title, style = MaterialTheme.typography.titleSmall)
                                Text(
                                    preset.description,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (selected) {
                                Icon(Icons.Default.Check, "Выбран", Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
                            }
                        }
                    }
                }
            }

            if (modelOption != null && modelOption.choices.isNotEmpty()) {
                Text("Модель", style = MaterialTheme.typography.titleMedium)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    var lastGroup: String? = null
                    modelOption.choices.forEach { choice ->
                        if (choice.group != null && choice.group != lastGroup) {
                            lastGroup = choice.group
                            Text(
                                choice.group,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.padding(top = 6.dp, bottom = 2.dp, start = 4.dp),
                            )
                        }
                        val selected = choice.id == modelOption.current
                        Surface(
                            onClick = { vm.setOption(modelOption, choice) },
                            enabled = ready,
                            shape = RoundedCornerShape(12.dp),
                            color = if (selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainer,
                        ) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(choice.label, Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                                if (selected) Icon(Icons.Default.Check, "Выбрана", Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
                            }
                        }
                    }
                }
            } else {
                SecondaryText("Текущая модель: ${room.model ?: "По умолчанию"}")
            }

            nonModelOptions.forEach { option ->
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(option.label(), style = MaterialTheme.typography.titleMedium)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        option.choices.forEach { choice ->
                            FilterChip(
                                selected = choice.id == option.current,
                                onClick = { vm.setOption(option, choice) },
                                enabled = ready,
                                label = { Text(choice.label) },
                            )
                        }
                    }
                }
            }

            if (subSettings != null && subSettings.availableModels.isNotEmpty()) {
                HorizontalDivider()
                Text("Субагенты и модели", style = MaterialTheme.typography.titleMedium)
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Разрешить выбор моделей субагентами", Modifier.weight(1f))
                    Switch(
                        checked = subEnabled,
                        onCheckedChange = {
                            subEnabled = it
                            val refs = subSettings.availableModels.filter { m -> "${m.provider}:${m.model}" in subSelected }
                            vm.updateSubagents(it, refs)
                        },
                        enabled = state.online && !state.busy,
                    )
                }
                if (subEnabled) {
                    SecondaryText("Допустимые модели для субагентов:")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        subSettings.availableModels.forEach { ref ->
                            val key = "${ref.provider}:${ref.model}"
                            val chosen = key in subSelected
                            FilterChip(
                                selected = chosen,
                                onClick = {
                                    val next = if (chosen) subSelected - key else subSelected + key
                                    subSelected = next
                                    val refs = subSettings.availableModels.filter { "${it.provider}:${it.model}" in next }
                                    vm.updateSubagents(subEnabled, refs)
                                },
                                enabled = state.online && !state.busy,
                                label = { Text(ref.label ?: ref.model, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun GitDiffSheet(state: ChatsState, vm: ChatsViewModel, dismiss: () -> Unit) {
    val context = LocalContext.current
    val summary = state.gitSummary
    ModalBottomSheet(
        onDismissRequest = dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("Изменения Git", style = MaterialTheme.typography.headlineSmall)
                TextButton(onClick = vm::loadGitSummary, enabled = !state.gitBusy) { Text("Обновить") }
            }
            if (state.gitBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
            ErrorText(state.gitError)
            if (summary != null) {
                Text("Ветка: ${summary.branch}", style = MaterialTheme.typography.titleMedium)
                if (summary.clean) {
                    SecondaryText("Рабочее дерево чистое — локальных изменений нет.")
                } else {
                    if (summary.status.isNotBlank()) {
                        Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(12.dp)) {
                            SelectionContainer {
                                Text(summary.status, Modifier.fillMaxWidth().padding(12.dp), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                    if (summary.diff.isNotBlank()) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Text("Diff", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            TextButton(onClick = { copyToClipboard(context, "Git diff", summary.diff) }) { Text("Копировать") }
                        }
                        Surface(color = Color(0xFF15171D), shape = RoundedCornerShape(12.dp)) {
                            Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(12.dp)) {
                                SelectionContainer {
                                    Text(summary.diff, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class PermissionPreset(val id: String, val title: String, val description: String)

private val PERMISSION_MODES = listOf(
    PermissionPreset("plan", "По плану", "Только анализ и составление плана без изменений"),
    PermissionPreset("ask_all", "Всегда спрашивать", "Подтверждать каждое действие и команду"),
    PermissionPreset("ask_major", "Основные разрешения", "Авто для чтения и правок, спрашивать команды и удаление"),
    PermissionPreset("project", "В рамках проекта", "Авто для чтения и правок внутри папки проекта; команды и удаление — с подтверждением"),
    PermissionPreset("full", "Разрешать полностью", "Автоматически разрешать любые действия"),
)

internal fun permissionModeBadge(mode: String?): String? = when (mode) {
    "plan" -> "План"
    "ask_all" -> "Спрашивать"
    "ask_major" -> "Основные"
    "project" -> "Проект ✓"
    "full" -> "Авто ✓"
    else -> null
}

private fun queryDisplayName(context: Context, uri: Uri, fallback: String): String {
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) return cursor.getString(idx) ?: fallback
        }
    }
    return fallback
}

private fun readImageAttachment(context: Context, uri: Uri): PendingAttachment? = runCatching {
    val name = queryDisplayName(context, uri, "screenshot.jpg")
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
    var sample = 1
    while (maxDim / sample > 1920) sample *= 2
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
    val decoded = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decodeOpts) } ?: return null
    val scaled = if (maxOf(decoded.width, decoded.height) > 1920) {
        val ratio = 1920f / maxOf(decoded.width, decoded.height)
        Bitmap.createScaledBitmap(decoded, (decoded.width * ratio).toInt().coerceAtLeast(1), (decoded.height * ratio).toInt().coerceAtLeast(1), true)
    } else decoded
    val out = ByteArrayOutputStream()
    scaled.compress(Bitmap.CompressFormat.JPEG, 82, out)
    if (scaled !== decoded) scaled.recycle()
    decoded.recycle()
    val bytes = out.toByteArray()
    PendingAttachment(
        id = UUID.randomUUID().toString(),
        name = name,
        mimeType = "image/jpeg",
        sizeBytes = bytes.size.toLong(),
        isImage = true,
        base64Data = Base64.encodeToString(bytes, Base64.NO_WRAP),
    )
}.getOrNull()

private fun readFileAttachment(context: Context, uri: Uri): Pair<PendingAttachment?, String?> = runCatching {
    val name = queryDisplayName(context, uri, "file.bin")
    val mime = context.contentResolver.getType(uri) ?: "application/octet-stream"
    if (mime.startsWith("image/")) {
        return@runCatching readImageAttachment(context, uri) to null
    }
    val bytes = context.contentResolver.openInputStream(uri)?.use { input ->
        val buffer = ByteArrayOutputStream()
        val chunk = ByteArray(8192)
        var total = 0
        while (true) {
            val read = input.read(chunk)
            if (read <= 0) break
            total += read
            if (total > 8 * 1024 * 1024) return@runCatching null to "Файл «$name» больше 8 МБ"
            buffer.write(chunk, 0, read)
        }
        buffer.toByteArray()
    } ?: return@runCatching null to "Не удалось прочитать «$name»"

    val isText = (mime.startsWith("text/") || mime in listOf("application/json", "application/xml", "application/x-yaml")) &&
        bytes.size <= 48 * 1024 && !bytes.contains(0)
    PendingAttachment(
        id = UUID.randomUUID().toString(),
        name = name,
        mimeType = mime,
        sizeBytes = bytes.size.toLong(),
        isImage = false,
        base64Data = if (isText) null else Base64.encodeToString(bytes, Base64.NO_WRAP),
        textContent = if (isText) bytes.toString(Charsets.UTF_8) else null,
    ) to null
}.getOrElse { null to "Не удалось открыть файл" }
