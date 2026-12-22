package com.agentdeck.app

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.security.SecureRandom
import kotlinx.coroutines.launch
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.core.view.WindowCompat
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import androidx.navigation.compose.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

class MainActivity : ComponentActivity() {
    private val pendingTarget = MutableStateFlow<NotificationTarget?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val container = (application as AgentDeckApplication).container
        pendingTarget.value = intent?.toNotificationTarget()
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        window.statusBarColor = 0xFF0F0F10.toInt()
        window.navigationBarColor = 0xFF0F0F10.toInt()
        setContent {
            MaterialTheme(colorScheme = deckColors) {
                DeckApp(container, pendingTarget) { pendingTarget.value = null }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.toNotificationTarget()?.let { pendingTarget.value = it }
    }
}

@Composable
internal inline fun <reified T : ViewModel> model(noinline create: () -> T): T =
    viewModel(factory = viewModelFactory { initializer { create() } })

@Composable
internal fun <T> StateFlow<T>.observe(): T = collectAsStateWithLifecycle().value

@Composable
private fun DeckApp(
    container: AppContainer,
    pendingTarget: StateFlow<NotificationTarget?>,
    consumeTarget: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val account = model { AccountViewModel(container.relay) }
    val session = account.session.observe()
    val updater = remember { AppUpdater(context, container) }
    var availableUpdate by remember { mutableStateOf<UpdateRelease?>(null) }
    var updateProgress by remember { mutableStateOf<Float?>(null) }
    var updateError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(session?.origin) {
        val found = runCatching { updater.checkForUpdate(session?.origin ?: DEFAULT_RELAY, force = false) }.getOrNull()
        if (found != null) availableUpdate = found
    }

    when {
        !account.loaded.observe() -> Frame("AgentDeck") { Busy() }
        session == null -> LoginScreen(container, account)
        else -> key(session.origin, session.user.id) {
            val activityLifecycle = LocalLifecycleOwner.current
            val root = rememberNavController()
            // Account-scoped owner for the shared host directory and chat connection.
            NavHost(root, startDestination = "deck") {
                composable("deck") {
                    val directory = model { HostsViewModel(container.relay) }
                    val chats = model { ChatsViewModel(container, session, directory) }
                    SignedInDeck(container, account, session, directory, chats, activityLifecycle, pendingTarget, consumeTarget)
                }
            }
        }
    }

    availableUpdate?.let { release ->
        AlertDialog(
            onDismissRequest = { if (updateProgress == null) availableUpdate = null },
            title = { Text("Доступно обновление v${release.version}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Источник: ${release.source} (текущая: v$APP_VERSION)")
                    release.notes?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    ErrorText(updateError)
                    updateProgress?.let { prog ->
                        LinearProgressIndicator(progress = { prog }, modifier = Modifier.fillMaxWidth())
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = updateProgress == null,
                    onClick = {
                        scope.launch {
                            updateError = null
                            updateProgress = 0f
                            try {
                                updater.downloadAndInstall(release) { updateProgress = it }
                                availableUpdate = null
                            } catch (e: Exception) {
                                updateError = e.message ?: "Не удалось скачать обновление"
                            } finally {
                                updateProgress = null
                            }
                        }
                    },
                ) { Text(if (updateProgress != null) "Загрузка…" else "Обновить") }
            },
            dismissButton = {
                TextButton(enabled = updateProgress == null, onClick = { availableUpdate = null }) {
                    Text("Позже")
                }
            },
        )
    }
}

@Composable
private fun SignedInDeck(
    container: AppContainer, account: AccountViewModel, session: Credentials,
    directory: HostsViewModel, chats: ChatsViewModel, activityLifecycle: LifecycleOwner,
    pendingTarget: StateFlow<NotificationTarget?>, consumeTarget: () -> Unit,
) {
    val nav = rememberNavController()
    val navTarget = pendingTarget.observe()
    LaunchedEffect(navTarget) {
        if (navTarget != null) {
            nav.openTab("chats")
            chats.handleNotificationTap(navTarget)
            consumeTarget()
        }
    }
    DisposableEffect(activityLifecycle, chats) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) chats.onAppResumed()
        }
        activityLifecycle.lifecycle.addObserver(observer)
        onDispose { activityLifecycle.lifecycle.removeObserver(observer) }
    }
    DeckDrawer(
        user = account.profile.observe() ?: session.user,
        vm = chats,
        openChats = { nav.openTab("chats") },
        openHosts = { nav.openTab("hosts") },
        openRooms = { nav.openTab("rooms") },
        openSettings = { nav.openTab("settings") },
        openTask = { hostId, agentId ->
            nav.navigate("task/${Uri.encode(hostId)}/${Uri.encode(agentId)}")
        },
    ) { openDrawer, history, state ->
        // The inner controller follows the activity while the outer entry owns the shared models.
        CompositionLocalProvider(LocalLifecycleOwner provides activityLifecycle) {
            DeckRoutes(nav, container, account, session, directory, chats, openDrawer, history, state)
        }
    }
}

@Composable
private fun DeckRoutes(
    nav: NavHostController, container: AppContainer, account: AccountViewModel, session: Credentials,
    directory: HostsViewModel, chats: ChatsViewModel, openDrawer: () -> Unit, history: ChatHistory, state: ChatsState,
) {
    val currentHistory by rememberUpdatedState(history)
    val currentState by rememberUpdatedState(state)
    val currentDrawer by rememberUpdatedState(openDrawer)
    NavHost(nav, startDestination = "chats") {
        composable("chats") {
            UnifiedChatsScreen(chats, currentState, currentHistory, currentDrawer) { agent ->
                nav.navigate("web/${Uri.encode(agent.hostId)}/${Uri.encode(agent.agentId)}")
            }
        }
        composable("hosts") {
            HostsScreen(directory, session.origin, open = { nav.navigate("host/${Uri.encode(it)}") }, openDrawer = currentDrawer)
        }
        composable("settings") { SettingsScreen(container, account, session, currentDrawer) }
        composable("rooms") { RoomsScreen(model { RoomsViewModel(container.relay) }, session.user.id, session.user.role == "admin") { currentDrawer() } }
        composable("host/{host}") { entry ->
            val host = entry.arguments?.getString("host").orEmpty()
            AgentsScreen(model { AgentsViewModel(container.relay, host) }, { nav.popBackStack() }) { destination, agent ->
                if (destination == "chats") {
                    chats.chooseAgent(ChatAgentKey(host, agent))
                    directory.refresh()
                    nav.openTab("chats")
                } else {
                    nav.navigate("$destination/${Uri.encode(host)}/${Uri.encode(agent)}")
                }
            }
        }
        composable("acp/{host}/{agent}") { entry ->
            val host = entry.arguments?.getString("host").orEmpty()
            val agentId = entry.arguments?.getString("agent").orEmpty()
            val agent = agentFromHost(nav, entry, container, host, agentId)
            AcpScreen(model { AcpViewModel(container, host, agentId) }, agent, agentId) { nav.popBackStack() }
        }
        composable("task/{host}/{agent}") { entry ->
            val host = entry.arguments?.getString("host").orEmpty()
            val agentId = entry.arguments?.getString("agent").orEmpty()
            val agent = agentFromHost(nav, entry, container, host, agentId)
            TasksScreen(model { TasksViewModel(container, host, agentId) }, agent) { nav.popBackStack() }
        }
        composable("web/{host}/{agent}") { entry ->
            val host = entry.arguments?.getString("host").orEmpty()
            val agent = entry.arguments?.getString("agent").orEmpty()
            WebScreen(model { WebViewModel(container.relay, host, agent) }) { nav.popBackStack() }
        }
    }
}

private fun NavHostController.openTab(route: String) = navigate(route) {
    popUpTo("chats")
    launchSingleTop = true
}

@Composable
private fun agentFromHost(
    nav: NavHostController, destination: NavBackStackEntry, container: AppContainer, host: String, agentId: String,
): Agent? {
    // Opened from the host screen: reuse its directory ViewModel.
    val entry = remember(destination) {
        runCatching { nav.getBackStackEntry("host/${Uri.encode(host)}") }.getOrNull()
    }
    if (entry != null) {
        val vm: AgentsViewModel = viewModel(viewModelStoreOwner = entry,
            factory = viewModelFactory { initializer { AgentsViewModel(container.relay, host) } })
        return vm.agents.observe().firstOrNull { it.id == agentId }
    }
    // Opened directly (for example from the drawer): there is no host back-stack entry,
    // so load the agent list from the relay instead of crashing.
    val agent by produceState<Agent?>(initialValue = null, host, agentId) {
        value = runCatching {
            val response = container.relay.request("GET", "/v1/hosts/${segment(host)}/agents")
            response["agents"].decode<List<Agent>>().agentOrNull(agentId)
        }.getOrNull()
    }
    return agent
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Frame(
    title: String, back: (() -> Unit)? = null, actions: @Composable RowScope.() -> Unit = {},
    openDrawer: (() -> Unit)? = null, content: @Composable () -> Unit,
) {
    Scaffold(topBar = {
        TopAppBar(title = { Text(title, maxLines = 1) },
            navigationIcon = {
                if (back != null) IconButton(onClick = back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Назад") }
                else if (openDrawer != null) IconButton(onClick = openDrawer) { Icon(Icons.Default.Menu, "Открыть меню") }
            }, actions = actions)
    }) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp), contentAlignment = Alignment.TopCenter) {
            content()
        }
    }
}

@Composable
internal fun Busy() { Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }

@Composable
internal fun ErrorText(message: String?) {
    if (!message.isNullOrBlank()) {
        Surface(color = MaterialTheme.colorScheme.errorContainer, shape = MaterialTheme.shapes.medium) {
            Text(message, Modifier.fillMaxWidth().padding(12.dp), color = MaterialTheme.colorScheme.onErrorContainer)
        }
    }
}

@Composable
internal fun Field(
    value: String, change: (String) -> Unit, label: String, multiline: Boolean = false,
    keyboardType: KeyboardType = KeyboardType.Text,
) {
    OutlinedTextField(value, change, modifier = Modifier.fillMaxWidth(), label = { Text(label) },
        singleLine = !multiline, maxLines = if (multiline) 6 else 1,
        keyboardOptions = KeyboardOptions(keyboardType = keyboardType))
}

@Composable
private fun LoginScreen(container: AppContainer, vm: AccountViewModel) {
    val prefill = vm.prefillUrl.observe()
    val profiles = vm.profiles.observe()
    var url by rememberSaveable { mutableStateOf(prefill ?: DEFAULT_RELAY) }
    var email by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var name by rememberSaveable { mutableStateOf("") }
    var registering by rememberSaveable { mutableStateOf(false) }
    var deploySheet by rememberSaveable { mutableStateOf(false) }
    val action = vm.action.observe()
    val health = vm.health.observe()

    LaunchedEffect(prefill) {
        if (!prefill.isNullOrBlank()) {
            url = prefill
            vm.clearPrefillUrl()
        }
    }
    LaunchedEffect(profiles) {
        if (url.isBlank() && profiles.isNotEmpty()) {
            url = profiles.first().url
        }
    }

    Frame("AgentDeck") {
        Column(Modifier.widthIn(max = 520.dp).fillMaxWidth().verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(if (registering) "Создание аккаунта" else "Вход", style = MaterialTheme.typography.headlineMedium)
            if (profiles.isNotEmpty()) {
                Text("Сохранённые серверы", style = MaterialTheme.typography.labelLarge)
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    profiles.forEach { profile ->
                        FilterChip(
                            selected = url.trim().removeSuffix("/") == profile.url,
                            onClick = { url = profile.url },
                            label = {
                                Text(if (profile.pinnedCertSha256 != null) "${profile.label} 🔒" else profile.label)
                            },
                        )
                    }
                }
            }
            Field(url, { url = it }, "Адрес Relay (https://relay.example.com:8444)", keyboardType = KeyboardType.Uri)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { vm.check(url) }, enabled = !action.busy) { Text("Проверить сервер") }
                FilledTonalButton(onClick = { deploySheet = true }, enabled = !action.busy) {
                    Text("Развернуть свой VPS")
                }
            }
            health?.let { Text(it) }
            Field(email, { email = it }, "Электронная почта", keyboardType = KeyboardType.Email)
            OutlinedTextField(password, { password = it }, modifier = Modifier.fillMaxWidth(),
                label = { Text(if (registering) "Пароль (от 8 символов)" else "Пароль") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            if (registering) Field(name, { name = it }, "Имя")
            ErrorText(action.error)
            Button(onClick = { vm.signIn(url, email, password, if (registering) name else null) },
                enabled = !action.busy && email.isNotBlank() && password.length >= if (registering) 8 else 1) {
                Text(if (registering) "Зарегистрироваться" else "Войти")
            }
            TextButton(onClick = { registering = !registering }, enabled = !action.busy) {
                Text(if (registering) "У меня есть аккаунт" else "Создать аккаунт")
            }
            if (action.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        }
    }

    if (deploySheet) {
        VpsDeploySheet(container.relay, dismiss = { deploySheet = false }) { deployed, adminEmail, adminPassword ->
            url = deployed.url
            email = adminEmail
            password = adminPassword
            vm.reloadProfiles()
            vm.signIn(deployed.url, adminEmail, adminPassword, null)
        }
    }
}

@Composable
private fun SettingsScreen(container: AppContainer, vm: AccountViewModel, session: Credentials, openDrawer: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val updater = remember { AppUpdater(context, container) }
    val action = vm.action.observe()
    val user = vm.profile.observe() ?: session.user
    val profiles = vm.profiles.observe()
    val adminUsers = vm.adminUsers.observe()
    val adminBusy = vm.adminBusy.observe()
    val adminError = vm.adminError.observe()
    val issuedCredentials = vm.issuedCredentials.observe()
    var signingOut by remember { mutableStateOf(false) }
    var switchTarget by remember { mutableStateOf<String?>(null) }
    var deploySheet by rememberSaveable { mutableStateOf(false) }
    var createUserDialog by rememberSaveable { mutableStateOf(false) }
    var resetTarget by remember { mutableStateOf<AdminUserSummary?>(null) }
    var deleteTarget by remember { mutableStateOf<AdminUserSummary?>(null) }
    var updateBusy by remember { mutableStateOf(false) }
    var updateProgress by remember { mutableStateOf<Float?>(null) }
    var updateStatus by remember { mutableStateOf<String?>(null) }
    var foundRelease by remember { mutableStateOf<UpdateRelease?>(null) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    var permissionRequested by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(session.user.id) {
        vm.profile()
        vm.reloadProfiles()
    }

    Frame("Настройки", openDrawer = openDrawer) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Аккаунт", style = MaterialTheme.typography.titleLarge)
                if (user.isAdmin) {
                    Surface(
                        color = MaterialTheme.colorScheme.primaryContainer,
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Text(
                            "Администратор",
                            Modifier.padding(horizontal = 10.dp, vertical = 3.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                    }
                }
            }
            if (user.displayName.isNotBlank()) Text(user.displayName)
            Text(user.email)
            Text(session.origin)
            ErrorText(action.error)
            if (Build.VERSION.SDK_INT >= 33) {
                OutlinedButton(onClick = {
                    permissionRequested = true
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                }) { Text("Разрешить уведомления") }
                if (permissionRequested) Text("Разрешение можно изменить в системных настройках AgentDeck")
            }

            if (user.isAdmin) {
                HorizontalDivider()
                Text("Пользователи сервера", style = MaterialTheme.typography.titleLarge)
                Text(
                    "Выдавайте логин и пароль другим пользователям для этого сервера. Компьютеры и чаты у каждого пользователя полностью изолированы.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { createUserDialog = true }, enabled = !adminBusy) {
                        Text("Добавить пользователя")
                    }
                    OutlinedButton(onClick = vm::refreshAdminUsers, enabled = !adminBusy) {
                        Text("Обновить")
                    }
                }
                if (adminBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
                ErrorText(adminError)
                adminUsers.forEach { item ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    item.displayName.ifBlank { item.email },
                                    style = MaterialTheme.typography.titleMedium,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Surface(
                                    color = if (item.isAdmin) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
                                    shape = RoundedCornerShape(999.dp),
                                ) {
                                    Text(
                                        if (item.isAdmin) "Админ" else "Пользователь",
                                        Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (item.isAdmin) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            Text(
                                "${item.email} · Компьютеров: ${item.hostCount}",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(onClick = { resetTarget = item }, enabled = !adminBusy) {
                                    Text("Сбросить пароль")
                                }
                                if (!item.isAdmin) {
                                    TextButton(onClick = { deleteTarget = item }, enabled = !adminBusy) {
                                        Text("Удалить", color = MaterialTheme.colorScheme.error)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            HorizontalDivider()
            Text("Серверы и VPS", style = MaterialTheme.typography.titleLarge)
            val activePin = container.relay.pinnedFingerprintFor(session.origin)
            if (activePin != null) {
                Text(
                    "TLS-пиннинг сертификата: ${activePin.take(16)}…",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            if (profiles.isNotEmpty()) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    profiles.forEach { profile ->
                        val isActive = profile.url == session.origin
                        FilterChip(
                            selected = isActive,
                            onClick = { if (!isActive) switchTarget = profile.url },
                            label = { Text(if (profile.pinnedCertSha256 != null) "${profile.label} 🔒" else profile.label) },
                        )
                    }
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton(onClick = { deploySheet = true }, enabled = !action.busy) {
                    Text("Развернуть свой VPS")
                }
                OutlinedButton(onClick = { switchTarget = "" }, enabled = !action.busy) {
                    Text("Другой сервер")
                }
            }

            HorizontalDivider()
            Text("Обновления приложения", style = MaterialTheme.typography.titleLarge)
            Text("Установленная версия: v$APP_VERSION (сборка $APP_VERSION_CODE)", style = MaterialTheme.typography.bodyMedium)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    enabled = !updateBusy,
                    onClick = {
                        scope.launch {
                            updateBusy = true
                            updateStatus = null
                            try {
                                val release = updater.checkForUpdate(session.origin, force = true)
                                foundRelease = release
                                updateStatus = if (release == null) {
                                    "Установлена актуальная версия"
                                } else {
                                    "Найдена версия v${release.version} (${release.source})"
                                }
                            } catch (e: Exception) {
                                updateStatus = e.message ?: "Не удалось проверить обновления"
                            } finally {
                                updateBusy = false
                            }
                        }
                    },
                ) { Text(if (updateBusy && updateProgress == null) "Проверка…" else "Проверить обновления") }

                foundRelease?.let { release ->
                    Button(
                        enabled = !updateBusy,
                        onClick = {
                            scope.launch {
                                updateBusy = true
                                updateProgress = 0f
                                try {
                                    updater.downloadAndInstall(release) { updateProgress = it }
                                } catch (e: Exception) {
                                    updateStatus = e.message ?: "Ошибка скачивания APK"
                                } finally {
                                    updateBusy = false
                                    updateProgress = null
                                }
                            }
                        },
                    ) { Text("Скачать v${release.version}") }
                }
            }
            updateProgress?.let { prog -> LinearProgressIndicator(progress = { prog }, modifier = Modifier.fillMaxWidth()) }
            updateStatus?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }

            HorizontalDivider()
            Button(onClick = { signingOut = true }, enabled = !action.busy) { Text("Выйти из аккаунта") }
        }
    }
    if (signingOut) Confirm("Выйти из аккаунта?", "Выйти", { signingOut = false }) {
        signingOut = false
        vm.logout()
    }
    switchTarget?.let { targetUrl ->
        Confirm(
            if (targetUrl.isBlank()) "Подключить другой сервер? Текущая сессия будет завершена."
            else "Переключиться на сервер $targetUrl?",
            "Переключиться",
            { switchTarget = null },
        ) {
            val dest = targetUrl.ifBlank { session.origin }
            switchTarget = null
            vm.switchToLoginWithServer(dest)
        }
    }
    if (deploySheet) {
        VpsDeploySheet(container.relay, dismiss = { deploySheet = false }) { deployed, email, password ->
            vm.switchAccount(deployed.url, email, password)
        }
    }
    if (createUserDialog) {
        var newEmail by remember { mutableStateOf("") }
        var newName by remember { mutableStateOf("") }
        var newPassword by remember { mutableStateOf(generateClientPassword()) }
        AlertDialog(
            onDismissRequest = { createUserDialog = false },
            title = { Text("Новый пользователь") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Field(newEmail, { newEmail = it }, "Email (логин)", keyboardType = KeyboardType.Email)
                    Field(newName, { newName = it }, "Имя (необязательно)")
                    Field(newPassword, { newPassword = it }, "Пароль (от 8 символов)")
                    TextButton(onClick = { newPassword = generateClientPassword() }) {
                        Text("Сгенерировать другой пароль")
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = newEmail.trim().contains("@") && (newPassword.trim().isEmpty() || newPassword.trim().length >= 8),
                    onClick = {
                        vm.createAdminUser(newEmail, newName, newPassword)
                        createUserDialog = false
                    },
                ) { Text("Создать") }
            },
            dismissButton = {
                TextButton(onClick = { createUserDialog = false }) { Text("Отмена") }
            },
        )
    }
    resetTarget?.let { target ->
        var nextPassword by remember(target.id) { mutableStateOf(generateClientPassword()) }
        AlertDialog(
            onDismissRequest = { resetTarget = null },
            title = { Text("Сброс пароля") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Пользователь: ${target.email}. Все его активные сессии будут завершены.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Field(nextPassword, { nextPassword = it }, "Новый пароль (от 8 символов)")
                    TextButton(onClick = { nextPassword = generateClientPassword() }) {
                        Text("Сгенерировать другой пароль")
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = nextPassword.trim().isEmpty() || nextPassword.trim().length >= 8,
                    onClick = {
                        vm.resetAdminUserPassword(target.id, nextPassword)
                        resetTarget = null
                    },
                ) { Text("Сохранить") }
            },
            dismissButton = {
                TextButton(onClick = { resetTarget = null }) { Text("Отмена") }
            },
        )
    }
    deleteTarget?.let { target ->
        Confirm(
            "Удалить пользователя «${target.email}»? Все его сессии и подключённые компьютеры будут отключены.",
            "Удалить",
            { deleteTarget = null },
        ) {
            vm.deleteAdminUser(target.id)
            deleteTarget = null
        }
    }
    issuedCredentials?.let { issued ->
        val shareText = buildString {
            appendLine("Доступ к AgentDeck:")
            appendLine("Сервер: ${session.origin}")
            appendLine("Логин: ${issued.user.email}")
            appendLine("Пароль: ${issued.password}")
            append("Скачать приложение (APK): ${session.origin}/download/agentdeck.apk")
        }
        AlertDialog(
            onDismissRequest = vm::clearIssuedCredentials,
            title = { Text("Доступ готов") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("Передайте эти данные пользователю (пароль показывается один раз):", style = MaterialTheme.typography.bodySmall)
                    Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = MaterialTheme.shapes.small) {
                        SelectionContainer {
                            Text(
                                shareText,
                                Modifier.padding(12.dp),
                                fontFamily = FontFamily.Monospace,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilledTonalButton(onClick = { copyToClipboard(context, "Доступ AgentDeck", shareText, sensitive = true) }) {
                            Text("Копировать")
                        }
                        OutlinedButton(onClick = {
                            val send = Intent(Intent.ACTION_SEND).apply {
                                type = "text/plain"
                                putExtra(Intent.EXTRA_TEXT, shareText)
                            }
                            runCatching { context.startActivity(Intent.createChooser(send, "Отправить доступ")) }
                        }) { Text("Поделиться") }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = vm::clearIssuedCredentials) { Text("Готово") }
            },
        )
    }
}

private fun generateClientPassword(length: Int = 12): String {
    val chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
    val rng = SecureRandom()
    return buildString(length) {
        repeat(length) { append(chars[rng.nextInt(chars.length)]) }
    }
}

@Composable
internal fun Confirm(title: String, action: String, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) },
        confirmButton = { TextButton(onClick = confirm) { Text(action) } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Отмена") } })
}
