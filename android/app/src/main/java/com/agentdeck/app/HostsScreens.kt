package com.agentdeck.app

import android.content.Intent
import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp


/** QR for the agentdeck://pair deep link shown on the phone. */
private fun pairingQrBitmap(content: String, size: Int = 720): Bitmap? = try {
    val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(
        content,
        com.google.zxing.BarcodeFormat.QR_CODE,
        size,
        size,
        mapOf(
            com.google.zxing.EncodeHintType.MARGIN to 1,
            com.google.zxing.EncodeHintType.CHARACTER_SET to "UTF-8",
        ),
    )
    val pixels = IntArray(size * size)
    for (y in 0 until size) for (x in 0 until size) {
        pixels[y * size + x] = if (matrix[x, y]) android.graphics.Color.BLACK else android.graphics.Color.WHITE
    }
    Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
} catch (_: Exception) { null }

@Composable
internal fun HostsScreen(vm: HostsViewModel, origin: String, open: (String) -> Unit, openDrawer: () -> Unit) {
    val context = LocalContext.current
    val hosts = vm.hosts.observe()
    val offline = vm.offline.observe()
    val action = vm.action.observe()
    val pairing = vm.pairing.observe()
    val workspaces = vm.workspaces.observe()
    val browse = vm.browseResult.observe()
    val logs = vm.hostLogs.observe()
    var rename by remember { mutableStateOf<Host?>(null) }
    var delete by remember { mutableStateOf<Host?>(null) }
    var editingWorkspacesHost by remember { mutableStateOf<Host?>(null) }
    var logsHost by remember { mutableStateOf<Host?>(null) }

    Frame("Компьютеры", openDrawer = openDrawer) {
        LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item {
                Button(onClick = vm::pair, enabled = !action.busy) { Text("Добавить компьютер") }
                ErrorText(action.error ?: offline)
                if (hosts == null && offline == null) Busy()
                if (hosts?.isEmpty() == true) Text("Подключённых компьютеров пока нет")
            }
            items(hosts.orEmpty()) { host ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(
                                painterResource(hostOsIcon(host.platform)),
                                contentDescription = hostOsLabel(host.platform),
                                modifier = Modifier.size(20.dp),
                                tint = if (host.online) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(host.name, style = MaterialTheme.typography.titleLarge)
                        }
                        Text(listOf(if (host.online) "В сети" else "Не в сети", hostOsLabel(host.platform), host.version)
                            .filter(String::isNotBlank).joinToString(" · "))
                        if (host.agents.isNotEmpty()) Text(host.agents.joinToString { it.name })
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            TextButton(onClick = { open(host.id) }) { Text("Агенты") }
                            TextButton(onClick = {
                                editingWorkspacesHost = host
                                vm.loadWorkspaces(host.id)
                            }, enabled = host.online && !action.busy) { Text("Папки") }
                            TextButton(onClick = {
                                logsHost = host
                                vm.loadLogs(host.id)
                            }, enabled = host.online && !action.busy) { Text("Логи") }
                            TextButton(onClick = { rename = host }, enabled = !action.busy) { Text("Имя") }
                            TextButton(onClick = { delete = host }, enabled = !action.busy) { Text("Удалить") }
                        }
                    }
                }
            }
        }
    }

    pairing?.let { item ->
        var showCli by remember { mutableStateOf(false) }
        var osTab by remember { mutableStateOf("linux") }
        val deepLink = remember(origin, item.code) {
            "agentdeck://pair?relay=" + java.net.URLEncoder.encode(origin, "UTF-8") + "&code=" + java.net.URLEncoder.encode(item.code, "UTF-8")
        }
        val qr = remember(deepLink) { pairingQrBitmap(deepLink) }
        val linuxCommand = "curl -fsSL $origin/download/install-linux.sh | bash -s -- --code ${item.code} --relay $origin"
        val winCommand = "irm $origin/download/install-windows.ps1 -OutFile \$env:TEMP\\install-agentdeck.ps1; powershell -ExecutionPolicy Bypass -File \$env:TEMP\\install-agentdeck.ps1 -Code ${item.code} -Relay $origin"
        val macCommand = item.hostCommandHint.ifBlank { "agentdeck-host pair ${item.code} --relay $origin" }
        val currentCmd = when (osTab) {
            "windows" -> winCommand
            "macos" -> macCommand
            else -> linuxCommand
        }
        val hintText = when (osTab) {
            "windows" -> "Выполните в PowerShell на Windows:"
            "macos" -> "Выполните команду на macOS:"
            else -> "Выполните в терминале Debian/Ubuntu (Node 22 и systemd настроятся сами):"
        }
        val shareText: (String) -> Unit = { text ->
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
            }
            runCatching { context.startActivity(Intent.createChooser(send, "Отправить")) }
        }
        AlertDialog(onDismissRequest = vm::dismissPairing,
            title = { Text("Подключение компьютера") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("Откройте AgentDeck Host на компьютере и введите код. Или откройте QR-код/ссылку — Relay и код подставятся автоматически.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    qr?.let { bitmap ->
                        Image(bitmap = bitmap.asImageBitmap(), contentDescription = "QR-код для привязки", modifier = Modifier.size(200.dp).clip(RoundedCornerShape(16.dp)))
                    }
                    Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(14.dp)) {
                        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(item.code, style = MaterialTheme.typography.headlineSmall, fontFamily = FontFamily.Monospace, letterSpacing = 2.sp, modifier = Modifier.padding(4.dp))
                            TextButton(onClick = { copyToClipboard(context, "Код привязки", item.code) }) { Text("Копировать", maxLines = 1, softWrap = false) }
                        }
                    }
                    Text("Действует до ${runCatching {
                        java.time.Instant.parse(item.expiresAt).atZone(java.time.ZoneId.systemDefault())
                            .format(java.time.format.DateTimeFormatter.ofPattern("HH:mm, dd.MM"))
                    }.getOrDefault(item.expiresAt)}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { copyToClipboard(context, "Ссылка привязки", deepLink) }) { Text("Копировать ссылку", maxLines = 1, softWrap = false) }
                        TextButton(onClick = { shareText(deepLink) }) { Text("Поделиться", maxLines = 1, softWrap = false) }
                    }
                    TextButton(onClick = { showCli = !showCli }) {
                        Text(if (showCli) "Скрыть установку через командную строку" else "Установить через командную строку")
                    }
                    if (showCli) {
                        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("Если AgentDeck Host ещё не установлен, его можно поставить из терминала — команда уже содержит Relay и код привязки.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                FilterChip(selected = osTab == "linux", onClick = { osTab = "linux" }, label = { Text("Debian / Ubuntu") })
                                FilterChip(selected = osTab == "windows", onClick = { osTab = "windows" }, label = { Text("Windows") })
                                FilterChip(selected = osTab == "macos", onClick = { osTab = "macos" }, label = { Text("macOS") })
                            }
                            Text(hintText, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = MaterialTheme.shapes.small) {
                                SelectionContainer {
                                    Text(currentCmd, Modifier.padding(10.dp), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(onClick = { copyToClipboard(context, "Команда привязки", currentCmd) }) { Text("Копировать команду", maxLines = 1, softWrap = false) }
                                TextButton(onClick = { shareText(currentCmd) }) { Text("Поделиться", maxLines = 1, softWrap = false) }
                            }
                        }
                    }
                }
            }, confirmButton = { TextButton(onClick = vm::dismissPairing) { Text("Закрыть") } })
    }

    editingWorkspacesHost?.let { host ->
        var manualPath by remember(host.id) { mutableStateOf("") }
        var browsing by remember(host.id) { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { editingWorkspacesHost = null; vm.clearBrowse() },
            title = { Text("Разрешённые папки · ${host.name}") },
            text = {
                Column(Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (action.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (!browsing) {
                        workspaces.forEach { path ->
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(path, Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall)
                                IconButton(onClick = {
                                    val next = workspaces.filterNot { it == path }
                                    if (next.isNotEmpty()) vm.updateWorkspaces(host.id, next)
                                }, enabled = workspaces.size > 1 && !action.busy) {
                                    Icon(Icons.Default.Delete, "Удалить")
                                }
                            }
                        }
                        Field(manualPath, { manualPath = it }, "Добавить путь (напр. D:\\Projects)")
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                val trimmed = manualPath.trim()
                                if (trimmed.isNotBlank()) {
                                    vm.updateWorkspaces(host.id, (workspaces + trimmed).distinct())
                                    manualPath = ""
                                }
                            }, enabled = manualPath.isNotBlank() && !action.busy) { Text("Добавить") }
                            OutlinedButton(onClick = {
                                browsing = true
                                vm.browseWorkspaces(host.id, null)
                            }, enabled = !action.busy) { Text("Обзор…") }
                        }
                    } else if (browse != null) {
                        Text(browse.path, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace)
                        if (browse.drives.isNotEmpty()) {
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                browse.drives.forEach { drive ->
                                    AssistChip(onClick = { vm.browseWorkspaces(host.id, drive) }, label = { Text(drive) })
                                }
                            }
                        }
                        browse.parent?.let { parent ->
                            TextButton(onClick = { vm.browseWorkspaces(host.id, parent) }) { Text("↑ Вверх ($parent)") }
                        }
                        browse.entries.forEach { entry ->
                            TextButton(onClick = { vm.browseWorkspaces(host.id, entry.path) }) {
                                Text("📁 ${entry.name}", maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                vm.updateWorkspaces(host.id, (workspaces + browse.path).distinct())
                                browsing = false
                                vm.clearBrowse()
                            }, enabled = !action.busy) { Text("Выбрать эту папку") }
                            TextButton(onClick = { browsing = false; vm.clearBrowse() }) { Text("Назад") }
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { editingWorkspacesHost = null; vm.clearBrowse() }) { Text("Готово") } },
        )
    }

    logsHost?.let { host ->
        AlertDialog(
            onDismissRequest = { logsHost = null; vm.clearLogs() },
            title = { Text("Логи · ${host.name}") },
            text = {
                Column(Modifier.fillMaxWidth().heightIn(max = 420.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (action.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                    val text = logs?.lines?.joinToString("\n").orEmpty().ifBlank { "Лог пока пуст" }
                    Box(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())) {
                        SelectionContainer {
                            Text(text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = { vm.loadLogs(host.id) }, enabled = !action.busy) { Text("Обновить") }
                        TextButton(onClick = { copyToClipboard(context, "Логи хоста", text) }) { Text("Копировать") }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { logsHost = null; vm.clearLogs() }) { Text("Закрыть") } },
        )
    }

    rename?.let { host ->
        var name by remember(host) { mutableStateOf(host.name) }
        AlertDialog(onDismissRequest = { rename = null }, title = { Text("Имя компьютера") },
            text = { Field(name, { name = it }, "Название") },
            confirmButton = { TextButton(onClick = { vm.rename(host.id, name.trim()); rename = null },
                enabled = name.isNotBlank()) { Text("Сохранить") } },
            dismissButton = { TextButton(onClick = { rename = null }) { Text("Отмена") } })
    }
    delete?.let { host ->
        Confirm("Удалить «${host.name}»?", "Удалить", { delete = null }) {
            vm.delete(host.id)
            delete = null
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AgentsScreen(vm: AgentsViewModel, back: () -> Unit, open: (String, String) -> Unit) {
    val host = vm.host.observe()
    val agents = vm.agents.observe()
    val offline = vm.offline.observe()
    val action = vm.action.observe()
    var editing by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Agent?>(null) }
    var deleting by remember { mutableStateOf<Agent?>(null) }
    val available = host?.online == true && offline == null && !action.busy
    Frame(host?.name ?: "Агенты", back, actions = {
        IconButton(onClick = vm::rescan, enabled = available) {
            Icon(Icons.Default.Refresh, "Пересканировать агентов")
        }
    }) {
        LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { selected = null; editing = true }, enabled = available) { Text("Добавить агента") }
                    OutlinedButton(onClick = vm::rescan, enabled = available) { Text("Пересканировать") }
                }
                ErrorText(action.error ?: offline)
                if (host == null && offline == null) Busy()
                if (host != null && agents.isEmpty()) Text("Агентов пока нет")
            }
            items(agents) { agent ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp)) {
                        Text(agent.name, style = MaterialTheme.typography.titleLarge)
                        Text(listOf(agent.kind.uppercase(), agentStatus(agent.status), agent.version)
                            .filterNotNull().joinToString(" · "))
                        ErrorText(agent.lastError)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                            if (agent.capabilities.chat)
                                TextButton(onClick = { open("chats", agent.id) }, enabled = available) { Text("Чаты") }
                            else if (agent.kind == "acp" || agent.capabilities.acp)
                                TextButton(onClick = { open("acp", agent.id) }, enabled = available) { Text("Сессии") }
                            if (agent.capabilities.webUi)
                                TextButton(onClick = { open("web", agent.id) }, enabled = available) { Text("Полный интерфейс") }
                            if (agent.kind == "exec" || agent.capabilities.exec)
                                TextButton(onClick = { open("task", agent.id) }) { Text("Задачи") }
                            if (agent.status == "running" || agent.status == "starting") {
                                TextButton(onClick = { vm.control(agent, "stop") }, enabled = available) { Text("Остановить") }
                                TextButton(onClick = { vm.control(agent, "restart") }, enabled = available) { Text("Перезапустить") }
                            } else {
                                TextButton(onClick = { vm.control(agent, "start") }, enabled = available) { Text("Запустить") }
                            }
                            TextButton(onClick = { selected = agent; editing = true }, enabled = available) { Text("Изменить") }
                            TextButton(onClick = { deleting = agent }, enabled = available) { Text("Удалить") }
                        }
                    }
                }
            }
        }
    }
    if (editing) AgentEditor(selected, { editing = false }) { name, kind, command, args, cwd ->
        vm.save(selected, name, kind, command, args, cwd)
        editing = false
    }
    deleting?.let { agent ->
        Confirm("Удалить «${agent.name}»?", "Удалить", { deleting = null }) {
            vm.control(agent, "delete")
            deleting = null
        }
    }
}

@Composable
private fun AgentEditor(agent: Agent?, dismiss: () -> Unit,
                        save: (String, String, String, List<String>, String) -> Unit) {
    var name by remember { mutableStateOf(agent?.name.orEmpty()) }
    var kind by remember { mutableStateOf(agent?.kind ?: "exec") }
    var command by remember { mutableStateOf(agent?.command.orEmpty()) }
    var args by remember { mutableStateOf(agent?.args.orEmpty().joinToString("\n")) }
    var cwd by remember { mutableStateOf(agent?.cwd.orEmpty()) }
    AlertDialog(onDismissRequest = dismiss, title = { Text(if (agent == null) "Новый агент" else "Настройки агента") },
        text = {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item { Field(name, { name = it }, "Имя") }
                if (agent == null) item {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        FilterChip(selected = kind == "exec", onClick = { kind = "exec" }, label = { Text("Exec") })
                        FilterChip(selected = kind == "acp", onClick = { kind = "acp" }, label = { Text("ACP") })
                    }
                }
                item { Field(command, { command = it }, "Команда") }
                item { Field(args, { args = it }, "Аргументы, по одному на строку", multiline = true) }
                item { Field(cwd, { cwd = it }, "Рабочий каталог") }
            }
        }, confirmButton = {
            TextButton(enabled = name.isNotBlank() && (agent != null || command.isNotBlank()),
                onClick = { save(name.trim(), kind, command.trim(), if (args.isEmpty()) emptyList() else args.lines(), cwd.trim()) }) {
                Text("Сохранить")
            }
        }, dismissButton = { TextButton(onClick = dismiss) { Text("Отмена") } })
}

private fun agentStatus(value: String) = when (value) {
    "running" -> "Работает"
    "starting" -> "Запускается"
    "stopped" -> "Остановлен"
    "error" -> "Ошибка"
    else -> value
}
