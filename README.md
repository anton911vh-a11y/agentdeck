# AgentDeck

**Self-hosted remote control and workspace for AI coding agents.**  
Start a coding session on your computer, then monitor progress, steer agents, review diffs, approve permissions, or collaborate in shared rooms from your phone, browser, or another desktop — even when your machines sit behind NAT.

[Downloads](https://github.com/anton911vh-a11y/agentdeck/releases) · [Quick Start](#try-it-locally) · [Self-hosting](#self-hosting) · [Architecture](#architecture) · [Contributing](#contributing) · [Announcement](https://github.com/anton911vh-a11y/agentdeck/discussions/4) · [Русский](README.ru.md)

---

## Demo

[![Codex responds to a question in the AgentDeck web chat](docs/media/agentdeck-codex-web-demo.gif)](docs/media/agentdeck-codex-web-demo.mp4)

A real **Codex** session running on a paired Host machine, streaming live replies through a self-hosted Relay into the AgentDeck web client. Click the preview to open the full video.

### Local host pairing

![Local AgentDeck demo showing a healthy Relay, successful pairing, and the host coming online](docs/media/agentdeck-local-demo.gif)

Verified local run showing a healthy Relay, one-time pairing code claim, and the Host coming online. Follow [Try it locally](#try-it-locally) to reproduce it in two minutes.

---

## Why AgentDeck?

Most AI coding tools tie you to one terminal on one desk. AgentDeck connects all of your computers and coding agents to your own Relay server so you can:

- **Control multiple agents from one place:** Works with **Codex**, **Claude Code**, **OpenCode**, **Antigravity**, **DeepSeek Harness (DSH)**, **MultiTool**, and custom CLI/ACP agents.
- **Stay behind NAT safely:** Your Host opens an outbound WSS tunnel to your Relay — no inbound port forwarding, VPN hacks, or exposing your dev machine to the internet.
- **Keep full ownership of your data:** Run the Relay on your own VPS or home server with strict workspace allowlists, `scrypt` password hashing, OS-keyring session storage, and per-user host isolation.

---

## Key Features

### Unified Agent Chat & Desktop Workspace
- **Cross-agent chat UI** with full conversation history, clean streaming Markdown, collapsible agent activity steps (*thinking + tool calls*), model picker, file/screenshot attachments, message quoting, and conversation branching/forking.
- **Modern Desktop client** ([Electron](apps/client-desktop) and lightweight native [Rust/Tauri](rust/agentdeck-client-tauri) shell) featuring a streamlined project/thread sidebar, slim breadcrumb header, centered hero empty state, and a floating pill composer with live token estimates.
- **Remote permission approvals** with 5 policy modes (*Plan*, *Always ask*, *Basic*, *Project-scoped*, *Allow all*), up to 24-hour wait times, and instant sync across devices.
- **Quota awareness & auto-continue:** Tracks usage windows, warns before hitting limits, and supports scheduling automatic continuation after reset.

### Developer Workflow Tools (Host + Desktop)
- **Local dev-port preview:** Auto-discovers listening dev servers (`localhost:3000`, `:5173`, etc. on ports `>= 1024`) and manages an allowlisted loopback proxy so you can preview running apps securely.
- **Isolated Git Worktrees & Hidden Checkpoints:** Create parallel `git worktree` branches without disturbing your main checkout, capture hidden working-tree snapshots (`refs/agentdeck/checkpoints/*` via a temporary `GIT_INDEX_FILE` — your `git status` and index stay untouched), inspect **Turn Diff**, and **Rollback** safely with automatic `pre-rollback` backups.
- **Portable Cross-Harness Handoffs:** Compress a conversation into a token-budgeted handoff packet (stripping heavy reasoning traces and image blobs) to seamlessly continue work from one agent to another (e.g., Claude Code ⇄ Codex ⇄ DeepSeek Harness).
- **1-Click Git, Pull Requests & PR Watch:** Commit, push, create GitHub PRs, inspect CI/review status, and enable background **Babysit PR** watching that wakes an agent automatically on CI failures, merge conflicts, or requested changes.

### Collaborative Rooms & Guest Links
- **Shared Rooms:** Bring multiple people, computers, and agents together on a single project. Use `@leader` or `@<agentId>` mentions directly in room chat to dispatch work without manually juggling task boards. Server admins can invite registered users from a built-in directory picker.
- **24-hour Moderated Guest Links:** Share a read-only link (`/guest/<token>`) to a room or thread with no terminal or filesystem access. Guest messages arrive in an owner pre-moderation queue (`202 Accepted`) before ever reaching the agent or chat, and links can be revoked instantly.

### Multi-Host, Mobile & Self-Hosting
- **Multi-host & multi-server:** Pair any number of macOS, Windows, and Linux machines, browse allowed workspaces, inspect redacted logs, and switch between multiple Relay profiles.
- **Android & Web/PWA clients:** Native Kotlin + Jetpack Compose Android app plus a responsive browser/PWA UI served directly by the Relay.
- **One-server admin model:** The first registered account becomes the Relay administrator and can manage users even when public registration is disabled.
- **Full native Rust stack:** Alongside the Node.js/TypeScript implementation, AgentDeck includes compact native Rust crates for the Relay, Host daemon, Host Tauri app, and Client Tauri app.

---

## Architecture

```text
Android / Web / Desktop Clients  ⇄  Relay Server (TLS, self-hosted)  ⇄  Host Agent (macOS / Windows / Linux)  ⇄  Coding Agents (Codex, Claude, DSH, OpenCode, Antigravity, …)
```

| Component | Path | Description |
| --- | --- | --- |
| **Relay (Node.js)** | [`packages/relay`](packages/relay) | Auth & admin user directory, pairing, WSS tunnel, Web UI reverse proxy, Rooms, and Web/PWA |
| **Relay (Rust)** | [`rust/agentdeck-relay`](rust/agentdeck-relay) | Compact `axum` + `tokio` Relay with guest links, moderation, and Git/port command forwarding |
| **Host Agent (Node.js)** | [`apps/host-agent`](apps/host-agent) | Background daemon discovering agents, running ACP/CLI sessions, and tunneling over WSS |
| **Host Agent (Rust)** | [`rust/agentdeck-host`](rust/agentdeck-host) | Native host daemon with port discovery, git worktrees, hidden checkpoints, handoffs, and PR watcher |
| **Desktop Client** | [`apps/client-desktop`](apps/client-desktop) · [`rust/agentdeck-client-tauri`](rust/agentdeck-client-tauri) | Shared desktop UI powered by Electron or Tauri v2 (`DesktopBridge` IPC) |
| **Host Desktop** | [`apps/host-desktop`](apps/host-desktop) · [`rust/agentdeck-host-tauri`](rust/agentdeck-host-tauri) | Tray app and GUI for pairing, daemon supervision, workspaces, and logs |
| **ACP Bridge** | [`packages/acp-bridge`](packages/acp-bridge) | Multi-client JSON-RPC 2.0 ACP hub and permission policy engine |
| **Android Client** | [`android/`](android) | Native Kotlin + Jetpack Compose mobile client |

---

## Downloads

Download the latest build for your device from [Releases](https://github.com/anton911vh-a11y/agentdeck/releases) — asset names below use `<version>` for the release version.

| You want to… | Download from Releases | Platforms | Guide |
| --- | --- | --- | --- |
| Control agents from your phone | `agentdeck.apk` | Android 8.0+ | [Android guide](docs/ANDROID_BUILD.md) |
| Control agents from another computer (client only, runs no agents) | `AgentDeck-Desktop-<version>-mac-arm64.dmg` / `AgentDeck-Desktop-<version>-mac-x64.dmg`, `AgentDeck-Desktop-Setup-<version>-x64.exe`, `AgentDeck-Desktop-<version>-x86_64.AppImage` / `AgentDeck-Desktop-<version>-amd64.deb` | macOS (Apple Silicon/Intel), Windows x64, Linux x86_64 | [Desktop client guide](docs/CLIENT_DESKTOP.md) |
| Run coding agents on this computer (host, pairs with your Relay) | `AgentDeck-Host-<version>-mac-arm64.dmg` / `AgentDeck-Host-<version>-mac-x64.dmg`, `AgentDeck-Host-Setup-<version>-x64.exe`, `AgentDeck-Host-<version>-x86_64.AppImage` / `AgentDeck-Host-<version>-amd64.deb` | macOS (Apple Silicon/Intel), Windows x64, Linux x86_64 | [Host setup guide](docs/HOST_DESKTOP.md) |

Install **AgentDeck Desktop** on the computer you control from, and **AgentDeck Host** on each computer that runs coding agents; a machine can have both.

## Try it locally

Install **Node.js 22+**, then run from the repository root:

```bash
npm ci
npm run dev:relay
```

1. Open [http://127.0.0.1:8787/](http://127.0.0.1:8787/) in your browser and register the first account (it becomes the Relay administrator).
2. Click **Add computer** to generate a one-time pairing code.
3. Open a second terminal in the repository root and pair your host (replace `YOUR_PAIRING_CODE`):

```bash
npm exec agentdeck-host -- pair YOUR_PAIRING_CODE --relay http://127.0.0.1:8787
npm exec agentdeck-host -- run
```

4. Return to the web client and select your paired computer. Make sure at least one supported coding agent is installed and signed in on the host.

> To build or run the native Rust/Tauri components, see [`rust/`](rust) and install a stable Rust toolchain (`rustc` / `cargo`).

---

## Self-hosting

1. Deploy your Relay with TLS using [Docker Compose + Caddy](deploy/README.md) or [nginx + systemd](deploy/README-single-server.md).
2. Install **AgentDeck Host** on each computer that runs coding agents and pair it with your Relay (see the [Host setup guide](docs/HOST_DESKTOP.md)).
3. Connect from a browser, **AgentDeck Desktop** ([Desktop guide](docs/CLIENT_DESKTOP.md)), or **Android** ([Android build guide](docs/ANDROID_BUILD.md)). Prebuilt installers and APKs are published on [GitHub Releases](https://github.com/anton911vh-a11y/agentdeck/releases).

---

## Security Model

- Outbound-only WSS tunnel from Host to Relay (no open inbound ports required on dev machines).
- One-time pairing codes and per-host cryptographic tokens.
- Strict workspace directory allowlists and secret redaction in host logs.
- `scrypt` password hashing, refresh-token rotation, and OS keyring storage in the Tauri desktop client.
- 24-hour capability-gated guest links with owner pre-moderation and instant revocation.

---

## Documentation

- [System Specification](docs/SPEC.md)
- [Protocol Reference](docs/PROTOCOL.md)
- [Chat Architecture](docs/CHATS.md)
- [Desktop Client Guide](docs/CLIENT_DESKTOP.md)
- [Host Desktop Guide](docs/HOST_DESKTOP.md)
- [Android Build Guide](docs/ANDROID_BUILD.md)

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) to set up a local checkout, run checks, and open your first pull request. Browse [good first issues](https://github.com/anton911vh-a11y/agentdeck/labels/good%20first%20issue) for a place to start.

## License

AgentDeck is released under the [MIT License](LICENSE).
