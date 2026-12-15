package com.agentdeck.app

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun VpsDeploySheet(
    relay: Relay,
    dismiss: () -> Unit,
    onDeployed: suspend (VpsDeployResult, email: String, password: String) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var host by rememberSaveable { mutableStateOf("") }
    var sshPort by rememberSaveable { mutableStateOf("22") }
    var username by rememberSaveable { mutableStateOf("root") }
    var useKey by rememberSaveable { mutableStateOf(false) }
    var sshPassword by remember { mutableStateOf("") }
    var privateKey by remember { mutableStateOf("") }
    var publicPort by rememberSaveable { mutableStateOf("8444") }
    var domain by rememberSaveable { mutableStateOf("") }
    var adminEmail by rememberSaveable { mutableStateOf("") }
    var adminPassword by remember { mutableStateOf("") }
    var adminName by rememberSaveable { mutableStateOf("Владелец") }

    var deploying by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf<VpsDeployProgress?>(null) }
    var logs by remember { mutableStateOf(emptyList<String>()) }
    var error by remember { mutableStateOf<String?>(null) }
    var result by remember { mutableStateOf<VpsDeployResult?>(null) }
    var pendingHostKey by remember { mutableStateOf<SshHostKeyConfirmationException?>(null) }

    fun startDeploy(expectedHostKeySha256: String? = null) {
        scope.launch {
            deploying = true
            error = null
            if (expectedHostKeySha256 == null) logs = emptyList()
            try {
                val deployed = deployVps(
                    context,
                    VpsDeployConfig(
                        host = host,
                        sshPort = sshPort.toIntOrNull() ?: 22,
                        username = username,
                        password = sshPassword,
                        privateKey = privateKey,
                        publicPort = publicPort.toIntOrNull() ?: 8444,
                        domain = domain,
                        adminEmail = adminEmail,
                        adminPassword = adminPassword,
                        adminName = adminName,
                        expectedHostKeySha256 = expectedHostKeySha256,
                    ),
                ) { p ->
                    progress = p
                    p.logLine?.let { logs = logs + it }
                }
                relay.saveProfile(
                    ServerProfile(
                        url = deployed.url,
                        label = deployed.label,
                        pinnedCertSha256 = deployed.pinnedSha256,
                    ),
                )
                result = deployed
                onDeployed(deployed, adminEmail.trim(), adminPassword)
                dismiss()
            } catch (e: SshHostKeyConfirmationException) {
                pendingHostKey = e
                progress = null
            } catch (e: Exception) {
                error = e.message ?: "Не удалось развернуть сервер"
            } finally {
                deploying = false
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!deploying) dismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Развернуть сервер (VPS)", style = MaterialTheme.typography.headlineSmall)
            Text(
                "Устанавливает Node 22 + AgentDeck Relay и отдельный HTTPS-прокси nginx на выбранном порту (по умолчанию 8444). " +
                    "Существующие сайты, Xray и порты 80/443 не затрагиваются.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            if (result == null) {
                Field(host, { host = it }, "IP или домен VPS", keyboardType = KeyboardType.Uri)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = sshPort,
                        onValueChange = { sshPort = it.filter(Char::isDigit) },
                        label = { Text("SSH порт") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                    OutlinedTextField(
                        value = publicPort,
                        onValueChange = { publicPort = it.filter(Char::isDigit) },
                        label = { Text("HTTPS порт") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                }
                Field(username, { username = it }, "Пользователь SSH (root)")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = !useKey, onClick = { useKey = false }, label = { Text("Пароль root") }, enabled = !deploying)
                    FilterChip(selected = useKey, onClick = { useKey = true }, label = { Text("Приватный ключ") }, enabled = !deploying)
                }
                if (!useKey) {
                    OutlinedTextField(
                        value = sshPassword,
                        onValueChange = { sshPassword = it },
                        label = { Text("Пароль SSH") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    )
                } else {
                    Field(privateKey, { privateKey = it }, "SSH Private Key (PEM / OpenSSH)", multiline = true)
                }
                Field(domain, { domain = it }, "Домен (необязательно, для Let's Encrypt)")
                HorizontalDivider()
                Text("Аккаунт владельца на новом сервере", style = MaterialTheme.typography.titleSmall)
                Field(adminEmail, { adminEmail = it }, "Email владельца", keyboardType = KeyboardType.Email)
                OutlinedTextField(
                    value = adminPassword,
                    onValueChange = { adminPassword = it },
                    label = { Text("Пароль владельца (от 8 символов)") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                )
                Field(adminName, { adminName = it }, "Имя")
            }

            ErrorText(error)

            progress?.let { prog ->
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        "Шаг ${prog.step}/${prog.totalSteps}: ${prog.status}",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    LinearProgressIndicator(
                        progress = { (prog.step.toFloat() / prog.totalSteps.toFloat()).coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            if (logs.isNotEmpty()) {
                Surface(color = MaterialTheme.colorScheme.surfaceContainer, shape = RoundedCornerShape(12.dp)) {
                    Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        logs.takeLast(10).forEach { line ->
                            Text(line, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }

            if (result == null) {
                Button(
                    onClick = { startDeploy() },
                    enabled = !deploying && host.isNotBlank() && adminEmail.isNotBlank() && adminPassword.length >= 8 &&
                        (sshPassword.isNotBlank() || privateKey.isNotBlank()),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) {
                    Text(if (deploying) "Развёртывание…" else "Развернуть и войти")
                }
            }
        }
    }

    pendingHostKey?.let { hk ->
        AlertDialog(
            onDismissRequest = { pendingHostKey = null },
            title = { Text("Подтвердите SSH-ключ сервера") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Сервер: ${hk.host}:${hk.port}")
                    Text("Тип ключа: ${hk.keyType}")
                    Text("Отпечаток (OpenSSH):", style = MaterialTheme.typography.labelMedium)
                    Text(hk.fingerprintDisplay, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                    Text("SHA-256 (hex): ${hk.fingerprintSha256}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                    Text(
                        "Убедитесь, что отпечаток совпадает с вашим VPS, прежде чем передавать пароль root.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    val fp = hk.fingerprintSha256
                    pendingHostKey = null
                    startDeploy(expectedHostKeySha256 = fp)
                }) { Text("Доверять и продолжить") }
            },
            dismissButton = {
                TextButton(onClick = { pendingHostKey = null }) { Text("Отмена") }
            },
        )
    }
}
