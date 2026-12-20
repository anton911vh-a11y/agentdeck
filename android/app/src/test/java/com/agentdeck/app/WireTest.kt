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

    @Test fun validatesRelaySecurityDeployInputsAndErrorLabels() {
        assertEquals("Ошибка выполнения", stopLabel("error"))

        assertEquals("https://relay.example.com:8444", relayOrigin("https://relay.example.com:8444/"))
        assertEquals("http://localhost:8787", relayOrigin("http://localhost:8787"))
        assertEquals("http://host.local:8787", relayOrigin("http://host.local:8787"))
        assertThrows(RelayError::class.java) { relayOrigin("http://192.168.1.5:8787") }
        assertThrows(RelayError::class.java) { relayOrigin("http://relay.example.com:8787") }

        assertEquals("203.0.113.10", validateDeployHost("203.0.113.10"))
        assertEquals("relay.example.com", validateDeployHost(" relay.example.com "))
        assertThrows(RelayError::class.java) { validateDeployHost("bad host; rm -rf /") }
        assertEquals("root", validateSshUsername(""))
        assertThrows(RelayError::class.java) { validateSshUsername("root;whoami") }
        assertEquals("relay.example.com", validateDeployDomain("relay.example.com"))
        assertThrows(RelayError::class.java) { validateDeployDomain("evil.com\nInjected") }

        assertEquals("0.0.9", sanitizeVersionTag("v0.0.9"))
        assertNull(sanitizeVersionTag("../evil"))
        val validVer = parseServerVersion(
            parseJson("""{"appVersion":"v0.0.9","apkUrl":"/download/agentdeck.apk","apkSha256":"${"a".repeat(64)}"}""")!!,
            "https://relay.example.com:8444",
        )
        assertEquals("https://relay.example.com:8444/download/agentdeck.apk", validVer?.downloadUrl)
        assertNull(parseServerVersion(
            parseJson("""{"appVersion":"0.0.9","apkUrl":"http://evil.example/a.apk"}""")!!,
            "https://relay.example.com:8444",
        ))
        assertNull(parseServerVersion(
            parseJson("""{"appVersion":"0.0.9","apkUrl":"https://evil.example/a.apk","apkSha256":"${"a".repeat(64)}"}""")!!,
            "https://relay.example.com:8444",
        ))
        assertNull(parseServerVersion(
            parseJson("""{"appVersion":"0.0.9","apkUrl":"/download/agentdeck.apk","apkSha256":"${"a".repeat(64)}"}""")!!,
            "http://127.0.0.1:8787",
        ))
    }

    @Test fun parsesAgentQuotaAndFormatsResetTimes() {
        val quota = parseAgentQuota(parseJson("""{
            "exhausted": true,
            "planType": "plus",
            "summary": "Лимит Codex исчерпан",
            "resetsAt": "2026-12-15T12:23:00Z",
            "windows": [
                {"label": "5 ч", "usedPercent": 100, "windowMinutes": 300, "resetsAt": "2026-12-15T12:23:00Z"},
                {"label": "Неделя", "usedPercent": 63, "windowMinutes": 10080, "resetsAt": "2026-12-19T10:34:00Z"}
            ]
        }"""))
        assertNotNull(quota)
        assertTrue(quota!!.exhausted)
        assertEquals("plus", quota.planType)
        assertEquals(2, quota.windows.size)
        assertEquals("5 ч", quota.windows[0].label)
        assertEquals(100, quota.windows[0].usedPercent)

        val zone = java.time.ZoneId.of("Europe/Moscow")
        val now = java.time.Instant.parse("2026-12-15T09:00:00Z") // 12:00 MSK
        assertEquals("в 15:23 (через 3 ч 23 мин)", formatQuotaReset("2026-12-15T12:23:00Z", now, zone))
        assertEquals("19 дек. в 13:34 (через 4 дн. 1 ч)", formatQuotaReset("2026-12-19T10:34:00Z", now, zone))
    }

    @Test fun preservesImageAttachmentsInHistoryAndUpdates() {
        val snap = chatSnapshot(parseJson("""{
            "sessionId": "s1",
            "cwd": "/work/app",
            "messages": [
                {"role": "user", "text": "", "images": [{"data": "AQID", "mimeType": "image/png", "name": "shot.png"}]}
            ]
        }""")!!)
        assertEquals(1, snap.conversation.items.size)
        val first = snap.conversation.items[0] as ChatItem.Text
        assertEquals("user", first.role)
        assertEquals(1, first.images.size)
        assertEquals("AQID", first.images[0].base64Data)
        assertEquals("shot.png", first.images[0].name)

        val streamed = Conversation().update(parseJson("""{
            "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "image", "data": "BAUG", "mimeType": "image/jpeg"}}
        }""")!!)
        val streamedItem = streamed.items.single() as ChatItem.Text
        assertEquals(1, streamedItem.images.size)
        assertEquals("BAUG", streamedItem.images[0].base64Data)
    }

    @Test fun parsesDeepSeekBalanceAntigravityGroupsAndBranchSeedQuote() {
        val dsh = parseAgentQuota(parseJson("""{
            "exhausted": false,
            "planType": "DeepSeek",
            "creditsBalance": "$7.15",
            "summary": "Баланс DeepSeek: $7.15 · потрачено $12.85",
            "windows": []
        }"""))
        assertNotNull(dsh)
        assertEquals("$7.15", dsh!!.creditsBalance)
        assertFalse(dsh.exhausted)

        val agy = parseAgentQuota(parseJson("""{
            "exhausted": false,
            "planType": "Antigravity",
            "windows": [
                {"group": "Gemini", "label": "Gemini · 5 ч", "usedPercent": 71, "windowMinutes": 300},
                {"group": "Gemini", "label": "Gemini · Неделя", "usedPercent": 87, "windowMinutes": 10080},
                {"group": "Claude/GPT", "label": "Claude/GPT · Неделя", "usedPercent": 93, "windowMinutes": 10080}
            ]
        }"""))!!
        assertEquals("Нед 87%", shortQuotaChipLabel(selectQuotaChipWindow(agy, "Gemini 4 Neon")!!))
        assertEquals("Нед 93%", shortQuotaChipLabel(selectQuotaChipWindow(agy, "Claude Opus 5.5")!!))

        val branched = chatSnapshot(parseJson("""{
            "sessionId": "s2",
            "cwd": "/work/app",
            "seedQuote": "Выделенный фрагмент",
            "messages": []
        }""")!!)
        assertEquals("Выделенный фрагмент", branched.seedQuote)
    }

    @Test fun keepsParentRoomTasksAndDecodesRoomSpaceDtos() {
        val parent = RoomTask(id = "rtask-000001", title = "Parent", status = "in_progress")
        val child = RoomTask(id = "rtask-000002", title = "Child", status = "open", parentId = "rtask-000001")
        val solo = RoomTask(id = "rtask-000003", title = "Solo", status = "open")
        assertEquals(listOf(parent, solo), topLevelRoomTasks(listOf(parent, child, solo)))

        val invite = parseJson("""{"roomId":"r1","roomName":"Backend","projectPath":"/work","ownerId":"u1","invitedBy":"u1","invitedByName":"Owner"}""")!!.decode<RoomInvitationView>()
        assertEquals("Backend", invite.roomName)
        assertEquals("Owner", invite.invitedByName)

        val catalog = parseJson("""{"roomId":"r1","users":[{"id":"u1","displayName":"Owner","email":"o@example.com","role":"owner","hosts":[{"id":"h1","name":"Mac","online":true,"consented":false,"ownerId":"u1","agents":[{"id":"dsh","name":"DSH","kind":"acp","models":["deepseek-v4.1-flash"],"defaultModel":"deepseek-v4.1-flash","canExecute":true}]}]}]}""")!!.decode<RoomTeamCatalog>()
        assertFalse(catalog.users[0].hosts[0].consented)
        assertTrue(catalog.users[0].hosts[0].agents[0].canExecute)

        val kb = parseJson("""{"id":"kb-1","path":"knowledge/spec.md","filename":"spec.md","updatedAt":1234,"source":"alice","title":"Spec","preview":"Summary","bytes":42}""")!!.decode<RoomKnowledgeEntry>()
        assertEquals("Spec", kb.title)
        assertEquals(42L, kb.bytes)

        val doc = parseJson("""{"filename":"spec.md","path":"knowledge/spec.md","source":"alice","updatedAt":1234,"content":"# Spec","bytes":6,"title":"Spec"}""")!!.decode<RoomKnowledgeDocument>()
        assertEquals("# Spec", doc.content)

        val msg = parseJson("""{"id":"m1","authorId":"u1","authorName":"Alice","kind":"user","text":"Hi","createdAt":1000}""")!!.decode<RoomMessage>()
        assertEquals("Hi", msg.text)

        val ev = parseJson("""{"ts":1000,"type":"task.created","agent":"Alice","taskId":"rtask-000001"}""")!!.decode<RoomEvent>()
        assertEquals("task.created", ev.type)
    }
}
