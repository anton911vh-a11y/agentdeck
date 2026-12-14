package com.agentdeck.app

import android.util.Base64
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction

internal data class TaskState(
    val archive: List<TaskRecord> = emptyList(), val task: TaskRecord? = null,
    val log: String = "", val connectionError: String? = null, val exitCode: Long? = null,
)

internal class TasksViewModel(
    private val container: AppContainer, hostId: String, agentId: String,
) : ActionViewModel() {
    private val relay = container.relay
    private val owner = relay.session.value
    private val historyKey = "${owner?.origin}|${owner?.user?.id}|$hostId|$agentId"
    private val createPath = "/v1/hosts/${segment(hostId)}/agents/${segment(agentId)}/tasks"
    private val mutable = MutableStateFlow(TaskState())
    val state = mutable.asStateFlow()
    private var streamJob: Job? = null

    init {
        launchAction {
            mutable.update { it.copy(archive = container.tasks(historyKey)) }
        }
    }

    fun create(prompt: String, cwd: String?) = launchAction {
        val body = buildJsonObject {
            put("prompt", prompt)
            cwd?.let { put("cwd", it) }
        }
        val response = relay.request("POST", createPath, body)
        val id = response.str("taskId") ?: throw RelayError("Сервер не вернул идентификатор задачи")
        val record = TaskRecord(id, response.str("status") ?: "running", prompt)
        try {
            persist(record)
        } finally {
            watch(record)
        }
    }

    fun open(record: TaskRecord) { watch(record) }

    fun cancel() = launchAction {
        val id = mutable.value.task?.id ?: return@launchAction
        relay.request("POST", "/v1/tasks/${segment(id)}/cancel")
    }

    private suspend fun persist(record: TaskRecord) {
        container.saveTask(historyKey, record)
        mutable.update { it.copy(archive = container.tasks(historyKey)) }
    }

    private fun watch(record: TaskRecord) {
        streamJob?.cancel()
        mutable.update { it.copy(task = record, log = "", connectionError = null, exitCode = null) }
        streamJob = viewModelScope.launch {
            val path = "/v1/tasks/${segment(record.id)}"
            var backoff = 1000L
            while (isActive) {
                try {
                    val socket = relay.socket("$path/stream")
                    val stdout = Utf8Chunks()
                    val stderr = Utf8Chunks()
                    mutable.update { it.copy(connectionError = null, log = "") }
                    try {
                        for (raw in socket.frames) {
                            val frame = parseJson(raw) ?: continue
                            when (frame.str("type")) {
                                "output" -> {
                                    val data = frame.str("data") ?: continue
                                    val bytes = runCatching { Base64.decode(data, Base64.DEFAULT) }.getOrNull() ?: continue
                                    val error = frame.str("stream") == "stderr"
                                    val text = (if (error) stderr else stdout).decode(bytes)
                                    append(text)
                                }
                                "status" -> {
                                    val status = frame.str("status") ?: continue
                                    if (status in terminal) {
                                        append(stdout.finish() + stderr.finish())
                                        finish(record, status, frame.num("exitCode"))
                                        return@launch
                                    }
                                }
                            }
                        }
                    } finally {
                        socket.close()
                    }
                    val task = relay.request("GET", path)["task"].obj()
                    val status = task.str("status")
                    if (status in terminal) {
                        finish(record, status.orEmpty(), task.num("exitCode"))
                        return@launch
                    }
                    throw RelayError("Поток журнала закрыт")
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    val task = try {
                        relay.request("GET", path)["task"].obj()
                    } catch (statusError: Exception) {
                        if (statusError is CancellationException) throw statusError
                        if (statusError is RelayError && statusError.status == 404) {
                            mutable.update { it.copy(connectionError = statusError.russian()) }
                            return@launch
                        }
                        null
                    }
                    val status = task?.str("status")
                    if (status in terminal) {
                        finish(record, status.orEmpty(), task?.num("exitCode"))
                        return@launch
                    }
                    mutable.update { it.copy(connectionError = "${e.russian()} · переподключение…") }
                }
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(60_000)
            }
        }
    }

    private fun append(text: String) {
        if (text.isNotEmpty()) mutable.update { it.copy(log = (it.log + text).takeLast(200_000)) }
    }

    private suspend fun finish(record: TaskRecord, status: String, exitCode: Long?) {
        val finished = record.copy(status = status)
        mutable.update { it.copy(task = finished, connectionError = null, exitCode = exitCode) }
        if (record.status !in terminal) container.notifications.post("Задача завершилась", taskLabel(status))
        persist(finished)
    }

    companion object { private val terminal = setOf("done", "cancelled", "error") }
}

private class Utf8Chunks {
    private var tail = ByteArray(0)
    private val decoder = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE).onUnmappableCharacter(CodingErrorAction.REPLACE)

    fun decode(bytes: ByteArray, end: Boolean = false): String {
        val input = ByteBuffer.wrap(tail + bytes)
        val output = CharBuffer.allocate(input.remaining() + 1)
        decoder.decode(input, output, end)
        if (end) decoder.flush(output)
        tail = ByteArray(input.remaining()).also { input.get(it) }
        output.flip()
        return output.toString()
    }

    fun finish() = decode(ByteArray(0), end = true)
}

internal fun taskLabel(value: String) = when (value) {
    "running" -> "Выполняется"
    "done" -> "Готово"
    "error" -> "Ошибка"
    "cancelled" -> "Отменено"
    else -> value
}
