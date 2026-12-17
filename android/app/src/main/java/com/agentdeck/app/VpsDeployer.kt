package com.agentdeck.app

import android.content.Context
import android.util.Base64
import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.ChannelSftp
import com.jcraft.jsch.HostKey
import com.jcraft.jsch.HostKeyRepository
import com.jcraft.jsch.JSch
import com.jcraft.jsch.Session
import com.jcraft.jsch.UserInfo
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class VpsDeployConfig(
    val host: String,
    val sshPort: Int = 22,
    val username: String = "root",
    val password: String = "",
    val privateKey: String = "",
    val publicPort: Int = 8444,
    val domain: String = "",
    val adminEmail: String = "",
    val adminPassword: String = "",
    val adminName: String = "Владелец",
    val expectedHostKeySha256: String? = null,
)

internal class SshHostKeyConfirmationException(
    val host: String,
    val port: Int,
    val keyType: String,
    val fingerprintSha256: String,
    val fingerprintDisplay: String,
) : Exception("Подтвердите отпечаток SSH-ключа сервера $host:$port")

internal data class VpsDeployProgress(
    val step: Int,
    val totalSteps: Int,
    val status: String,
    val logLine: String? = null,
)

internal data class VpsDeployResult(
    val url: String,
    val label: String,
    val pinnedSha256: String?,
)

internal fun parseListeningPorts(raw: String): Set<Int> {
    val result = mutableSetOf<Int>()
    val regex = Regex(":(\\d+)\\b")
    raw.lineSequence().forEach { line ->
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return@forEach
        val match = regex.findAll(trimmed).firstOrNull() ?: return@forEach
        match.groupValues[1].toIntOrNull()?.let { port ->
            if (port in 1..65535) result += port
        }
    }
    return result
}

internal fun pickFreeLoopbackPort(busyPorts: Set<Int>): Int =
    (8787..8799).firstOrNull { it !in busyPorts }
        ?: throw RelayError("На сервере заняты все локальные порты 8787–8799")

internal fun parseSha256Fingerprint(raw: String): String? {
    val line = raw.substringAfter("=", raw).trim()
    val hex = line.filter { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }.lowercase()
    return hex.takeIf { it.length == 64 }
}

private val DOMAIN_LABEL_REGEX = Regex("^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$")
private val IPV4_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
private val IPV6_REGEX = Regex("^\\[?([0-9a-fA-F:]+)\\]?$")
private val SSH_USER_REGEX = Regex("^[a-z_][a-z0-9_-]{0,31}$")

internal fun isValidIpv4(value: String): Boolean {
    val m = IPV4_REGEX.matchEntire(value) ?: return false
    return (1..4).all { (m.groupValues[it].toIntOrNull() ?: 256) in 0..255 }
}

internal fun isValidIpv6(value: String): Boolean {
    val m = IPV6_REGEX.matchEntire(value) ?: return false
    val inner = m.groupValues[1]
    return inner.count { it == ':' } >= 2 && !inner.contains(":::")
}

internal fun validateDeployHost(raw: String): String {
    val clean = raw.trim().removePrefix("[").removeSuffix("]")
    if (clean.isEmpty() || clean.length > 253) {
        throw RelayError("Некорректный адрес VPS (допустимы только IP или доменное имя)")
    }
    if (isValidIpv4(clean) || isValidIpv6(clean) || DOMAIN_LABEL_REGEX.matches(clean)) {
        return clean
    }
    throw RelayError("Некорректный адрес VPS: используйте IPv4, IPv6 или доменное имя")
}

internal fun validateDeployDomain(raw: String): String {
    val clean = raw.trim()
    if (clean.isEmpty()) return ""
    if (clean.length > 253 || !clean.contains('.') || !DOMAIN_LABEL_REGEX.matches(clean) || isValidIpv4(clean)) {
        throw RelayError("Некорректное доменное имя для Let's Encrypt")
    }
    return clean
}

internal fun validateSshUsername(raw: String): String {
    val clean = raw.trim().ifBlank { "root" }
    if (!SSH_USER_REGEX.matches(clean)) {
        throw RelayError("Некорректное имя SSH-пользователя")
    }
    return clean
}

private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

private fun sshOpenSshFingerprint(bytes: ByteArray): String =
    "SHA256:" + Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes), Base64.NO_WRAP or Base64.NO_PADDING)

internal fun buildSystemdUnit(nodeBin: String, loopbackPort: Int): String = """
[Unit]
Description=AgentDeck Relay
After=network.target

[Service]
Type=simple
DynamicUser=yes
StateDirectory=agentdeck-relay
StateDirectoryMode=0700
WorkingDirectory=/opt/agentdeck
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=$loopbackPort
Environment=DATA_DIR=/var/lib/agentdeck-relay
EnvironmentFile=-/etc/agentdeck/relay.env
ExecStart=$nodeBin /opt/agentdeck/relay.mjs
Restart=on-failure
RestartSec=3s
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target
""".trimIndent() + "\n"

internal fun buildNginxProxyConfig(
    port: Int,
    loopbackPort: Int,
    serverName: String,
    certPath: String,
    keyPath: String,
): String = """
# Isolated AgentDeck Relay vhost on port $port (generated by AgentDeck).
map ${'$'}http_upgrade ${'$'}agentdeck_conn_$port {
    default upgrade;
    ''      close;
}

server {
    listen $port ssl;
    listen [::]:$port ssl;
    http2 on;
    server_name $serverName;
    ssl_certificate $certPath;
    ssl_certificate_key $keyPath;
    ssl_protocols TLSv1.2 TLSv1.3;
    server_tokens off;
    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:$loopbackPort;
        proxy_http_version 1.1;
        proxy_set_header Host ${'$'}http_host;
        proxy_set_header X-Real-IP ${'$'}remote_addr;
        proxy_set_header X-AgentDeck-Client-IP ${'$'}remote_addr;
        proxy_set_header X-Forwarded-For ${'$'}proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade ${'$'}http_upgrade;
        proxy_set_header Connection ${'$'}agentdeck_conn_$port;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 24h;
        proxy_send_timeout 24h;
        proxy_connect_timeout 15s;
    }
}
""".trimIndent() + "\n"

private fun shellQuote(value: String): String = "'" + value.replace("'", "'\"'\"'") + "'"

private data class ExecOutput(val code: Int, val stdout: String, val stderr: String)

private fun sshExec(session: Session, command: String, timeoutMs: Int = 180_000): ExecOutput {
    val channel = session.openChannel("exec") as ChannelExec
    channel.setCommand("sh -lc " + shellQuote(command))
    val outBuf = ByteArrayOutputStream()
    val errBuf = ByteArrayOutputStream()
    channel.outputStream = outBuf
    channel.setErrStream(errBuf)
    channel.connect(20_000)
    val deadline = System.currentTimeMillis() + timeoutMs
    while (!channel.isClosed && System.currentTimeMillis() < deadline) {
        Thread.sleep(100)
    }
    val code = if (channel.isClosed) channel.exitStatus else -1
    channel.disconnect()
    if (code == -1) throw RelayError("Тайм-аут выполнения команды на сервере")
    return ExecOutput(code, outBuf.toString(Charsets.UTF_8.name()), errBuf.toString(Charsets.UTF_8.name()))
}

private fun sshRunChecked(session: Session, command: String, errorTitle: String, timeoutMs: Int = 180_000): String {
    val res = sshExec(session, command, timeoutMs)
    if (res.code != 0) {
        val detail = (res.stderr.ifBlank { res.stdout }).trim().takeLast(320)
        throw RelayError(if (detail.isNotBlank()) "$errorTitle\n$detail" else errorTitle)
    }
    return res.stdout
}

private fun sftpWriteBytes(session: Session, bytes: ByteArray, remotePath: String, permissions: Int? = null) {
    val channel = session.openChannel("sftp") as ChannelSftp
    channel.connect(20_000)
    try {
        channel.put(ByteArrayInputStream(bytes), remotePath, ChannelSftp.OVERWRITE)
        if (permissions != null) channel.chmod(permissions, remotePath)
    } finally {
        channel.disconnect()
    }
}

private fun probeSshHostKey(host: String, port: Int, username: String): SshHostKeyConfirmationException {
    var capturedType = "SSH"
    var capturedHex: String? = null
    var capturedDisplay = ""
    val probeJsch = JSch().apply {
        setHostKeyRepository(object : HostKeyRepository {
            override fun check(h: String?, key: ByteArray?): Int {
                if (key == null) return HostKeyRepository.NOT_INCLUDED
                capturedHex = sha256Hex(key)
                capturedDisplay = sshOpenSshFingerprint(key)
                capturedType = runCatching { HostKey(h ?: host, key).type }.getOrDefault("SSH")
                return HostKeyRepository.NOT_INCLUDED
            }
            override fun add(hostkey: HostKey?, ui: UserInfo?) {}
            override fun remove(h: String?, type: String?) {}
            override fun remove(h: String?, type: String?, key: ByteArray?) {}
            override fun getKnownHostsRepositoryID(): String = "agentdeck-probe"
            override fun getHostKey(): Array<HostKey> = emptyArray()
            override fun getHostKey(h: String?, type: String?): Array<HostKey> = emptyArray()
        })
    }
    val session = probeJsch.getSession(username, host, port).apply {
        setConfig("StrictHostKeyChecking", "yes")
        setConfig("PreferredAuthentications", "none")
        timeout = 20_000
    }
    try {
        session.connect(20_000)
    } catch (_: Exception) {
        // Expected abort after host key inspection (or connection error handled below).
    } finally {
        session.disconnect()
    }
    val hex = capturedHex ?: throw RelayError("Не удалось подключиться по SSH к $host:$port для проверки ключа сервера")
    return SshHostKeyConfirmationException(host, port, capturedType, hex, capturedDisplay)
}

internal suspend fun deployVps(
    context: Context,
    config: VpsDeployConfig,
    onProgress: (VpsDeployProgress) -> Unit,
): VpsDeployResult = withContext(Dispatchers.IO) {
    val rawHost = validateDeployHost(config.host)
    val user = validateSshUsername(config.username)
    val domain = validateDeployDomain(config.domain)
    if (config.sshPort !in 1..65535) throw RelayError("Некорректный SSH-порт")
    if (config.publicPort !in 1..65535 || config.publicPort == 22 || config.publicPort == 80 || config.publicPort == 443) {
        throw RelayError("Выберите свободный HTTPS-порт (например 8444, не 22/80/443)")
    }
    if (config.password.isBlank() && config.privateKey.isBlank()) {
        throw RelayError("Укажите пароль root или приватный SSH-ключ")
    }
    if (config.adminEmail.isBlank() || config.adminPassword.length < 8) {
        throw RelayError("Укажите email и пароль администратора (от 8 символов)")
    }

    val totalSteps = 7
    fun report(step: Int, status: String, log: String? = null) {
        onProgress(VpsDeployProgress(step, totalSteps, status, log))
    }

    val knownHostsPrefs = context.getSharedPreferences("agentdeck_ssh_known_hosts", Context.MODE_PRIVATE)
    val knownHostKeyId = "$rawHost:${config.sshPort}"
    val confirmedFp = config.expectedHostKeySha256?.lowercase()
        ?: knownHostsPrefs.getString(knownHostKeyId, null)?.lowercase()

    if (confirmedFp == null) {
        report(1, "Проверка SSH-ключа сервера $rawHost:${config.sshPort}…", "Inspecting SSH host key (pre-auth)")
        throw probeSshHostKey(rawHost, config.sshPort, user)
    }

    report(1, "Подключение по SSH к $rawHost:${config.sshPort}…", "Connecting to $user@$rawHost:${config.sshPort}")
    val jsch = JSch().apply {
        setHostKeyRepository(object : HostKeyRepository {
            override fun check(h: String?, key: ByteArray?): Int {
                if (key == null) return HostKeyRepository.NOT_INCLUDED
                return if (sha256Hex(key).equals(confirmedFp, ignoreCase = true)) {
                    HostKeyRepository.OK
                } else {
                    HostKeyRepository.CHANGED
                }
            }
            override fun add(hostkey: HostKey?, ui: UserInfo?) {}
            override fun remove(h: String?, type: String?) {}
            override fun remove(h: String?, type: String?, key: ByteArray?) {}
            override fun getKnownHostsRepositoryID(): String = "agentdeck-tofu"
            override fun getHostKey(): Array<HostKey> = emptyArray()
            override fun getHostKey(h: String?, type: String?): Array<HostKey> = emptyArray()
        })
    }
    if (config.privateKey.isNotBlank()) {
        jsch.addIdentity("deploy-key", config.privateKey.trim().toByteArray(Charsets.UTF_8), null, null)
    }
    val session = jsch.getSession(user, rawHost, config.sshPort).apply {
        if (config.privateKey.isBlank()) setPassword(config.password)
        setConfig("StrictHostKeyChecking", "yes")
        timeout = 20_000
    }
    try {
        session.connect(20_000)
        knownHostsPrefs.edit().putString(knownHostKeyId, confirmedFp).apply()
    } catch (e: Exception) {
        val msg = e.message.orEmpty()
        if (msg.contains("HostKey has been changed", ignoreCase = true)) {
            throw RelayError("ВНИМАНИЕ: отпечаток SSH-ключа сервера $rawHost:${config.sshPort} изменился! Подключение прервано до передачи пароля.")
        }
        throw RelayError("Не удалось подключиться по SSH: ${msg.ifBlank { "проверьте адрес, порт и пароль" }}")
    }

    try {
        // Step 1: OS and privilege check + port scan
        report(1, "Проверка сервера и занятых портов…")
        val sysInfo = sshRunChecked(
            session,
            "uname -s && uname -m && id -u",
            "Не удалось получить сведения о системе",
        ).trim().lines()
        val osName = sysInfo.getOrNull(0)?.trim().orEmpty()
        val archRaw = sysInfo.getOrNull(1)?.trim().orEmpty()
        val uid = sysInfo.getOrNull(2)?.trim()?.toIntOrNull() ?: -1
        if (!osName.equals("Linux", ignoreCase = true)) {
            throw RelayError("Поддерживаются только Linux-серверы (обнаружено: $osName)")
        }
        if (uid != 0) {
            throw RelayError("Для автоматической установки нужен пользователь root (текущий UID: $uid)")
        }
        val listenOut = sshExec(session, "ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null || true").stdout
        val busyPorts = parseListeningPorts(listenOut)
        val existingNginxConf = sshExec(
            session,
            "test -f /etc/nginx/conf.d/agentdeck-relay-${config.publicPort}.conf && echo yes || echo no",
        ).stdout.trim() == "yes"
        if (config.publicPort in busyPorts && !existingNginxConf) {
            throw RelayError("Порт ${config.publicPort} уже занят другим сервисом на сервере. Выберите другой порт (например 8445), чтобы не затронуть существующие сервисы.")
        }
        val loopbackPort = pickFreeLoopbackPort(busyPorts)
        report(1, "Сервер Linux ($archRaw) готов, локальный порт Relay: $loopbackPort", "OS=$osName/$archRaw, loopback=$loopbackPort, public=${config.publicPort}")

        // Step 2: Isolated Node.js >= 22 check/install
        report(2, "Проверка Node.js (>= 22)…")
        val nodeCheck = sshExec(
            session,
            "for b in \$(command -v node 2>/dev/null) /opt/agentdeck/node/bin/node /usr/local/bin/node; do " +
                "if [ -x \"\$b\" ]; then v=\$(\"\$b\" -v 2>/dev/null | sed 's/^v//' | cut -d. -f1); " +
                "if [ -n \"\$v\" ] && [ \"\$v\" -ge 22 ] 2>/dev/null; then echo \"\$b\"; exit 0; fi; fi; done",
        ).stdout.trim().lineSequence().firstOrNull()?.trim().orEmpty()

        val nodeBin = if (nodeCheck.isNotBlank()) {
            report(2, "Найден совместимый Node.js: $nodeCheck", "Using existing Node: $nodeCheck")
            nodeCheck
        } else {
            val nodeArch = when {
                archRaw.contains("aarch64", true) || archRaw.contains("arm64", true) -> "arm64"
                archRaw.contains("x86_64", true) || archRaw.contains("amd64", true) -> "x64"
                else -> throw RelayError("Неподдерживаемая архитектура сервера для автоустановки Node.js: $archRaw")
            }
            report(2, "Установка изолированного Node.js v22 в /opt/agentdeck/node…", "Installing Node v22.14.0 ($nodeArch) into /opt/agentdeck/node")
            sshRunChecked(
                session,
                "if ! command -v curl >/dev/null 2>&1 || ! command -v xz >/dev/null 2>&1; then " +
                    "if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -y && apt-get install -y curl xz-utils ca-certificates; " +
                    "elif command -v dnf >/dev/null 2>&1; then dnf install -y curl xz ca-certificates; " +
                    "elif command -v yum >/dev/null 2>&1; then yum install -y curl xz ca-certificates; fi; fi && " +
                    "mkdir -p /opt/agentdeck/node && " +
                    "curl -fsSL https://nodejs.org/dist/v22.14.0/SHASUMS256.txt -o /tmp/ad-node.sums && " +
                    "curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-$nodeArch.tar.xz -o /tmp/ad-node.tar.xz && " +
                    "expected=\$(grep \"  node-v22.14.0-linux-$nodeArch.tar.xz\$\" /tmp/ad-node.sums | awk '{print \$1}') && " +
                    "[ -n \"\$expected\" ] && echo \"\$expected  /tmp/ad-node.tar.xz\" | sha256sum -c - && " +
                    "tar -xJf /tmp/ad-node.tar.xz --strip-components=1 -C /opt/agentdeck/node && " +
                    "rm -f /tmp/ad-node.tar.xz /tmp/ad-node.sums && chmod -R a+rX /opt/agentdeck/node && " +
                    "/opt/agentdeck/node/bin/node -v",
                "Не удалось установить Node.js v22",
                timeoutMs = 300_000,
            )
            "/opt/agentdeck/node/bin/node"
        }

        // Step 3: Upload Relay payload via SFTP
        report(3, "Загрузка AgentDeck Relay на сервер…")
        sshRunChecked(session, "install -d -m 0755 /opt/agentdeck /opt/agentdeck/dist /opt/agentdeck/node_modules", "Не удалось создать каталоги")
        val relayBytes = context.assets.open("deploy/relay.mjs").use { it.readBytes() }
        val wsTarBytes = context.assets.open("deploy/relay-ws.tar").use { it.readBytes() }
        sftpWriteBytes(session, relayBytes, "/opt/agentdeck/relay.mjs.new", 0b110_100_100)
        sftpWriteBytes(session, wsTarBytes, "/opt/agentdeck/relay-ws.tar", 0b110_100_100)
        sshRunChecked(
            session,
            "rm -rf /opt/agentdeck/node_modules/ws && " +
                "tar -xf /opt/agentdeck/relay-ws.tar -C /opt/agentdeck/node_modules && " +
                "rm -f /opt/agentdeck/relay-ws.tar && " +
                "mv /opt/agentdeck/relay.mjs.new /opt/agentdeck/relay.mjs && " +
                "chmod 0644 /opt/agentdeck/relay.mjs && chmod -R a+rX /opt/agentdeck/node_modules",
            "Не удалось распаковать Relay на сервере",
        )
        val downloadNames = listOf(
            "install-windows.ps1",
            "agentdeck-host-windows.zip",
            "install-linux.sh",
            "agentdeck-host-linux.tar.gz",
        )
        var uploadedDownloads = 0
        for (name in downloadNames) {
            val bytes = runCatching { context.assets.open("deploy/downloads/$name").use { it.readBytes() } }.getOrNull() ?: continue
            sftpWriteBytes(session, bytes, "/opt/agentdeck/dist/$name", 0b110_100_100)
            uploadedDownloads++
        }
        var uploadedApk = false
        runCatching {
            val apkFile = java.io.File(context.applicationInfo.sourceDir)
            if (apkFile.isFile) {
                sftpWriteBytes(session, apkFile.readBytes(), "/opt/agentdeck/dist/agentdeck-debug.apk", 0b110_100_100)
                uploadedApk = true
            }
        }
        report(
            3,
            "Файлы Relay распакованы",
            "Uploaded relay.mjs (${relayBytes.size} bytes) + ws dependency, downloads=$uploadedDownloads, apk=$uploadedApk",
        )

        // Step 4: Configure environment + systemd service
        report(4, "Настройка службы agentdeck-relay…")
        val connectHost = domain.ifBlank { rawHost }
        val urlHost = if (connectHost.contains(":") && !connectHost.startsWith("[")) "[$connectHost]" else connectHost
        val publicUrl = "https://$urlHost:${config.publicPort}"
        val randomSecret = ByteArray(32).apply { SecureRandom().nextBytes(this) }.joinToString("") { "%02x".format(it) }
        val envInit = """
PUBLIC_URL=$publicUrl
RELAY_SECRET=$randomSecret
ALLOW_REGISTRATION=first-user
ALLOW_PUBLIC_APK=false
TRUST_PROXY=true
TRUSTED_PROXIES=127.0.0.1,::1
APP_VERSION=$APP_VERSION
APP_VERSION_CODE=$APP_VERSION_CODE
APK_PATH=/opt/agentdeck/dist/agentdeck-debug.apk
""".trimIndent() + "\n"
        val lockedEnv = envInit.replace("ALLOW_REGISTRATION=first-user", "ALLOW_REGISTRATION=false")
        sshRunChecked(session, "install -d -m 0750 /etc/agentdeck", "Не удалось создать /etc/agentdeck")
        sftpWriteBytes(session, envInit.toByteArray(Charsets.UTF_8), "/etc/agentdeck/relay.env", 0b110_000_000)
        sftpWriteBytes(
            session,
            buildSystemdUnit(nodeBin, loopbackPort).toByteArray(Charsets.UTF_8),
            "/etc/systemd/system/agentdeck-relay.service",
            0b110_100_100,
        )
        sshRunChecked(
            session,
            "systemctl daemon-reload && systemctl enable --now agentdeck-relay && systemctl restart agentdeck-relay && " +
                "for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS http://127.0.0.1:$loopbackPort/v1/healthz && exit 0; sleep 1; done; exit 1",
            "Служба agentdeck-relay не запустилась",
        )
        report(4, "Служба agentdeck-relay запущена", "Relay healthz OK on 127.0.0.1:$loopbackPort")

        // Step 5: Create owner account before exposing the relay via nginx, then lock registration.
        report(5, "Создание учётной записи владельца…")
        val regJson = buildJsonObject {
            put("email", config.adminEmail.trim())
            put("password", config.adminPassword)
            put("displayName", config.adminName.trim().ifBlank { "Владелец" })
        }.toString()
        val regPath = "/etc/agentdeck/owner-register.json"
        sftpWriteBytes(session, regJson.toByteArray(Charsets.UTF_8), regPath, 0b110_000_000)
        val regOut = sshExec(
            session,
            "curl -sS -w '\\n%{http_code}' -H 'Content-Type: application/json' -d @${shellQuote(regPath)} " +
                "http://127.0.0.1:$loopbackPort/v1/auth/register; rc=\$?; rm -f ${shellQuote(regPath)}; exit \$rc",
        )
        val regLines = regOut.stdout.trim().lines()
        val regHttp = regLines.lastOrNull()?.toIntOrNull() ?: 0
        val restartCmd = "systemctl restart agentdeck-relay && " +
            "for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS http://127.0.0.1:$loopbackPort/v1/healthz && exit 0; sleep 1; done; exit 1"
        if (regOut.code != 0 || regHttp != 201) {
            val lockError = runCatching {
                sftpWriteBytes(session, lockedEnv.toByteArray(Charsets.UTF_8), "/etc/agentdeck/relay.env", 0b110_000_000)
                sshRunChecked(session, restartCmd, "Не удалось перезапустить Relay после закрытия регистрации")
            }.exceptionOrNull()
            val lockNote = if (lockError == null) "Регистрация закрыта." else "Не удалось закрыть регистрацию: ${lockError.message.orEmpty()}"
            throw RelayError("Не удалось создать аккаунт владельца (HTTP $regHttp). $lockNote")
        }
        sftpWriteBytes(session, lockedEnv.toByteArray(Charsets.UTF_8), "/etc/agentdeck/relay.env", 0b110_000_000)
        sshRunChecked(session, restartCmd, "Не удалось перезапустить Relay после закрытия регистрации")
        report(5, "Владелец создан, регистрация закрыта", "Owner registered; ALLOW_REGISTRATION=false")

        // Step 6: Non-destructive nginx + TLS on isolated port
        report(6, "Настройка изолированного HTTPS nginx на порту ${config.publicPort}…")
        val hasNginx = sshExec(session, "command -v nginx && command -v openssl && command -v curl").code == 0
        if (!hasNginx) {
            report(6, "Установка nginx и openssl…", "Installing nginx and openssl")
            sshRunChecked(
                session,
                "if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -y && apt-get install -y nginx openssl curl; " +
                    "elif command -v dnf >/dev/null 2>&1; then dnf install -y nginx openssl curl; " +
                    "elif command -v yum >/dev/null 2>&1; then yum install -y nginx openssl curl; " +
                    "else echo 'Unsupported package manager' >&2; exit 1; fi",
                "Не удалось установить nginx / openssl",
                timeoutMs = 300_000,
            )
        }

        var certPath = "/etc/agentdeck/tls/cert.pem"
        var keyPath = "/etc/agentdeck/tls/key.pem"
        var pinnedSha256: String? = null
        val isIpLiteral = Regex("^(\\d{1,3}\\.){3}\\d{1,3}$").matches(connectHost) || connectHost.contains(":")

        if (domain.isNotBlank()) {
            val leFull = "/etc/letsencrypt/live/$domain/fullchain.pem"
            val leKey = "/etc/letsencrypt/live/$domain/privkey.pem"
            val hasLe = sshExec(session, "test -s ${shellQuote(leFull)} && test -s ${shellQuote(leKey)}").code == 0
            if (hasLe) {
                certPath = leFull
                keyPath = leKey
                report(6, "Найден существующий сертификат Let's Encrypt для $domain", "Using existing Let's Encrypt cert for $domain")
            } else if (80 !in busyPorts) {
                val leTry = sshExec(
                    session,
                    "command -v certbot >/dev/null 2>&1 && certbot certonly --standalone -d ${shellQuote(domain)} --non-interactive --agree-tos --register-unsafely-without-email",
                    timeoutMs = 120_000,
                )
                if (leTry.code == 0 && sshExec(session, "test -s ${shellQuote(leFull)}").code == 0) {
                    certPath = leFull
                    keyPath = leKey
                    report(6, "Выпущен сертификат Let's Encrypt для $domain", "Issued Let's Encrypt cert for $domain")
                }
            }
        }

        if (pinnedSha256 == null && certPath == "/etc/agentdeck/tls/cert.pem") {
            val san = if (isIpLiteral) "IP:$connectHost" else "DNS:$connectHost"
            sshRunChecked(
                session,
                "install -d -m 0755 /etc/agentdeck/tls && " +
                    "openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 " +
                    "-keyout /etc/agentdeck/tls/key.pem -out /etc/agentdeck/tls/cert.pem " +
                    "-subj ${shellQuote("/CN=$connectHost")} -addext ${shellQuote("subjectAltName=$san")} && " +
                    "chmod 0600 /etc/agentdeck/tls/key.pem && chmod 0644 /etc/agentdeck/tls/cert.pem",
                "Не удалось создать TLS-сертификат",
            )
            val fpOut = sshRunChecked(
                session,
                "openssl x509 -in /etc/agentdeck/tls/cert.pem -noout -fingerprint -sha256",
                "Не удалось прочитать SHA-256 отпечаток сертификата",
            )
            pinnedSha256 = parseSha256Fingerprint(fpOut)
                ?: throw RelayError("Некорректный SHA-256 отпечаток сертификата")
            report(6, "Сгенерирован TLS-сертификат (SHA-256 pinning)", "TLS cert SHA-256=${pinnedSha256.take(16)}…")
        }

        val nginxConfPath = "/etc/nginx/conf.d/agentdeck-relay-${config.publicPort}.conf"
        sshRunChecked(session, "install -d -m 0755 /etc/nginx/conf.d", "Не удалось создать /etc/nginx/conf.d")
        val nginxConf = buildNginxProxyConfig(config.publicPort, loopbackPort, connectHost, certPath, keyPath)
        sftpWriteBytes(session, nginxConf.toByteArray(Charsets.UTF_8), nginxConfPath, 0b110_100_100)

        val nginxTest = sshExec(session, "nginx -t")
        if (nginxTest.code != 0) {
            sshExec(session, "rm -f ${shellQuote(nginxConfPath)}")
            val err = (nginxTest.stderr.ifBlank { nginxTest.stdout }).trim().takeLast(320)
            throw RelayError("Конфиг nginx не прошёл проверку (изменения отменены, существующие сайты не затронуты):\n$err")
        }
        sshRunChecked(
            session,
            "(systemctl is-active nginx >/dev/null 2>&1 && systemctl reload nginx) || systemctl enable --now nginx",
            "Не удалось применить конфигурацию nginx",
        )
        sshExec(session, "if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then ufw allow ${config.publicPort}/tcp; fi")
        report(6, "HTTPS-прокси активен на порту ${config.publicPort}", "nginx reloaded safely on port ${config.publicPort}")

        report(7, "Готово! Сервер развёрнут: $publicUrl", "Deployment finished: $publicUrl")

        VpsDeployResult(
            url = publicUrl,
            label = domain.ifBlank { rawHost },
            pinnedSha256 = pinnedSha256,
        )
    } finally {
        session.disconnect()
    }
}
