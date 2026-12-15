package com.agentdeck.app

import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

@Composable
internal fun AcpScreen(vm: AcpViewModel, agent: Agent?, agentId: String, back: () -> Unit) {
    val state = vm.state.observe()
    val session = state.session
    val inChat = session != null
    var chooseWorkspace by rememberSaveable { mutableStateOf(false) }
    var closeSession by rememberSaveable { mutableStateOf(false) }
    val workspaces = agent?.allowedWorkspaces.orEmpty()
    val navigateBack = if (inChat) vm::backToSessions else back
    BackHandler(enabled = inChat, onBack = navigateBack)
    Frame(session?.title ?: if (inChat) agent?.name ?: agentId else "Сессии", navigateBack, actions = {
        if (inChat) {
            TextButton(onClick = { closeSession = true }, enabled = state.online && !state.busy && !state.prompting) { Text("Закрыть сессию") }
        } else {
            TextButton(onClick = vm::refresh, enabled = state.online && !state.busy) { Text("Обновить") }
        }
    }) {
        if (inChat) {
            key(session?.sessionId) { ConversationScreen(state, vm) }
        } else {
            LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item {
                    ErrorText(state.error)
                    if (!state.online) Text("Подключение к агенту…")
                    Button(onClick = { chooseWorkspace = true }, enabled = state.online && !state.busy && workspaces.isNotEmpty()) {
                        Text("Новая сессия")
                    }
                    if (state.online && workspaces.isEmpty()) Text("Агент не сообщил разрешённые рабочие каталоги")
                    if (state.online && state.sessions.isEmpty()) Text("Список сессий пуст")
                }
                items(state.sessions) { item ->
                    Card(onClick = { vm.resume(item) }, enabled = state.online && !state.busy, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp)) {
                            Text(item.title ?: item.sessionId, style = MaterialTheme.typography.titleMedium)
                            Text(item.cwd)
                            item.updatedAt?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
            }
        }
    }
    if (chooseWorkspace) {
        AlertDialog(onDismissRequest = { chooseWorkspace = false }, title = { Text("Рабочий каталог") },
            text = {
                LazyColumn {
                    items(workspaces) { cwd ->
                        TextButton(onClick = { chooseWorkspace = false; vm.create(cwd) }) { Text(cwd) }
                    }
                }
            }, confirmButton = { TextButton(onClick = { chooseWorkspace = false }) { Text("Отмена") } })
    }
    if (closeSession) Confirm("Закрыть сессию у агента?", "Закрыть", { closeSession = false }) {
        closeSession = false
        vm.closeSession()
    }
    var minimizedApprovals by remember { mutableStateOf<Set<String>>(emptySet()) }
    state.approvals.firstOrNull { it.id.content !in minimizedApprovals }?.let { approval ->
        ApprovalDialog(
            approval = approval,
            answer = vm::answer,
            dismiss = { minimizedApprovals = minimizedApprovals + approval.id.content },
        )
    }
}

@Composable
internal fun PendingApprovalBanner(
    approvals: List<Approval>,
    currentSessionId: String?,
    onOpen: (Approval) -> Unit,
    onReject: (Approval) -> Unit,
    modifier: Modifier = Modifier,
) {
    val primary = approvals.firstOrNull { currentSessionId != null && it.sessionId == currentSessionId }
        ?: approvals.firstOrNull()
        ?: return
    val otherChat = currentSessionId != null && primary.sessionId != null && primary.sessionId != currentSessionId
    Surface(
        modifier = modifier.fillMaxWidth(),
        color = Color(0xFF33260F),
        shape = MaterialTheme.shapes.medium,
        border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFFF59E0B).copy(alpha = 0.65f)),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    buildString {
                        append("Требуется разрешение")
                        if (approvals.size > 1) append(" (${approvals.size})")
                        if (otherChat) append(" · другой чат")
                    },
                    style = MaterialTheme.typography.labelLarge,
                    color = Color(0xFFFBBF24),
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                primary.title,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { onOpen(primary) }) { Text("Открыть запрос") }
                TextButton(onClick = { onReject(primary) }) { Text("Отклонить", color = MaterialTheme.colorScheme.error) }
            }
        }
    }
}

@Composable
internal fun ApprovalDialog(
    approval: Approval,
    answer: (Approval, Choice?) -> Unit,
    dismiss: () -> Unit = {},
    allowAll: ((Approval) -> Unit)? = null,
    allowProject: ((Approval) -> Unit)? = null,
) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Запрос разрешения") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(approval.title)
                approval.choices.forEach { choice ->
                    OutlinedButton(onClick = { answer(approval, choice) }, modifier = Modifier.fillMaxWidth()) {
                        Text(choice.label)
                    }
                }
                if (allowProject != null) {
                    FilledTonalButton(
                        onClick = { allowProject(approval) },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Разрешать в рамках проекта") }
                }
                if (allowAll != null) {
                    OutlinedButton(
                        onClick = { allowAll(approval) },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Разрешать полностью (для чата)") }
                }
            }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Свернуть") } },
        confirmButton = {
            TextButton(onClick = { answer(approval, null) }) {
                Text("Отклонить", color = MaterialTheme.colorScheme.error)
            }
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConversationScreen(state: AcpState, vm: AcpViewModel) {
    val chat = state.chat
    var text by rememberSaveable { mutableStateOf("") }
    val list = rememberLazyListState()
    val canSend = state.online && !state.busy && !state.prompting
    var follow by remember { mutableStateOf(true) }
    LaunchedEffect(list.isScrollInProgress) {
        if (!list.isScrollInProgress && list.layoutInfo.totalItemsCount > 0) follow = !list.canScrollForward
    }
    LaunchedEffect(chat.items, chat.stopReason, chat.usage) {
        if (follow && !list.isScrollInProgress) list.scrollToItem(chat.items.size)
    }
    Column(Modifier.fillMaxSize().imePadding(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        ErrorText(state.error)
        if (!state.online) Text("Агент не в сети")
        if (chat.options.any { it.choices.isNotEmpty() }) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                chat.options.filter { it.choices.isNotEmpty() }.forEach { option ->
                    Picker(option.choices, option.current, option.label(), canSend) { vm.setOption(option, it) }
                }
            }
        }
        val displayRows = remember(chat.items, state.prompting) { groupChatItems(chat.items, state.prompting) }
        LazyColumn(state = list, modifier = Modifier.weight(1f).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(displayRows, key = { row ->
                when (row) {
                    is ChatDisplayRow.ActivityGroup -> row.key
                    is ChatDisplayRow.Message -> "msg:${row.index}"
                }
            }) { row ->
                when (row) {
                    is ChatDisplayRow.ActivityGroup -> ActivityGroupCard(row)
                    is ChatDisplayRow.Message -> ChatRow(row.item)
                }
            }
            item {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    chat.usage?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    chat.stopReason?.let { Text(stopLabel(it), style = MaterialTheme.typography.bodySmall) }
                    Spacer(Modifier.height(1.dp))
                }
            }
        }
        if (state.prompting || state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        Field(text, { text = it }, "Сообщение", multiline = true)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 8.dp)) {
            Button(onClick = { if (vm.prompt(text)) { text = ""; follow = true } }, enabled = canSend && text.isNotBlank()) { Text("Отправить") }
            OutlinedButton(onClick = vm::cancelPrompt, enabled = state.online && !state.busy) { Text("Прервать ответ") }
        }
    }
}

@Composable
internal fun Picker(choices: List<Choice>, selected: String?, label: String, enabled: Boolean, chip: Boolean = false, pick: (Choice) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        val title = choices.firstOrNull { it.id == selected }?.let { "$label · ${it.label}" } ?: label
        if (chip) AssistChip(onClick = { open = true }, enabled = enabled, label = {
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
        })
        else OutlinedButton(onClick = { open = true }, enabled = enabled) {
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            choices.forEach { choice ->
                DropdownMenuItem(text = { Text(choice.label) }, onClick = { open = false; pick(choice) })
            }
        }
    }
}

private val imageBitmapCache = LruCache<String, ImageBitmap>(36)

internal fun decodeBase64Image(cacheKey: String, base64: String, maxDimPx: Int): ImageBitmap? {
    val fullKey = "$cacheKey@$maxDimPx"
    imageBitmapCache.get(fullKey)?.let { return it }
    return runCatching {
        val bytes = Base64.decode(base64, Base64.DEFAULT)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
        var sample = 1
        while (maxDim / sample > maxDimPx) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
        if (bmp != null) imageBitmapCache.put(fullKey, bmp)
        bmp
    }.getOrNull()
}

@Composable
internal fun FullscreenImageDialog(image: ChatImage, onDismiss: () -> Unit) {
    val bitmap = remember(image.id, image.base64Data) {
        decodeBase64Image("full:${image.id}", image.base64Data, 1920)
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().background(Color(0xEE08090C)).clickable(onClick = onDismiss),
        ) {
            if (bitmap != null) {
                Image(
                    bitmap = bitmap,
                    contentDescription = image.name ?: "Изображение",
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize().padding(16.dp).align(Alignment.Center),
                )
            } else {
                Text("Не удалось отобразить изображение", Modifier.align(Alignment.Center), color = Color.White)
            }
            Row(
                Modifier.fillMaxWidth().align(Alignment.TopCenter).padding(horizontal = 16.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    image.name ?: "Изображение",
                    color = Color.White,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).padding(end = 12.dp),
                )
                FilledTonalIconButton(onClick = onDismiss) {
                    Icon(Icons.Default.Close, "Закрыть")
                }
            }
        }
    }
}

@Composable
internal fun ChatImageGallery(images: List<ChatImage>, onClick: (ChatImage) -> Unit) {
    if (images.isEmpty()) return
    if (images.size == 1) {
        val img = images.first()
        val bitmap = remember(img.id, img.base64Data) { decodeBase64Image("chat:${img.id}", img.base64Data, 720) }
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = img.name ?: "Изображение",
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 120.dp, max = 240.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable { onClick(img) },
            )
        }
    } else {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            images.forEach { img ->
                val bitmap = remember(img.id, img.base64Data) { decodeBase64Image("chat:${img.id}", img.base64Data, 420) }
                if (bitmap != null) {
                    Image(
                        bitmap = bitmap,
                        contentDescription = img.name ?: "Изображение",
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(112.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .clickable { onClick(img) },
                    )
                }
            }
        }
    }
}

@Composable
internal fun ChatRow(item: ChatItem, plainAssistant: Boolean = false) {
    var previewImage by remember { mutableStateOf<ChatImage?>(null) }
    previewImage?.let { img -> FullscreenImageDialog(img) { previewImage = null } }

    if (plainAssistant && item is ChatItem.Text && item.role == "assistant") {
        val context = LocalContext.current
        Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (item.images.isNotEmpty()) {
                ChatImageGallery(item.images) { previewImage = it }
            }
            if (item.text.isNotBlank()) {
                MarkdownMessage(item.text, Modifier.fillMaxWidth())
            }
            if (item.text.length > 24) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(
                        onClick = { copyToClipboard(context, "Ответ", item.text) },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        modifier = Modifier.height(26.dp),
                    ) { Text("Копировать", style = MaterialTheme.typography.labelSmall) }
                }
            }
        }
        return
    }
    when (item) {
        is ChatItem.Text -> {
            val thinking = item.role == "thinking"
            var expanded by rememberSaveable { mutableStateOf(false) }
            Card(Modifier.fillMaxWidth(), shape = DeckCardShape, colors = CardDefaults.cardColors(containerColor =
                if (item.role == "user") MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant)) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    val title = when (item.role) {
                        "user" -> "Вы"
                        "thinking" -> "Рассуждение"
                        "system" -> "Система"
                        "tool" -> "Инструмент"
                        else -> "Агент"
                    }
                    if (thinking) TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Свернуть рассуждение" else title) }
                    else Text(title, style = MaterialTheme.typography.labelLarge)
                    if (!thinking || expanded) {
                        if (item.images.isNotEmpty()) {
                            ChatImageGallery(item.images) { previewImage = it }
                        }
                        if (item.text.isNotBlank()) {
                            SelectionContainer {
                                Text(remember(item.text) { chatText(item.text) }, style = MaterialTheme.typography.bodyLarge)
                            }
                        }
                    }
                }
            }
        }
        is ChatItem.Tool -> {
            var expanded by rememberSaveable(item.id) { mutableStateOf(false) }
            OutlinedCard(Modifier.fillMaxWidth(), shape = DeckCardShape) {
                Column(Modifier.padding(12.dp)) {
                    Text(item.title, style = MaterialTheme.typography.titleSmall)
                    val metadata = listOfNotNull(item.name?.takeUnless { it == item.title },
                        toolStatus(item.status).takeIf(String::isNotBlank))
                    if (metadata.isNotEmpty()) Text(metadata.joinToString(" · "), style = MaterialTheme.typography.labelMedium)
                    if (item.detail.isNotBlank()) {
                        TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Свернуть" else "Подробнее") }
                        if (expanded) SelectionContainer { Text(item.detail, fontFamily = FontFamily.Monospace) }
                    }
                }
            }
        }
        is ChatItem.Plan -> OutlinedCard(Modifier.fillMaxWidth(), shape = DeckCardShape) {
            Column(Modifier.padding(12.dp)) {
                Text("План", style = MaterialTheme.typography.titleSmall)
                item.entries.forEach { Text(it) }
            }
        }
    }
}

@Composable
internal fun ActivityGroupCard(group: ChatDisplayRow.ActivityGroup) {
    var expanded by rememberSaveable(group.key) { mutableStateOf(false) }
    val thoughtCount = group.steps.count { it is ChatItem.Text && it.role == "thinking" }
    val tools = group.steps.filterIsInstance<ChatItem.Tool>()
    val planCount = group.steps.count { it is ChatItem.Plan }
    val failedCount = tools.count { it.status == "failed" }
    val activeTool = tools.lastOrNull { it.status in setOf("pending", "in_progress", "running") }

    val headerTitle = when {
        group.inProgress && activeTool != null -> activeTool.title
        group.inProgress && group.steps.lastOrNull() is ChatItem.Text -> "Думает…"
        group.inProgress -> "Выполняет шаги…"
        else -> "Шаги агента"
    }
    val summaryParts = listOfNotNull(
        thoughtCount.takeIf { it > 0 }?.let { pluralRu(it, "рассуждение", "рассуждения", "рассуждений") },
        tools.size.takeIf { it > 0 }?.let { pluralRu(it, "команда", "команды", "команд") },
        planCount.takeIf { it > 0 }?.let { "план" },
        failedCount.takeIf { it > 0 }?.let { pluralRu(it, "ошибка", "ошибки", "ошибок") },
    ).joinToString(" · ")

    OutlinedCard(
        Modifier.fillMaxWidth(),
        shape = DeckCardShape,
        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().clickable { expanded = !expanded }.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (group.inProgress) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                } else {
                    Box(
                        Modifier.size(8.dp).clip(CircleShape).background(
                            if (failedCount > 0) Color(0xFFF87171) else MaterialTheme.colorScheme.primary,
                        ),
                    )
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(headerTitle, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (summaryParts.isNotEmpty()) {
                        Text(
                            summaryParts,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Icon(
                    if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                    contentDescription = if (expanded) "Свернуть шаги" else "Показать шаги",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (expanded) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                group.steps.forEachIndexed { index, step ->
                    if (index > 0) {
                        HorizontalDivider(
                            Modifier.padding(horizontal = 14.dp),
                            color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f),
                        )
                    }
                    when (step) {
                        is ChatItem.Text -> Column(
                            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("Рассуждение", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                            SelectionContainer {
                                Text(
                                    remember(step.text) { chatText(step.text) },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                        is ChatItem.Tool -> {
                            var detailExpanded by rememberSaveable(group.key, step.id, index) { mutableStateOf(false) }
                            Column(
                                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(step.title, style = MaterialTheme.typography.titleSmall)
                                val meta = listOfNotNull(
                                    step.name?.takeUnless { it == step.title },
                                    toolStatus(step.status).takeIf(String::isNotBlank),
                                )
                                if (meta.isNotEmpty()) {
                                    Text(
                                        meta.joinToString(" · "),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (step.detail.isNotBlank()) {
                                    TextButton(
                                        onClick = { detailExpanded = !detailExpanded },
                                        contentPadding = PaddingValues(horizontal = 0.dp, vertical = 2.dp),
                                        modifier = Modifier.heightIn(min = 28.dp),
                                    ) {
                                        Text(if (detailExpanded) "Свернуть" else "Подробнее", style = MaterialTheme.typography.labelMedium)
                                    }
                                    if (detailExpanded) {
                                        SelectionContainer {
                                            Text(step.detail, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                                        }
                                    }
                                }
                            }
                        }
                        is ChatItem.Plan -> Column(
                            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("План", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                            step.entries.forEach { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
                if (group.steps.size >= 3) {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f))
                    TextButton(onClick = { expanded = false }, modifier = Modifier.fillMaxWidth()) {
                        Text("Свернуть шаги")
                    }
                }
            }
        }
    }
}

@Composable
internal fun TasksScreen(vm: TasksViewModel, agent: Agent?, back: () -> Unit) {
    val state = vm.state.observe()
    val action = vm.action.observe()
    var prompt by rememberSaveable { mutableStateOf("") }
    var cwd by rememberSaveable { mutableStateOf<String?>(null) }
    var archive by rememberSaveable { mutableStateOf(false) }
    val workspaces = agent?.allowedWorkspaces.orEmpty()
    val scroll = rememberScrollState()
    val task = state.task
    LaunchedEffect(state.log) { if (scroll.maxValue != Int.MAX_VALUE && !scroll.isScrollInProgress) scroll.scrollTo(scroll.maxValue) }
    Frame(agent?.name ?: "Задачи", back, actions = {
        TextButton(onClick = { archive = true }, enabled = state.archive.isNotEmpty()) { Text("История") }
    }) {
        Column(Modifier.fillMaxSize().imePadding(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ErrorText(action.error ?: state.connectionError)
            if (task != null) {
                Text(listOfNotNull(taskLabel(task.status), state.exitCode?.let { "Код выхода $it" }).joinToString(" · "))
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    SelectionContainer {
                        Text(state.log.ifEmpty { "Журнал пока пуст" },
                            Modifier.fillMaxSize().verticalScroll(scroll), fontFamily = FontFamily.Monospace)
                    }
                }
            } else Spacer(Modifier.weight(1f))
            Field(prompt, { prompt = it }, "Задание агенту", multiline = true)
            if (workspaces.isNotEmpty()) {
                val choices = listOf(Choice("", "По умолчанию")) + workspaces.map { Choice(it, it) }
                Picker(choices, cwd.orEmpty(), "Каталог", !action.busy) { cwd = it.id.ifBlank { null } }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                Button(onClick = { vm.create(prompt, cwd) },
                    enabled = !action.busy && task?.status != "running" && prompt.isNotBlank()) { Text("Запустить") }
                OutlinedButton(onClick = vm::cancel, enabled = !action.busy && task?.status == "running") { Text("Отменить") }
            }
        }
    }
    if (archive) AlertDialog(onDismissRequest = { archive = false }, title = { Text("История задач") },
        text = {
            LazyColumn {
                items(state.archive) { record ->
                    TextButton(onClick = { vm.open(record); archive = false }) {
                        Text("${taskLabel(record.status)} · ${record.prompt.ifBlank { record.id }.take(100)}")
                    }
                }
            }
        }, confirmButton = { TextButton(onClick = { archive = false }) { Text("Закрыть") } })
}

internal val ConfigOption.isModel: Boolean
    get() = category == "model" || id == "model" || name.equals("Model", ignoreCase = true)

internal fun ConfigOption.label(): String = when {
    isModel -> "Модель"
    category == "thought_level" || id in listOf("effort", "reasoning_effort") || name.equals("Reasoning effort", ignoreCase = true) -> "Глубина рассуждения"
    category == "mode" || id == "mode" || name.equals("Mode", ignoreCase = true) -> "Режим"
    category == "permission" || id == "permission_mode" -> "Разрешения"
    category == "subagents" || id in listOf("subagent_mode", "subagent_model_selection") -> "Субагенты"
    else -> name
}

private val codeFence = Regex("(?m)^```.*$")

private fun chatText(text: String) = buildAnnotatedString {
    append(text)
    val monospace = SpanStyle(fontFamily = FontFamily.Monospace)
    var start: Int? = null
    codeFence.findAll(text).forEach { fence ->
        val opening = start
        if (opening == null) start = fence.range.first
        else {
            addStyle(monospace, opening, fence.range.last + 1)
            start = null
        }
    }
    start?.let { addStyle(monospace, it, text.length) }
}
