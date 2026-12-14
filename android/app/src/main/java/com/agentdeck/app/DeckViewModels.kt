package com.agentdeck.app

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*
import okhttp3.HttpUrl

internal fun validId(value: String) = value.isNotBlank() && value !in listOf(".", "..")

internal fun segment(value: String): String = HttpUrl.Builder().scheme("https").host("localhost")
    .addPathSegment(value).build().encodedPath.removePrefix("/").also {
        if (!validId(value)) throw RelayError("Некорректный идентификатор")
    }

internal data class ActionState(val busy: Boolean = false, val error: String? = null)
internal open class ActionViewModel : ViewModel() {
    private val actionState = MutableStateFlow(ActionState())
    val action = actionState.asStateFlow()

    protected fun launchAction(block: suspend () -> Unit) {
        if (actionState.value.busy) return
        actionState.value = ActionState(busy = true)
        viewModelScope.launch {
            try {
                block()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                actionState.update { it.copy(error = e.russian()) }
            } finally {
                actionState.update { it.copy(busy = false) }
            }
        }
    }
}

internal class AccountViewModel(private val relay: Relay) : ActionViewModel() {
    val session = relay.session
    val loaded = relay.loaded
    val health = MutableStateFlow<String?>(null)
    val profile = MutableStateFlow<User?>(null)
    val profiles = MutableStateFlow<List<ServerProfile>>(emptyList())
    val prefillUrl = MutableStateFlow<String?>(null)
    val adminUsers = MutableStateFlow<List<AdminUserSummary>>(emptyList())
    val adminBusy = MutableStateFlow(false)
    val adminError = MutableStateFlow<String?>(null)
    val issuedCredentials = MutableStateFlow<IssuedCredentials?>(null)

    init {
        viewModelScope.launch {
            relay.restore()
            reloadProfiles()
        }
    }

    suspend fun reloadProfiles() {
        profiles.value = runCatching { relay.profiles() }.getOrDefault(emptyList())
    }

    fun refreshProfiles() = viewModelScope.launch { reloadProfiles() }

    fun removeProfile(url: String) = launchAction {
        relay.removeProfile(url)
        reloadProfiles()
    }

    fun check(url: String) = launchAction {
        health.value = null
        health.value = "Сервер доступен · версия ${relay.health(url)}"
    }
    fun signIn(url: String, email: String, password: String, displayName: String?) = launchAction {
        health.value = null
        relay.health(url)
        relay.login(url, email, password, displayName)
        reloadProfiles()
    }
    fun switchAccount(url: String, email: String, password: String) = launchAction {
        health.value = null
        runCatching { relay.logout() }
        relay.health(url)
        relay.login(url, email, password, null)
        reloadProfiles()
    }
    fun switchToLoginWithServer(url: String) = launchAction {
        prefillUrl.value = url
        profile.value = null
        adminUsers.value = emptyList()
        adminError.value = null
        issuedCredentials.value = null
        runCatching { relay.logout() }
    }
    fun clearPrefillUrl() { prefillUrl.value = null }
    fun profile() = launchAction {
        val fetched = relay.request("GET", "/v1/me")["user"].decode<User>()
        profile.value = fetched
        if (fetched.isAdmin) loadAdminUsersSilently()
    }
    fun logout() = launchAction {
        profile.value = null
        adminUsers.value = emptyList()
        adminError.value = null
        issuedCredentials.value = null
        relay.logout()
    }

    private suspend fun loadAdminUsersSilently() {
        adminBusy.value = true
        adminError.value = null
        try {
            adminUsers.value = relay.request("GET", "/v1/admin/users")["users"].decode<List<AdminUserSummary>>()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            adminError.value = e.russian()
        } finally {
            adminBusy.value = false
        }
    }

    fun refreshAdminUsers() {
        if (adminBusy.value) return
        viewModelScope.launch { loadAdminUsersSilently() }
    }

    fun createAdminUser(email: String, displayName: String, password: String) {
        if (adminBusy.value) return
        adminBusy.value = true
        adminError.value = null
        viewModelScope.launch {
            try {
                val body = buildJsonObject {
                    put("email", email.trim())
                    displayName.trim().takeIf(String::isNotEmpty)?.let { put("displayName", it) }
                    password.trim().takeIf(String::isNotEmpty)?.let { put("password", it) }
                }
                val created = relay.request("POST", "/v1/admin/users", body).decode<IssuedCredentials>()
                issuedCredentials.value = created
                adminUsers.value = relay.request("GET", "/v1/admin/users")["users"].decode<List<AdminUserSummary>>()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                adminError.value = e.russian()
            } finally {
                adminBusy.value = false
            }
        }
    }

    fun resetAdminUserPassword(userId: String, password: String) {
        if (adminBusy.value) return
        adminBusy.value = true
        adminError.value = null
        viewModelScope.launch {
            try {
                val body = buildJsonObject {
                    password.trim().takeIf(String::isNotEmpty)?.let { put("password", it) }
                }
                val updated = relay.request("POST", "/v1/admin/users/${segment(userId)}/password", body)
                    .decode<IssuedCredentials>()
                issuedCredentials.value = updated
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                adminError.value = e.russian()
            } finally {
                adminBusy.value = false
            }
        }
    }

    fun deleteAdminUser(userId: String) {
        if (adminBusy.value) return
        adminBusy.value = true
        adminError.value = null
        viewModelScope.launch {
            try {
                relay.request("DELETE", "/v1/admin/users/${segment(userId)}")
                adminUsers.value = relay.request("GET", "/v1/admin/users")["users"].decode<List<AdminUserSummary>>()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                adminError.value = e.russian()
            } finally {
                adminBusy.value = false
            }
        }
    }

    fun clearIssuedCredentials() { issuedCredentials.value = null }
}

internal class HostsViewModel(private val relay: Relay) : ActionViewModel() {
    val hosts = MutableStateFlow<List<Host>?>(null)
    val offline = MutableStateFlow<String?>(null)
    val pairing = MutableStateFlow<Pairing?>(null)
    val workspaces = MutableStateFlow<List<String>>(emptyList())
    val browseResult = MutableStateFlow<WorkspaceBrowseResult?>(null)
    val hostLogs = MutableStateFlow<HostLogs?>(null)
    private var beforePairing: Set<String>? = null

    init {
        viewModelScope.launch {
            while (isActive) {
                try {
                    reload()
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    offline.value = e.russian()
                }
                delay(3_000)
            }
        }
    }

    private suspend fun reload() {
        val updated = relay.request("GET", "/v1/hosts")["hosts"].decode<List<Host>>().filter { validId(it.id) }
        hosts.value = updated
        offline.value = null
        val before = beforePairing
        if (before != null && updated.any { it.online && it.id !in before }) dismissPairing()
    }

    fun refresh() = launchAction { reload() }

    fun pair() = launchAction {
        reload()
        beforePairing = hosts.value.orEmpty().map { it.id }.toSet()
        pairing.value = relay.request("POST", "/v1/pairing/codes").decode<Pairing>()
    }
    fun dismissPairing() { pairing.value = null; beforePairing = null }
    fun rename(id: String, name: String) = launchAction {
        relay.request("PATCH", "/v1/hosts/${segment(id)}", fields("name" to name))
        reload()
    }
    fun delete(id: String) = launchAction { relay.request("DELETE", "/v1/hosts/${segment(id)}"); reload() }

    fun loadWorkspaces(hostId: String) = launchAction {
        val res = relay.request("GET", "/v1/hosts/${segment(hostId)}/workspaces")
        workspaces.value = res["allowedWorkspaces"].items().mapNotNull { it.string() }
    }

    fun updateWorkspaces(hostId: String, next: List<String>) = launchAction {
        val body = buildJsonObject { put("allowedWorkspaces", strings(next)) }
        val res = relay.request("PATCH", "/v1/hosts/${segment(hostId)}/workspaces", body)
        workspaces.value = res["allowedWorkspaces"].items().mapNotNull { it.string() }
        reload()
    }

    fun browseWorkspaces(hostId: String, path: String? = null) = launchAction {
        val body = path?.let { fields("path" to it) } ?: JsonObject(emptyMap())
        browseResult.value = relay.request("POST", "/v1/hosts/${segment(hostId)}/workspaces/browse", body).decode()
    }

    fun clearBrowse() { browseResult.value = null }

    fun loadLogs(hostId: String) = launchAction {
        hostLogs.value = relay.request("GET", "/v1/hosts/${segment(hostId)}/logs").decode()
    }

    fun clearLogs() { hostLogs.value = null }
}

internal class AgentsViewModel(private val relay: Relay, hostId: String) : ActionViewModel() {
    private val hostPath = "/v1/hosts/${segment(hostId)}"
    private val agentsPath = "$hostPath/agents"
    val host = MutableStateFlow<Host?>(null)
    val agents = MutableStateFlow<List<Agent>>(emptyList())
    val offline = MutableStateFlow<String?>(null)
    private val refreshLock = kotlinx.coroutines.sync.Mutex()

    init {
        viewModelScope.launch {
            while (isActive) {
                reloadSafely()
                delay(3_000)
            }
        }
    }

    private suspend fun reloadSafely() {
        refreshLock.lock()
        try {
            val current = relay.request("GET", hostPath)["host"].decode<Host>()
            host.value = current
            agents.value = (if (current.online) relay.request("GET", agentsPath)["agents"].decode<List<Agent>>()
                else current.agents).filter { validId(it.id) }
            offline.value = if (current.online) null else "Компьютер не в сети"
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            offline.value = e.russian()
        } finally {
            refreshLock.unlock()
        }
    }

    fun save(existing: Agent?, name: String, kind: String, command: String, args: List<String>, cwd: String) = launchAction {
        val body = buildJsonObject {
            put("name", name)
            if (existing == null) put("kind", kind)
            if (command.isNotBlank() && command != existing?.command) put("command", command)
            if (args != existing?.args.orEmpty()) put("args", strings(args))
            if (cwd.isNotBlank() && cwd != existing?.cwd) put("cwd", cwd)
            else if (cwd.isBlank() && existing?.cwd != null) put("cwd", JsonNull)
        }
        relay.request(if (existing == null) "POST" else "PATCH",
            if (existing == null) agentsPath else "$agentsPath/${segment(existing.id)}", body)
        reloadSafely()
    }

    fun rescan() = launchAction {
        relay.request("POST", "$hostPath/rescan", JsonObject(emptyMap()))
        reloadSafely()
    }

    fun control(agent: Agent, command: String) = launchAction {
        val path = "$agentsPath/${segment(agent.id)}"
        when (command) {
            "delete" -> relay.request("DELETE", path)
            "restart" -> {
                relay.request("POST", "$path/stop")
                relay.request("POST", "$path/start")
            }
            else -> relay.request("POST", "$path/$command")
        }
        reloadSafely()
    }
}
