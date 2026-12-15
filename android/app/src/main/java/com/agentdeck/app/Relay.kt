package com.agentdeck.app

import android.app.Application
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal const val DEFAULT_RELAY = ""
internal const val APP_VERSION = "0.0.10"
internal const val APP_VERSION_CODE = 10
internal const val GITHUB_REPO = "anton911vh-a11y/agentdeck"
private val Context.settingsStore by preferencesDataStore("agentdeck")
private val sessionKey = stringPreferencesKey("credentials")
private val serverProfilesKey = stringPreferencesKey("server_profiles")
private val lastUpdateCheckKey = stringPreferencesKey("last_update_check")
private const val KEY_ALIAS = "AgentDeckCredentials"

internal class AgentDeckApplication : Application() {
    val container by lazy { AppContainer(this) }
}

internal class AppContainer(val context: Context) {
    val relay = Relay(context)
    val notifications = DeckNotifications(context)
    private val taskHistory = stringPreferencesKey("task_history")

    private fun chatAgentPreference(session: Credentials) =
        stringPreferencesKey("chat_agent:${session.origin}:${session.user.id}")

    suspend fun selectedChatAgent(session: Credentials): ChatAgentKey? =
        context.settingsStore.data.first()[chatAgentPreference(session)]
            ?.let(::parseJson)?.let { runCatching { it.decode<ChatAgentKey>() }.getOrNull() }

    suspend fun saveChatAgent(session: Credentials, key: ChatAgentKey) {
        context.settingsStore.edit { it[chatAgentPreference(session)] = wireJson.encodeToString(key) }
    }

    suspend fun tasks(key: String): List<TaskRecord> = context.settingsStore.data.first()[taskHistory]
        ?.let(::parseJson)?.get(key)?.items()?.mapNotNull { runCatching { it.decode<TaskRecord>() }.getOrNull() }
        .orEmpty()

    suspend fun saveTask(key: String, record: TaskRecord) {
        context.settingsStore.edit { settings ->
            val history = parseJson(settings[taskHistory].orEmpty()).orEmpty().toMutableMap()
            val old = history[key].items().filter { it.obj().str("id") != record.id }
            history[key] = JsonArray((listOf(wireJson.encodeToJsonElement(TaskRecord.serializer(), record)) + old).take(50))
            settings[taskHistory] = JsonObject(history).toString()
        }
    }

    suspend fun lastUpdateCheckMs(): Long =
        context.settingsStore.data.first()[lastUpdateCheckKey]?.toLongOrNull() ?: 0L

    suspend fun setLastUpdateCheckMs(ms: Long) {
        context.settingsStore.edit { it[lastUpdateCheckKey] = ms.toString() }
    }
}

internal fun isCleartextAllowedHost(host: String): Boolean {
    val h = host.trim().lowercase().removePrefix("[").removeSuffix("]")
    if (h == "localhost" || h == "127.0.0.1" || h == "::1" || h.endsWith(".local")) return true
    val m = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matchEntire(h) ?: return false
    val a = m.groupValues[1].toIntOrNull() ?: return false
    val b = m.groupValues[2].toIntOrNull() ?: return false
    return a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
}

internal fun httpOrigin(url: HttpUrl): String =
    "${url.scheme}://${url.host}" +
        if ((url.scheme == "https" && url.port == 443) || (url.scheme == "http" && url.port == 80)) "" else ":${url.port}"

internal fun relayOrigin(input: String): String {
    val url = input.trim().toHttpUrlOrNull()
        ?.takeIf { it.username.isEmpty() && it.password.isEmpty() && it.query == null &&
            it.fragment == null && it.encodedPath == "/" }
        ?: throw RelayError("Введите адрес сервера, например https://relay.example.com")
    if (url.scheme == "http" && !isCleartextAllowedHost(url.host)) {
        throw RelayError("Для внешних серверов используйте защищённый протокол https://")
    }
    return url.toString().removeSuffix("/")
}

internal class Relay(private val context: Context) {
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(30, TimeUnit.SECONDS).pingInterval(25, TimeUnit.SECONDS).build()
    private val publicHttp = OkHttpClient.Builder().followRedirects(true).followSslRedirects(true)
        .callTimeout(120, TimeUnit.SECONDS).build()
    private val pinnedClients = ConcurrentHashMap<String, OkHttpClient>()
    private val pinsByOrigin = ConcurrentHashMap<String, String>()
    private val mutex = Mutex()
    private val current = MutableStateFlow<Credentials?>(null)
    val session = current.asStateFlow()
    val loaded = MutableStateFlow(false)

    suspend fun profiles(): List<ServerProfile> {
        val raw = runCatching { context.settingsStore.data.first()[serverProfilesKey] }.getOrNull()
        val stored = raw?.let {
            runCatching { wireJson.decodeFromString<List<ServerProfile>>(it) }.getOrNull()
        }.orEmpty()
        stored.forEach { profile ->
            profile.pinnedCertSha256?.takeIf { it.isNotBlank() }?.let { pin ->
                pinsByOrigin[profile.url] = pin.lowercase()
            }
        }
        return stored
    }

    suspend fun saveProfile(profile: ServerProfile) {
        val origin = relayOrigin(profile.url)
        val clean = profile.copy(
            url = origin,
            label = profile.label.ifBlank { origin.removePrefix("https://").removePrefix("http://") },
            pinnedCertSha256 = profile.pinnedCertSha256?.lowercase()?.takeIf { it.isNotBlank() },
        )
        if (clean.pinnedCertSha256 != null) {
            pinsByOrigin[origin] = clean.pinnedCertSha256
            pinnedClients.remove(origin)
        } else {
            pinsByOrigin.remove(origin)
            pinnedClients.remove(origin)
        }
        val currentList = profiles().filterNot { it.url == origin }
        val next = listOf(clean) + currentList
        context.settingsStore.edit { it[serverProfilesKey] = wireJson.encodeToString(next) }
    }

    suspend fun removeProfile(url: String) {
        val origin = runCatching { relayOrigin(url) }.getOrDefault(url)
        pinsByOrigin.remove(origin)
        pinnedClients.remove(origin)
        val next = profiles().filterNot { it.url == origin }
        context.settingsStore.edit { it[serverProfilesKey] = wireJson.encodeToString(next) }
    }

    fun pinnedFingerprintFor(origin: String): String? = pinsByOrigin[origin]

    suspend fun webDownloadClientFor(origin: String): OkHttpClient {
        ensurePinLoaded(origin)
        return clientFor(origin).newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(3, TimeUnit.MINUTES)
            .build()
    }

    private suspend fun ensurePinLoaded(origin: String): String? {
        pinsByOrigin[origin]?.let { return it }
        profiles()
        return pinsByOrigin[origin]
    }

    private fun clientFor(origin: String): OkHttpClient {
        val pin = pinsByOrigin[origin] ?: return http
        return pinnedClients.computeIfAbsent(origin) { buildPinnedClient(pin) }
    }

    private fun buildPinnedClient(expectedSha256: String): OkHttpClient {
        val normalized = expectedSha256.lowercase()
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull() ?: throw CertificateException("Сервер не передал сертификат")
                val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                    .joinToString("") { "%02x".format(it) }
                if (!digest.equals(normalized, ignoreCase = true)) {
                    throw CertificateException("Отпечаток сертификата сервера не совпадает")
                }
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trustManager), SecureRandom()) }
        return OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(30, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .sslSocketFactory(ssl.socketFactory, trustManager)
            .hostnameVerifier { _, sslSession ->
                val leaf = sslSession.peerCertificates.firstOrNull() as? X509Certificate ?: return@hostnameVerifier false
                val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                    .joinToString("") { "%02x".format(it) }
                digest.equals(normalized, ignoreCase = true)
            }
            .build()
    }

    suspend fun restore() = mutex.withLock {
        if (loaded.value) return@withLock
        try {
            profiles()
            val stored = context.settingsStore.data.first()[sessionKey]
            current.value = stored?.let { unseal(it)?.let { decoded -> wireJson.decodeFromString<Credentials>(decoded) } }
        } catch (_: IOException) {
            current.value = null
        } catch (_: IllegalArgumentException) {
            current.value = null
        } finally {
            loaded.value = true
        }
    }

    private fun secret(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(KEY_ALIAS, null) as? SecretKey ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
    }

    private fun seal(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, secret()) }
        return Base64.encodeToString(cipher.iv + cipher.doFinal(value.toByteArray()), Base64.NO_WRAP)
    }

    private fun unseal(value: String): String? = runCatching {
        val data = Base64.decode(value, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secret(), GCMParameterSpec(128, data.copyOfRange(0, 12)))
        cipher.doFinal(data.copyOfRange(12, data.size)).decodeToString()
    }.getOrNull()

    private suspend fun store(credentials: Credentials?) = withContext(NonCancellable) {
        context.settingsStore.edit {
            if (credentials == null) it.remove(sessionKey)
            else it[sessionKey] = seal(wireJson.encodeToString(credentials))
        }
        current.value = credentials
        if (credentials == null) clearWebCookies()
    }

    suspend fun health(url: String): String {
        val origin = relayOrigin(url)
        ensurePinLoaded(origin)
        val body = raw(origin, "GET", "/v1/healthz").body
        if (!body.flag("ok") || body.str("name") != "agentdeck-relay") throw RelayError("По этому адресу нет AgentDeck Relay")
        val version = body.str("version").orEmpty()
        if (version.substringBefore(".") != "1") throw RelayError("Несовместимая версия Relay")
        return body.str("appVersion")?.takeIf { it.isNotBlank() } ?: version
    }

    suspend fun login(url: String, email: String, password: String, displayName: String?) = mutex.withLock {
        val origin = relayOrigin(url)
        ensurePinLoaded(origin)
        val route = if (displayName == null) "login" else "register"
        val body = buildJsonObject {
            put("email", email.trim())
            put("password", password)
            displayName?.trim()?.takeIf(String::isNotEmpty)?.let { put("displayName", it) }
        }
        val response = raw(origin, "POST", "/v1/auth/$route", body)
        val login = response.body.decode<Login>()
        saveProfile(ServerProfile(origin, pinnedCertSha256 = pinsByOrigin[origin]))
        store(Credentials(origin, login.user, login.accessToken, login.refreshToken,
            expiry(login.expiresIn), response.sessionCookie))
    }

    private fun expiry(seconds: Long) = System.currentTimeMillis() + seconds.coerceIn(0, 86_400) * 1000

    private suspend fun active(rejected: String? = null): Credentials = mutex.withLock {
        val saved = current.value ?: throw RelayError("Войдите в аккаунт", 401)
        if (saved.access != rejected && saved.expiresAt > System.currentTimeMillis() + 15_000) return@withLock saved
        // Rotation invalidates the old token as soon as the relay responds.
        withContext(NonCancellable) {
            val response = try {
                raw(saved.origin, "POST", "/v1/auth/refresh", fields("refreshToken" to saved.refresh))
            } catch (e: RelayError) {
                if (e.status == 401 || e.status == 403) store(null)
                throw e
            }
            val body = response.body
            val access = body.str("accessToken") ?: throw RelayError("Сервер не вернул токен доступа")
            val refresh = body.str("refreshToken") ?: throw RelayError("Сервер не вернул токен обновления")
            saved.copy(access = access, refresh = refresh, expiresAt = expiry(body.num("expiresIn") ?: 3600),
                cookie = response.sessionCookie ?: saved.cookie).also { store(it) }
        }
    }

    suspend fun request(method: String, path: String, body: JsonObject? = null): JsonObject {
        val credentials = active()
        return try {
            raw(credentials.origin, method, path, body, credentials.access).body
        } catch (e: RelayError) {
            if (e.status != 401) throw e
            val renewed = active(credentials.access)
            if (renewed.user.id != credentials.user.id || renewed.origin != credentials.origin) throw e
            raw(renewed.origin, method, path, body, renewed.access).body
        }
    }

    suspend fun logout() {
        try {
            request("POST", "/v1/auth/logout")
        } finally {
            withContext(NonCancellable) { mutex.withLock { store(null) } }
        }
    }

    suspend fun socket(path: String): SocketFeed {
        val credentials = active()
        return try {
            open(credentials, path)
        } catch (e: RelayError) {
            if (e.status != 401) throw e
            val renewed = active(credentials.access)
            if (renewed.user.id != credentials.user.id || renewed.origin != credentials.origin) throw e
            open(renewed, path)
        }
    }

    private suspend fun open(credentials: Credentials, path: String): SocketFeed {
        ensurePinLoaded(credentials.origin)
        val ready = CompletableDeferred<Unit>()
        val frames = Channel<String>(2048)
        val request = Request.Builder().url(credentials.origin + path)
            .header("Authorization", "Bearer ${credentials.access}").build()
        val socket = clientFor(credentials.origin).newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { ready.complete(Unit) }
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (frames.trySend(text).isFailure) {
                    frames.close(RelayError("Слишком много сообщений от сервера"))
                    webSocket.cancel()
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                ready.completeExceptionally(RelayError("Соединение закрыто"))
                frames.close()
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val error = response?.code?.let { RelayError(httpMessage(it), it) } ?: t
                response?.body?.close()
                ready.completeExceptionally(error)
                frames.close(error)
            }
        })
        try {
            withTimeout(20_000) { ready.await() }
        } catch (e: Throwable) {
            socket.cancel()
            throw e
        }
        return SocketFeed(socket, frames)
    }

    private data class RawResponse(val body: JsonObject, val sessionCookie: String?)
    private suspend fun raw(origin: String, method: String, path: String,
                            body: JsonObject? = null, token: String? = null): RawResponse {
        val payload = if (method in listOf("POST", "PATCH", "PUT"))
            (body?.toString() ?: "{}").toRequestBody("application/json".toMediaType()) else null
        val request = Request.Builder().url(origin + path).method(method, payload)
            .apply { token?.let { header("Authorization", "Bearer $it") } }.build()
        return suspendCancellableCoroutine { continuation ->
            val call = clientFor(origin).newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { continuation.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        response.use {
                            val raw = it.body?.string().orEmpty()
                            val parsed = parseJson(raw)
                            if (!it.isSuccessful) {
                                val error = parsed?.get("error").obj()
                                val message = httpMessage(it.code, error.str("code"))
                                val details = error.str("message")
                                throw RelayError(listOfNotNull(message, details).joinToString("\n"), it.code)
                            }
                            val cookie = it.headers("Set-Cookie").lastOrNull { header ->
                                Cookie.parse(request.url, header)?.let { cookie ->
                                    cookie.name == "ad_sess" && cookie.matches(request.url) && cookie.expiresAt > System.currentTimeMillis()
                                } == true
                            }
                            RawResponse(parsed ?: if (raw.isBlank()) JsonObject(emptyMap())
                                else throw RelayError("Некорректный ответ сервера"), cookie)
                        }
                    }
                    continuation.resumeWith(result)
                }
            })
        }
    }
    private suspend fun bearerForOrigin(urlOrigin: String): String? {
        val saved = current.value ?: return null
        if (saved.origin != urlOrigin) return null
        return runCatching { active().access }.getOrNull()
    }

    suspend fun fetchRawText(url: String): String = withContext(Dispatchers.IO) {
        val httpUrl = url.toHttpUrlOrNull() ?: throw RelayError("Некорректный URL")
        val urlOrigin = httpOrigin(httpUrl)
        ensurePinLoaded(urlOrigin)
        val sameRelay = current.value?.origin == urlOrigin
        val client = if (sameRelay || pinsByOrigin.containsKey(urlOrigin)) clientFor(urlOrigin) else publicHttp
        val authToken = if (sameRelay) bearerForOrigin(urlOrigin) else null
        val req = Request.Builder().url(httpUrl)
            .header("Accept", "application/vnd.github+json, application/json")
            .apply { authToken?.let { header("Authorization", "Bearer $it") } }
            .build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw RelayError("HTTP ${resp.code}", resp.code)
            resp.body?.string() ?: throw RelayError("Пустой ответ сервера")
        }
    }

    suspend fun downloadToFile(url: String, dest: File, onProgress: (Float) -> Unit): Unit = withContext(Dispatchers.IO) {
        val httpUrl = url.toHttpUrlOrNull() ?: throw RelayError("Некорректный URL загрузки")
        val urlOrigin = httpOrigin(httpUrl)
        ensurePinLoaded(urlOrigin)
        val sameRelay = current.value?.origin == urlOrigin
        val client = if (sameRelay || pinsByOrigin.containsKey(urlOrigin)) clientFor(urlOrigin) else publicHttp
        val authToken = if (sameRelay) bearerForOrigin(urlOrigin) else null
        val req = Request.Builder().url(httpUrl)
            .apply { authToken?.let { header("Authorization", "Bearer $it") } }
            .build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw RelayError("Не удалось скачать файл (HTTP ${resp.code})", resp.code)
            val body = resp.body ?: throw RelayError("Пустой файл ответа")
            val total = body.contentLength()
            dest.parentFile?.mkdirs()
            val temp = File(dest.parentFile, dest.name + ".part")
            body.byteStream().use { input ->
                temp.outputStream().use { out ->
                    val buf = ByteArray(16 * 1024)
                    var readTotal = 0L
                    while (true) {
                        coroutineContext.ensureActive()
                        val read = input.read(buf)
                        if (read <= 0) break
                        out.write(buf, 0, read)
                        readTotal += read
                        if (total > 0) onProgress((readTotal.toFloat() / total.toFloat()).coerceIn(0f, 1f))
                    }
                }
            }
            if (dest.exists()) dest.delete()
            if (!temp.renameTo(dest)) {
                temp.copyTo(dest, overwrite = true)
                temp.delete()
            }
            onProgress(1f)
        }
    }
}

internal class SocketFeed(private val socket: WebSocket, val frames: Channel<String>) {
    fun send(message: JsonObject) {
        if (!socket.send(message.toString())) throw RelayError("Соединение закрыто")
    }
    fun close() { socket.cancel(); frames.cancel() }
}

private fun httpMessage(status: Int, code: String? = null) = when {
    code == "host-offline" || status == 503 -> "Компьютер не в сети"
    code == "agent-error" -> "Ошибка агента"
    status == 400 -> "Сервер отклонил запрос"
    status == 401 -> "Не удалось подтвердить вход"
    status == 403 -> "Доступ запрещён"
    status == 404 -> "Запись не найдена"
    status == 409 -> "Операция недоступна в текущем состоянии"
    status == 429 -> "Слишком много запросов. Попробуйте позже"
    status == 504 -> "Сервер не ответил вовремя"
    else -> "Ошибка сервера (HTTP $status)"
}
