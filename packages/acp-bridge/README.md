# ACP bridge

`@agentdeck/acp-bridge` runs one ACP v1 subprocess per hub and shares it across remote clients. It uses newline-delimited UTF-8 JSON-RPC over the subprocess's stdin and stdout.

```ts
import { AcpHub } from "@agentdeck/acp-bridge";

const hub = new AcpHub({
  spec: { id: "agent", name: "My agent", command: "/path/to/agent", args: ["acp"] },
  transcriptDir: "/path/to/transcripts",
  validateCwd: async (cwd) => {
    if (cwd !== "/path/to/workspace") throw new Error("Workspace is outside the configured allowlist");
  },
});

await hub.attach({ id: "mobile", json: sendFrame, closed: onClosed });
await hub.receive("mobile", incomingJsonLine);
hub.detach("mobile");
await hub.stop();
```

- `start()` returns `{ initialize }` with the agent's capabilities. Concurrent starts and attachments share one initialization. The hub negotiates ACP v1 with empty client capabilities and defaults to client identity `AgentDeck` version `1.0.0`. Set `clientInfo` to override that identity. `spec.env` overlays the inherited environment and `spec.cwd` sets the subprocess working directory.
- `attach(channel)`, `detach(id)`, and `channelIds()` manage clients. Deliver each inbound frame through `receive(id, line)`. The hub remaps request IDs, returns each response to the originating attachment, and broadcasts agent notifications. Client `initialize` requests receive the cached initialization result. Detaching a client calls its `closed()` callback and leaves the agent running.
- `request(method, params?, timeoutMs?)` issues a host-side JSON-RPC request and returns its result. The request timeout defaults to 120 seconds. Upstream RPC errors retain their code, message, and data. `listSessions(cwd?)` wraps `session/list` and returns `{ sessions: [] }` if listing is unavailable. `closeSession(sessionId)` sends `session/close`.
- `validateCwd`, when configured, runs for `session/new` and `session/resume` from either a channel or the host API. Throw an error with a message suitable for the remote client.
- Permission requests use hub-generated IDs and reach every attached client. The first reply from a client that received the request wins. Pending requests also go to clients that attach before expiry. The timeout defaults to 120 seconds and sends `{ outcome: { outcome: "cancelled" } }`. Agent-initiated methods outside permission requests receive JSON-RPC method-not-found errors.
- `transcript(sessionId, afterSeq = 0)` returns entries with `seq > afterSeq` and a `nextSeq` cursor equal to the last returned sequence or the supplied cursor for an empty page. Set `transcriptDir` to persist original prompt, update, and permission frames in `<transcriptDir>/<agentId>/<sessionId>.jsonl`. Sequence numbers start at 1 per session and continue across process restarts. IDs containing path separators are encoded on disk. Omit the directory or pass `null` to disable persistence. `onUpdate(sessionId, update)` runs after the update has been recorded when persistence is enabled.
- `state` exposes the lifecycle state and `onState` reports transitions and protocol errors. A process failure rejects pending requests with `AcpProcessError` and moves the hub to `error`. The next attach or explicit `start()` launches a fresh process. The host can resume an agent session using the agent's ACP methods.
- `stop()` detaches channels, cancels outstanding permissions, and gives tracked sessions a brief opportunity to close. It ends stdin, sends SIGTERM, and escalates to SIGKILL after two seconds if needed. Stop is idempotent. Explicitly call `start()` to reopen a stopped hub.
- `parseLine(line)` returns a supported JSON-RPC message or `undefined` for malformed input. `AcpProcessError` carries a machine-readable `code` and an optional `cause`. Library diagnostics go through the optional logger.

## Local JSON-RPC extensions

| Method | Params | Result |
| --- | --- | --- |
| `x/ping` | None | `{ pong: true, now }` with an ISO UTC timestamp |
| `x/sessions` | Optional `{ cwd }` | `{ sessions }` from `listSessions` |
| `x/transcript` | `{ sessionId, afterSeq? }` | `{ entries, nextSeq }` |

Run `npx vitest run` and `npx tsc -p tsconfig.json` from this package. From the repository root, run `npx tsx scripts/probe-acp.ts` to probe both installed agents or append `dsh` or `agy` to select one. Set `AGENTDECK_REAL_PROMPT=1` to include a real model prompt and stream its updates.
