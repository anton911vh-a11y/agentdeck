package com.agentdeck.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal fun needsUnknownSourcesPermission(sdkInt: Int, canRequestPackageInstalls: Boolean): Boolean =
    sdkInt >= Build.VERSION_CODES.O && !canRequestPackageInstalls

internal data class UpdateRelease(
    val version: String,
    val downloadUrl: String,
    val source: String,
    val notes: String? = null,
    val sha256: String? = null,
    val sizeBytes: Long? = null,
)

private val SAFE_VERSION_REGEX = Regex("^[0-9A-Za-z._-]{1,64}$")
private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")

internal fun sanitizeVersionTag(raw: String): String? {
    val clean = raw.trim().removePrefix("v")
    if (clean.isEmpty() || clean.contains("..") || !SAFE_VERSION_REGEX.matches(clean)) return null
    return clean
}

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

internal fun parseGitHubRelease(json: JsonObject, allowPrerelease: Boolean = false): UpdateRelease? {
    if (!allowPrerelease && json.flag("prerelease")) return null
    val version = sanitizeVersionTag(json.str("tag_name").orEmpty()) ?: return null
    val assets = json["assets"].items().map { it.obj() }
    val apk = assets.firstOrNull {
        it.str("name")?.endsWith(".apk", ignoreCase = true) == true
    } ?: return null
    val url = apk.str("browser_download_url")?.takeIf { it.startsWith("https://") } ?: return null
    val rawDigest = apk.str("digest")
    val sha = rawDigest?.removePrefix("sha256:")?.lowercase()?.takeIf { SHA256_HEX_REGEX.matches(it) }
    return UpdateRelease(
        version = version,
        downloadUrl = url,
        source = "GitHub",
        notes = json.str("body")?.takeIf { it.isNotBlank() }?.take(400),
        sha256 = sha,
        sizeBytes = apk.num("size"),
    )
}

internal fun parseGitHubReleases(raw: String, allowPrerelease: Boolean): List<UpdateRelease> {
    val array = runCatching { wireJson.parseToJsonElement(raw) as? kotlinx.serialization.json.JsonArray }.getOrNull()
    val objects = array?.mapNotNull { it as? JsonObject } ?: listOfNotNull(parseJson(raw))
    return objects.mapNotNull { parseGitHubRelease(it, allowPrerelease) }
}

internal fun parseGitHubVersionAssetUrl(json: JsonObject): String? =
    json["assets"].items().map { it.obj() }
        .firstOrNull { it.str("name") == "version.json" }
        ?.str("browser_download_url")
        ?.takeIf { it.startsWith("https://") }

internal fun parseServerVersion(json: JsonObject, origin: String): UpdateRelease? {
    val originUrl = origin.trim().toHttpUrlOrNull() ?: return null
    val version = sanitizeVersionTag(json.str("appVersion").orEmpty()) ?: return null
    val rawUrl = json.str("apkUrl")?.trim().orEmpty().ifBlank { "/download/agentdeck.apk" }
    val resolved = originUrl.resolve(rawUrl) ?: return null
    // Update manifests and APK downloads must always use TLS and stay on the relay origin (pin/session stay valid).
    if (resolved.scheme != "https" || httpOrigin(resolved) != httpOrigin(originUrl)) return null
    val sha = json.str("apkSha256")?.lowercase()?.takeIf { SHA256_HEX_REGEX.matches(it) }
    return UpdateRelease(
        version = version,
        downloadUrl = resolved.toString(),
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
                    // Only normal (non-prerelease) releases are offered.
                    val raw = container.relay.fetchRawText("https://api.github.com/repos/$GITHUB_REPO/releases?per_page=20")
                    val releases = parseGitHubReleases(raw, allowPrerelease = false)
                    val release = releases
                        .filter { compareSemver(it.version, currentVersion) > 0 }
                        .maxWithOrNull { x, y -> compareSemver(x.version, y.version) }
                        ?: return@runCatching null
                    if (release.sha256 != null) return@runCatching release
                    val array = runCatching { wireJson.parseToJsonElement(raw) as? kotlinx.serialization.json.JsonArray }.getOrNull()
                    val obj = (array?.mapNotNull { it as? JsonObject } ?: listOfNotNull(parseJson(raw)))
                        .firstOrNull { sanitizeVersionTag(it.str("tag_name").orEmpty()) == release.version }
                        ?: return@runCatching null
                    val versionUrl = parseGitHubVersionAssetUrl(obj) ?: return@runCatching null
                    val manifestRaw = container.relay.fetchRawText(versionUrl)
                    val manifestSha = parseJson(manifestRaw)?.str("apkSha256")?.lowercase()
                        ?.takeIf { SHA256_HEX_REGEX.matches(it) }
                        ?: return@runCatching null
                    release.copy(sha256 = manifestSha)
                }.getOrNull()
            }
            val candidates = listOfNotNull(serverJob?.await(), githubJob.await())
                .filter { it.sha256 != null && compareSemver(it.version, currentVersion) > 0 }
            candidates.maxWithOrNull { x, y -> compareSemver(x.version, y.version) }
        }
    }

    suspend fun downloadAndInstall(release: UpdateRelease, onProgress: (Float) -> Unit) {
        val safeVersion = sanitizeVersionTag(release.version)
            ?: throw RelayError("Некорректная версия обновления")
        val expectedSha = release.sha256?.takeIf { SHA256_HEX_REGEX.matches(it) }
            ?: throw RelayError("Обновление отклонено: отсутствует SHA-256 подпись APK")
        val apkFile = File(File(context.cacheDir, "updates").apply { mkdirs() }, "agentdeck-$safeVersion.apk")
        container.relay.downloadToFile(release.downloadUrl, apkFile, onProgress)
        withContext(Dispatchers.IO) {
            if (!apkFile.exists() || apkFile.length() < 1024) {
                apkFile.delete()
                throw RelayError("Скачанный APK повреждён или пуст")
            }
            val magic = apkFile.inputStream().use { input ->
                val head = ByteArray(2)
                input.read(head) == 2 && head[0] == 0x50.toByte() && head[1] == 0x4B.toByte()
            }
            if (!magic) {
                apkFile.delete()
                throw RelayError("Скачанный файл не является корректным APK")
            }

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
            if (!actual.equals(expectedSha, ignoreCase = true)) {
                apkFile.delete()
                throw RelayError("Контрольная сумма APK не совпадает")
            }
        }
        if (needsUnknownSourcesPermission(Build.VERSION.SDK_INT, context.packageManager.canRequestPackageInstalls())) {
            Toast.makeText(context, "Разрешите установку приложений из этого источника", Toast.LENGTH_LONG).show()
            val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(settings)
            throw RelayError("Разрешите установку приложений из этого источника и повторите обновление")
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}
