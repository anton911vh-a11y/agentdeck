package com.agentdeck.app

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

internal data class UpdateRelease(
    val version: String,
    val downloadUrl: String,
    val source: String,
    val notes: String? = null,
    val sha256: String? = null,
    val sizeBytes: Long? = null,
)

internal fun compareSemver(a: String, b: String): Int {
    val pa = a.trim().removePrefix("v").substringBefore("-").split(".").map { it.toIntOrNull() ?: 0 }
    val pb = b.trim().removePrefix("v").substringBefore("-").split(".").map { it.toIntOrNull() ?: 0 }
    val max = maxOf(pa.size, pb.size)
    for (i in 0 until max) {
        val va = pa.getOrElse(i) { 0 }
        val vb = pb.getOrElse(i) { 0 }
        if (va != vb) return va.compareTo(vb)
    }
    return 0
}

internal fun parseGitHubRelease(json: JsonObject): UpdateRelease? {
    val tag = json.str("tag_name")?.trim().orEmpty()
    val version = tag.removePrefix("v").ifBlank { return null }
    val assets = json["assets"].items().map { it.obj() }
    val apk = assets.firstOrNull {
        it.str("name")?.endsWith(".apk", ignoreCase = true) == true
    } ?: return null
    val url = apk.str("browser_download_url") ?: return null
    val rawDigest = apk.str("digest")
    val sha = rawDigest?.removePrefix("sha256:")?.takeIf { it.length == 64 }
    return UpdateRelease(
        version = version,
        downloadUrl = url,
        source = "GitHub",
        notes = json.str("body")?.takeIf { it.isNotBlank() }?.take(400),
        sha256 = sha,
        sizeBytes = apk.num("size"),
    )
}

internal fun parseServerVersion(json: JsonObject, origin: String): UpdateRelease? {
    val version = json.str("appVersion")?.trim()?.removePrefix("v")?.ifBlank { null } ?: return null
    val rawUrl = json.str("apkUrl")?.trim().orEmpty().ifBlank { "/download/agentdeck.apk" }
    val url = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl
    else origin.trimEnd('/') + "/" + rawUrl.trimStart('/')
    val sha = json.str("apkSha256")?.lowercase()?.takeIf { it.length == 64 }
    return UpdateRelease(
        version = version,
        downloadUrl = url,
        source = "Сервер",
        notes = null,
        sha256 = sha,
        sizeBytes = json.num("apkSize"),
    )
}

internal class AppUpdater(
    private val context: Context,
    private val container: AppContainer,
) {
    suspend fun checkForUpdate(
        activeOrigin: String?,
        force: Boolean = false,
        currentVersion: String = APP_VERSION,
    ): UpdateRelease? {
        val now = System.currentTimeMillis()
        if (!force && now - container.lastUpdateCheckMs() < 6L * 3_600_000L) return null
        container.setLastUpdateCheckMs(now)

        return coroutineScope {
            val serverJob = activeOrigin?.takeIf { it.isNotBlank() }?.let { origin ->
                async {
                    runCatching {
                        val raw = container.relay.fetchRawText("${origin.trimEnd('/')}/download/version.json")
                        parseJson(raw)?.let { parseServerVersion(it, origin) }
                    }.getOrNull()
                }
            }
            val githubJob = async {
                runCatching {
                    val raw = container.relay.fetchRawText("https://api.github.com/repos/$GITHUB_REPO/releases/latest")
                    parseJson(raw)?.let(::parseGitHubRelease)
                }.getOrNull()
            }
            val candidates = listOfNotNull(serverJob?.await(), githubJob.await())
                .filter { compareSemver(it.version, currentVersion) > 0 }
            candidates.maxWithOrNull { x, y -> compareSemver(x.version, y.version) }
        }
    }

    suspend fun downloadAndInstall(release: UpdateRelease, onProgress: (Float) -> Unit) {
        val apkFile = File(File(context.cacheDir, "updates").apply { mkdirs() }, "agentdeck-${release.version}.apk")
        container.relay.downloadToFile(release.downloadUrl, apkFile, onProgress)
        withContext(Dispatchers.IO) {
            if (!apkFile.exists() || apkFile.length() < 1024) {
                throw RelayError("Скачанный APK повреждён или пуст")
            }
            val magic = apkFile.inputStream().use { input ->
                val head = ByteArray(2)
                if (input.read(head) == 2 && head[0] == 0x50.toByte() && head[1] == 0x4B.toByte()) true else false
            }
            if (!magic) throw RelayError("Скачанный файл не является корректным APK")

            release.sha256?.let { expected ->
                val actual = MessageDigest.getInstance("SHA-256").let { md ->
                    apkFile.inputStream().use { input ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val r = input.read(buf)
                            if (r <= 0) break
                            md.update(buf, 0, r)
                        }
                    }
                    md.digest().joinToString("") { "%02x".format(it) }
                }
                if (!actual.equals(expected, ignoreCase = true)) {
                    apkFile.delete()
                    throw RelayError("Контрольная сумма APK не совпадает")
                }
            }
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}
