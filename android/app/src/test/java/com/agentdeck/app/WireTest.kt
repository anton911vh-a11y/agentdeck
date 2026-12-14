package com.agentdeck.app

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class WireTest {
    @Test fun distinguishesRequestsNotificationsAndReplies() {
        val request = parseRpc("""{"jsonrpc":"2.0","id":"permit","method":"session/request_permission","params":{"sessionId":"s"}}""")
        assertEquals(Rpc.Call(JsonPrimitive("permit"), "session/request_permission", fields("sessionId" to "s")), request)
        val notification = parseRpc("""{"jsonrpc":"2.0","method":"session/update","params":{}}""") as Rpc.Call
        assertNull(notification.id)
        assertEquals(Rpc.Reply(JsonPrimitive(7), JsonNull, null), parseRpc("""{"jsonrpc":"2.0","id":7,"result":null}"""))
        val failure = parseRpc("""{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"missing"}}""") as Rpc.Reply
        assertEquals(-32601L, failure.error?.num("code"))
    }

    @Test fun rejectsMalformedFrames() {
        listOf("", "garbage", "[]", "null", """{"jsonrpc":2.0}""",
            """{"jsonrpc":"2.0","method":[],"id":2}""",
            """{"jsonrpc":"2.0","method":"foo","id":true}""",
            """{"jsonrpc":"2.0","id":2,"error":[]}""",
            """{"jsonrpc":"2.0","id":2,"result":{},"error":{"code":1,"message":"oops"}}""",
        ).forEach { assertNull(it, parseRpc(it)) }
    }

    @Test fun mapsStreamingUpdatesAndToolPatches() {
        fun Conversation.apply(raw: String) = update(parseJson(raw)!!)
        val chat = Conversation()
            .apply("""{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"При"}}}""")
            .apply("""{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"вет"}}}""")
            .apply("""{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Обдумываю"}}""")
            .apply("""{"sessionUpdate":"tool_call","toolCallId":"t","title":"Чтение","status":"pending"}""")
            .apply("""{"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed","content":[{"type":"content","content":{"type":"text","text":"Вывод"}}]}""")
            .apply("""{"sessionUpdate":"plan","entries":[{"content":"Шаг","status":"completed"}]}""")
            .apply("""{"sessionUpdate":"usage_update","used":12,"size":100}""")
        assertEquals(ChatItem.Text("Привет", "assistant"), chat.items[0])
        assertEquals(ChatItem.Text("Обдумываю", "thinking"), chat.items[1])
        assertEquals(ChatItem.Tool("t", "Чтение", "completed", "Вывод"), chat.items[2])
        assertEquals(ChatItem.Plan(listOf("Завершено  Шаг")), chat.items[3])
        assertEquals("Контекст 12 / 100", chat.usage)
        assertEquals(chat, chat.apply("""{"update":[]}"""))
    }

    @Test fun restoresHistoryInSequenceAndReadsGroupedModelChoices() {
        val history = parseJson("""{"entries":[
            {"seq":3,"kind":"assistant","payload":{"result":{"stopReason":"end_turn","usage":{"inputTokens":7}}}},
            {"seq":2,"kind":"update","payload":{"params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Ответ"}}}}},
            {"seq":1,"kind":"user","payload":{"params":{"prompt":[{"type":"text","text":"Вопрос"}]}}},
            {"seq":4,"kind":"update","payload":{"params":{"update":{"sessionUpdate":"config_option_update","configOptions":[
                {"id":"model","name":"Модель","type":"select","currentValue":"a","options":[{"group":"g","options":[{"value":"a","name":"А"}]}]}
            ]}}}}]}""")
        val chat = rebuildTranscript(history?.get("entries"))
        assertEquals(listOf(ChatItem.Text("Вопрос", "user"), ChatItem.Text("Ответ", "assistant")), chat.items)
        assertEquals("end_turn", chat.stopReason)
        assertEquals("Входные токены 7", chat.usage)
        assertEquals(listOf(ConfigOption("model", "Модель", "a", listOf(Choice("a", "А")))), chat.options)
    }
}
