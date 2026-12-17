package com.agentdeck.app

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.webkit.*
import java.security.MessageDigest
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import kotlin.coroutines.resume

internal data class WebLocation(val url: HttpUrl, val mount: HttpUrl) {
    fun contains(next: HttpUrl): Boolean = next.scheme == mount.scheme && next.host == mount.host &&
        next.port == mount.port && next.encodedPath.startsWith(mount.encodedPath)
}

internal class WebViewModel(private val relay: Relay, private val hostId: String, private val agentId: String) : ActionViewModel() {
    val location = MutableStateFlow<WebLocation?>(null)
    private var openedMount: HttpUrl? = null

    init { bootstrap() }

    fun bootstrap() = launchAction {
        val path = "/ui/${segment(hostId)}/"
        val response = relay.request("POST", "/v1/hosts/${segment(hostId)}/ui/bootstrap", fields("agentId" to agentId))
        val session = relay.session.value ?: throw RelayError("Войдите в аккаунт")
        val mount = (session.origin + path).toHttpUrlOrNull() ?: throw RelayError("Некорректный адрес интерфейса")
        val enter = response.str("enterPath")?.let(mount::resolve) ?: throw RelayError("Сервер не вернул адрес интерфейса")
        val target = WebLocation(enter, mount)
        if (!target.contains(enter) || enter.encodedPath != mount.encodedPath + "enter")
            throw RelayError("Сервер вернул адрес за пределами интерфейса")
        val cookie = session.cookie ?: throw RelayError("Для веб-интерфейса требуется повторный вход")
        val accepted = suspendCancellableCoroutine { continuation ->
            CookieManager.getInstance().setCookie(mount.toString(), cookie) { continuation.resume(it) }
        }
        if (!accepted) throw RelayError("Не удалось передать сеанс в веб-интерфейс")
        CookieManager.getInstance().flush()
        openedMount = null
        location.value = target
    }

    fun entered(page: HttpUrl) {
        location.value?.takeIf { it.contains(page) && page.encodedPath != it.url.encodedPath }?.let { openedMount = it.mount }
    }

    fun initialUrl(location: WebLocation) = (openedMount ?: location.url).toString()

    fun pinnedFingerprint(origin: String): String? = relay.pinnedFingerprintFor(origin)

    suspend fun downloadClient(origin: String): OkHttpClient = relay.webDownloadClientFor(origin)
}

internal fun clearWebCookies() {
    CookieManager.getInstance().removeAllCookies { CookieManager.getInstance().flush() }
}

private data class Download(val url: String, val cookie: String?, val userAgent: String?)

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun WebScreen(vm: WebViewModel, back: () -> Unit) {
    val context = LocalContext.current
    val current = vm.location.observe()
    val action = vm.action.observe()
    val scope = rememberCoroutineScope()
    var web by remember { mutableStateOf<WebView?>(null) }
    var pageError by remember { mutableStateOf<String?>(null) }
    var failedRenderer by remember { mutableStateOf<HttpUrl?>(null) }
    var upload by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    var download by remember { mutableStateOf<Download?>(null) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        upload?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        upload = null
    }
    val saveFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val item = download
        download = null
        if (uri != null && item != null) scope.launch {
            try {
                val urlOrigin = item.url.toHttpUrlOrNull()?.let(::httpOrigin)
                    ?: throw RelayError("Некорректный адрес загрузки")
                val client = vm.downloadClient(urlOrigin)
                withContext(Dispatchers.IO) {
                    val request = Request.Builder().url(item.url).apply {
                        item.cookie?.let { header("Cookie", it) }
                        item.userAgent?.let { header("User-Agent", it) }
                    }.build()
                    client.newCall(request).execute().use { response ->
                        val body = response.body
                        if (!response.isSuccessful || body == null) throw RelayError("Не удалось скачать файл (HTTP ${response.code})")
                        context.contentResolver.openOutputStream(uri)?.use { out -> body.byteStream().use { it.copyTo(out) } }
                            ?: throw RelayError("Не удалось сохранить файл")
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                pageError = e.russian()
            }
        }
    }
    fun external(uri: Uri) {
        if (uri.scheme !in listOf("https", "http", "mailto", "tel")) return
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: android.content.ActivityNotFoundException) {
            pageError = "На устройстве нет приложения для этой ссылки"
        }
    }
    val goBack: () -> Unit = {
        val browser = web
        if (browser?.canGoBack() == true) { browser.goBack() } else back()
    }
    BackHandler(onBack = goBack)
    DisposableEffect(Unit) {
        onDispose {
            upload?.onReceiveValue(null)
            upload = null
        }
    }
    Frame("Веб-интерфейс", goBack, actions = {
        TextButton(onClick = { pageError = null; vm.bootstrap() }, enabled = !action.busy) { Text("Обновить") }
    }) {
        Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            ErrorText(action.error ?: pageError)
            if (action.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (current != null && current.url != failedRenderer) key(current.url) {
                AndroidView(
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            web = this
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                                    val url = request.url.toString().toHttpUrlOrNull()
                                    if (url != null && current.contains(url)) return false
                                    if (request.isForMainFrame && request.hasGesture()) external(request.url)
                                    return true
                                }

                                override fun onPageFinished(view: WebView, url: String) {
                                    url.toHttpUrlOrNull()?.let(vm::entered)
                                    CookieManager.getInstance().flush()
                                }

                                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                                    if (request.isForMainFrame) pageError = "Не удалось открыть интерфейс. Проверьте соединение"
                                }

                                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                                    if (request.isForMainFrame) pageError = when (response.statusCode) {
                                        401, 403 -> "Веб-сеанс истёк. Переподключитесь или войдите снова"
                                        503 -> "Компьютер не в сети"
                                        else -> "Не удалось открыть интерфейс (HTTP ${response.statusCode})"
                                    }
                                }

                                override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                                    val failedUrl = error.url?.toHttpUrlOrNull()
                                    val expectedPin = vm.pinnedFingerprint(httpOrigin(current.mount))
                                    val certBytes = if (Build.VERSION.SDK_INT >= 29) {
                                        error.certificate?.x509Certificate?.encoded
                                    } else {
                                        null
                                    } ?: error.certificate?.let {
                                        @Suppress("DEPRECATION")
                                        SslCertificate.saveState(it).getByteArray("x509-certificate")
                                    }
                                    val actualPin = certBytes?.let { bytes ->
                                        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                                    }
                                    if (failedUrl != null && current.contains(failedUrl) &&
                                        expectedPin != null && actualPin != null && actualPin.equals(expectedPin, ignoreCase = true)
                                    ) {
                                        handler.proceed()
                                    } else {
                                        handler.cancel()
                                        pageError = "Ошибка проверки TLS-сертификата сервера"
                                    }
                                }

                                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                                    failedRenderer = current.url
                                    pageError = "Веб-интерфейс остановлен. Нажмите «Обновить»"
                                    return true
                                }
                            }
                            webChromeClient = object : WebChromeClient() {
                                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>,
                                                               params: FileChooserParams): Boolean {
                                    upload?.onReceiveValue(null)
                                    upload = callback
                                    return try {
                                        filePicker.launch(params.createIntent())
                                        true
                                    } catch (_: android.content.ActivityNotFoundException) {
                                        upload = null
                                        pageError = "На устройстве нет приложения для выбора файлов"
                                        false
                                    }
                                }
                            }
                            setDownloadListener { raw, userAgent, disposition, mime, _ ->
                                val url = raw.toHttpUrlOrNull()
                                if (url == null || !current.contains(url)) {
                                    if (url != null) external(Uri.parse(raw))
                                    else pageError = "Этот тип загрузки не поддерживается"
                                } else {
                                    val filename = URLUtil.guessFileName(raw, disposition, mime)
                                    download = Download(raw, CookieManager.getInstance().getCookie(raw), userAgent)
                                    saveFile.launch(filename)
                                }
                            }
                            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                                val origin = current.mount.newBuilder().encodedPath("/").build().toString().removeSuffix("/")
                                val compatibility = ctx.resources.openRawResource(R.raw.webview_compat)
                                    .bufferedReader().use { it.readText() }
                                WebViewCompat.addDocumentStartJavaScript(this, compatibility, setOf(origin))
                            }
                            loadUrl(vm.initialUrl(current))
                        }
                    },
                    onRelease = { view ->
                        if (web === view) web = null
                        if (current.url != failedRenderer) view.stopLoading()
                        view.destroy()
                    },
                )
            }
        }
    }
}
