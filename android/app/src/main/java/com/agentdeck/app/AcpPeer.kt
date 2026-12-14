package com.agentdeck.app

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*

internal class RpcFailure(val rpcCode: Long?, message: String?) : RelayError(
    listOfNotNull("Ошибка ACP", message).joinToString("\n"),
)

internal class AcpPeer(private val socket: SocketFeed, private val receive: (Rpc.Call) -> Unit) {
    private var id = 0L
    private val waiting = mutableMapOf<JsonPrimitive, (Rpc.Reply) -> Unit>()

    suspend fun request(method: String, params: JsonObject = fields(), timeout: Long = 30_000,
                        onResult: (JsonObject) -> Unit = {}): JsonObject {
        val number = ++id
        val key = JsonPrimitive(number)
        val result = CompletableDeferred<JsonObject>()
        waiting[key] = { reply ->
            val error = reply.error
            val value = reply.result.obj()
            if (error != null) result.completeExceptionally(RpcFailure(error.num("code"), error.str("message")))
            else {
                try {
                    onResult(value)
                    result.complete(value)
                } catch (e: Exception) {
                    result.completeExceptionally(e)
                }
            }
        }
        try {
            socket.send(rpcCall(method, params, number))
            return withTimeoutOrNull(timeout) { result.await() }
                ?: throw RelayError("Агент не ответил вовремя")
        } finally {
            waiting.remove(key)
        }
    }

    suspend fun read() {
        try {
            for (raw in socket.frames) when (val message = parseRpc(raw)) {
                is Rpc.Reply -> waiting.remove(message.id)?.invoke(message)
                is Rpc.Call -> receive(message)
                null -> Unit
            }
        } finally {
            waiting.values.toList().forEach { callback ->
                callback(Rpc.Reply(JsonPrimitive(0), null, buildJsonObject {
                    put("code", -32000)
                    put("message", "Соединение с агентом потеряно")
                }))
            }
            waiting.clear()
        }
    }
    fun send(data: JsonObject) = socket.send(data)
    fun close() = socket.close()
}

internal suspend fun AcpPeer.initialize(): JsonObject {
    val result = request("initialize", buildJsonObject {
        put("protocolVersion", 1)
        put("clientCapabilities", buildJsonObject {})
        put("clientInfo", fields("name" to "agentdeck-android", "version" to "1.0"))
    })
    if (result.num("protocolVersion") != 1L) throw RelayError("Агент использует несовместимую версию ACP")
    return result
}
