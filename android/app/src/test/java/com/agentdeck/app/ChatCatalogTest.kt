package com.agentdeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatCatalogTest {
    @Test fun harnessDirectoryIncludesChatAndTerminalOnlyAgents() {
        val host = Host(
            id = "h1", name = "Mac", agents = listOf(
                Agent("dsh", "DeepSeek Harness", "acp", capabilities = Capabilities(chat = true)),
                Agent("zcode", "ZCode", "exec", capabilities = Capabilities(exec = true)),
                Agent("silent", "Silent", "exec"),
                Agent("..", "Bad", "exec", capabilities = Capabilities(exec = true)),
            ),
        )
        assertEquals(listOf("dsh", "zcode"), listOf(host).allAgents().map { it.agent.id })
    }

    @Test fun keepsLegacyChatsAndExcludesExplicitlyHiddenSessions() {
        val records = parseJson("""
            {"chats":[
              {"id":"legacy","title":"Legacy","cwd":"/projects/demo"},
              {"id":"main","title":"Main","cwd":"/projects/demo","main":true},
              {"id":"hidden","title":"Hidden","cwd":"/projects/demo","main":false},
              {"id":"agent","title":"Agent","cwd":"/projects/demo","source":"subagent"},
              {"id":"test","title":"Test","cwd":"/projects/demo","source":"test"}
            ]}
        """.trimIndent())!!["chats"].decode<List<ChatSummary>>()

        assertEquals(listOf("legacy", "main"), visibleChats(records).map { it.id })
    }

    @Test fun groupsByWorkspaceIdentityAndOrdersFoldersByServerHint() {
        val records = listOf(
            ChatSummary("new", "New", "/nested", updatedAt = "2026-12-13T10:00:00Z",
                projectPath = "/team/demo/", project = "Команда", order = 2L),
            ChatSummary("early", "Early", "/other/demo", order = 1L),
            ChatSummary("old", "Old", "/team/demo", updatedAt = "2026-12-13T09:00:00Z"),
            ChatSummary("fallback", "Fallback", "C:\\work\\demo\\"),
        )
        val projects = visibleChats(records).chatProjects()
        assertEquals(listOf("demo", "Команда", "demo"), projects.map { it.name })
        assertEquals(listOf("new", "old"), projects[1].chats.map { it.id })
        assertEquals(listOf("/other/demo", "/team/demo", "C:/work/demo"), projects.map { it.id })
    }

    @Test fun mergesCaseInsensitiveWindowsProjects() {
        val records = listOf(
            ChatSummary("a", "First", "C:\\Work\\Demo\\"),
            ChatSummary("b", "Second", "c:\\work\\demo"),
        )
        val projects = visibleChats(records).chatProjects()
        assertEquals(1, projects.size)
        assertEquals(2, projects.single().chats.size)
        assertEquals("C:/Work/Demo", projects.single().id)
    }

    @Test fun parsesMarkdownBlocksAndBuildsMultimodalPromptBlocks() {
        val blocks = parseMarkdownBlocks("# Заголовок\n\n- Пункт\n> Цитата\n```kotlin\nval x = 1\n```\nТекст")
        assertEquals(5, blocks.size)
        assertTrue(blocks[0] is MdBlock.Heading)
        assertTrue(blocks[1] is MdBlock.Bullet)
        assertTrue(blocks[2] is MdBlock.Quote)
        assertEquals(MdBlock.Code("kotlin", "val x = 1"), blocks[3])
        assertEquals(MdBlock.Paragraph("Текст"), blocks[4])

        val payload = buildPromptBlocks(
            "Смотри скриншот",
            listOf(
                PendingAttachment("1", "shot.jpg", "image/jpeg", 4, true, base64Data = "AQI="),
                PendingAttachment("2", "log.txt", "text/plain", 5, false, textContent = "error"),
            ),
        )
        assertEquals(3, payload.size)
        assertEquals("text", payload[0].obj().str("type"))
        assertEquals("image", payload[1].obj().str("type"))
        assertEquals("resource", payload[2].obj().str("type"))
    }

    @Test fun decodesCanForkAndAutoApproveFromOpenSnapshot() {
        val snap = chatSnapshot(parseJson("""{"sessionId":"s1","cwd":"/work","messages":[],"readOnly":true,"canFork":true,"autoApprove":true,"permissionMode":"project"}""")!!)
        assertTrue(snap.readOnly)
        assertTrue(snap.canFork)
        assertTrue(snap.autoApprove)
        assertEquals("project", snap.permissionMode)
    }

    @Test fun detectsHostOsIconsAndVersionsWithoutConfusingDarwinWithWindows() {
        assertEquals(R.drawable.ic_apple, hostOsIcon("darwin-arm64"))
        assertEquals("macOS", hostOsLabel("darwin-arm64"))
        assertEquals(R.drawable.ic_apple, hostOsIcon("darwin-arm64 · macOS 15.4"))
        assertEquals("macOS 15.4", hostOsLabel("darwin-arm64 · macOS 15.4"))

        assertEquals(R.drawable.ic_windows, hostOsIcon("win32-x64"))
        assertEquals("Windows", hostOsLabel("win32-x64"))
        assertEquals(R.drawable.ic_windows, hostOsIcon("win32-x64 · Windows 11"))
        assertEquals("Windows 11", hostOsLabel("win32-x64 · Windows 11"))

        assertEquals(R.drawable.ic_computer, hostOsIcon("linux-x64 · Ubuntu 24.04 LTS"))
        assertEquals("Ubuntu 24.04 LTS", hostOsLabel("linux-x64 · Ubuntu 24.04 LTS"))
    }

    @Test fun groupsConsecutiveActivityStepsAndMergesProviderModels() {
        val items = listOf(
            ChatItem.Text("Проверь", "user"),
            ChatItem.Text("Думаю над кодом", "thinking"),
            ChatItem.Tool("t1", "id -u", "completed", "501", "execute"),
            ChatItem.Tool("t2", "ls", "in_progress", "", "execute"),
            ChatItem.Plan(listOf("Шаг 1")),
            ChatItem.Text("Готово!", "assistant"),
        )
        val rows = groupChatItems(items, prompting = true)
        assertEquals(3, rows.size)
        assertTrue(rows[0] is ChatDisplayRow.Message)
        val group = rows[1] as ChatDisplayRow.ActivityGroup
        assertEquals(4, group.steps.size)
        assertTrue(group.inProgress)
        assertTrue(rows[2] is ChatDisplayRow.Message)
        assertEquals("1 рассуждение", pluralRu(1, "рассуждение", "рассуждения", "рассуждений"))
        assertEquals("2 команды", pluralRu(2, "команда", "команды", "команд"))
        assertEquals("5 команд", pluralRu(5, "команда", "команды", "команд"))

        val parsed = configOptions(parseJson("""{"configOptions":[{"id":"model","name":"Model","category":"model","options":[{"group":"sber","name":"Sber GigaChat","options":[{"value":"m1","name":"Model 1"}]}]}]}""")!!["configOptions"])
        assertEquals("Sber GigaChat", parsed.single().choices.single().group)

        val sessionOnlyPerm = listOf(ConfigOption("permission_mode", "Разрешения", "project", listOf(Choice("project", "В рамках проекта"))))
        val merged = mergeConfigOptions(sessionOnlyPerm, parsed)
        assertEquals(listOf("permission_mode", "model"), merged.map { it.id })
        assertFalse(merged[1].choices.isEmpty())
    }

    @Test fun parsesUpdaterVersionsAndVpsDeploymentTemplates() {
        assertTrue(compareSemver("0.0.7", "0.0.6") > 0)
        assertTrue(compareSemver("0.0.6", "0.0.6") == 0)
        assertTrue(compareSemver("0.1.0", "0.0.9") > 0)

        val gh = parseGitHubRelease(parseJson("""
            {
              "tag_name": "v0.0.7",
              "body": "Bug fixes",
              "assets": [
                {"name": "agentdeck-debug.apk", "browser_download_url": "https://example.com/app.apk", "size": 12345, "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
              ]
            }
        """.trimIndent())!!)!!
        assertEquals("0.0.7", gh.version)
        assertEquals("GitHub", gh.source)
        assertEquals("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", gh.sha256)

        val preJson = parseJson("""
            {"tag_name":"v0.0.30","prerelease":true,"assets":[{"name":"agentdeck.apk","browser_download_url":"https://example.com/app.apk","size":10,"digest":"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]}
        """.trimIndent())!!
        assertNull("prerelease is hidden for stable channel", parseGitHubRelease(preJson))
        assertEquals("0.0.30", parseGitHubRelease(preJson, allowPrerelease = true)?.version)
        val list = parseGitHubReleases("""
            [
              {"tag_name":"v0.0.30","prerelease":true,"assets":[{"name":"agentdeck.apk","browser_download_url":"https://example.com/a.apk","size":10,"digest":"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]},
              {"tag_name":"v0.0.24","prerelease":false,"assets":[{"name":"agentdeck.apk","browser_download_url":"https://example.com/b.apk","size":10,"digest":"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]}
            ]
        """.trimIndent(), allowPrerelease = true)
        assertEquals(listOf("0.0.30", "0.0.24"), list.map { it.version })
        assertTrue("prerelease skipped for stable channel", parseGitHubReleases("[{\"tag_name\":\"v0.0.30\",\"prerelease\":true,\"assets\":[]}]", allowPrerelease = false).isEmpty())

        assertTrue(needsUnknownSourcesPermission(26, false))
        assertFalse(needsUnknownSourcesPermission(25, false))
        assertFalse(needsUnknownSourcesPermission(33, true))

        val srv = parseServerVersion(parseJson("""{"appVersion":"0.0.7","apkUrl":"/download/agentdeck.apk","apkSize":999}""")!!, "https://relay.example.com:8444")!!
        assertEquals("0.0.7", srv.version)
        assertEquals("https://relay.example.com:8444/download/agentdeck.apk", srv.downloadUrl)

        val busy = parseListeningPorts("0.0.0.0:443\n127.0.0.1:8787\n[::]:80")
        assertEquals(setOf(443, 8787, 80), busy)
        assertEquals(8788, pickFreeLoopbackPort(busy))

        assertNotNull(parseSha256Fingerprint("SHA256 Fingerprint=AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"))
        assertNull(parseSha256Fingerprint("bad"))

        val nginx = buildNginxProxyConfig(8445, 8788, "1.2.3.4", "/etc/agentdeck/tls/cert.pem", "/etc/agentdeck/tls/key.pem")
        assertTrue(nginx.contains("listen 8445 ssl;"))
        assertTrue(nginx.contains("proxy_pass http://127.0.0.1:8788;"))
        assertTrue(buildSystemdUnit("/opt/agentdeck/node/bin/node", 8788).contains("PORT=8788"))
    }
    @Test fun findsExecOnlyHarnessByIdForDirectTaskNavigation() {
        val agents = listOf(
            Agent("zcode", "ZCode", "exec", capabilities = Capabilities(exec = true)),
            Agent("codex", "Codex", "exec", capabilities = Capabilities(exec = true)),
        )
        assertEquals("zcode", agents.agentOrNull("zcode")?.id)
        assertEquals("codex", agents.agentOrNull("codex")?.id)
        assertNull(agents.agentOrNull("missing"))
    }

}
