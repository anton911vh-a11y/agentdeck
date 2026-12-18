import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
const permissions = new Map();
const calls = [];
const replies = [];
const clientReplies = new Map();
const clientRequests = [];
let nextClientRequest = 0;
let initializeCount = 0;
let nextPermission = 0;
let output = Promise.resolve();

if (process.argv.includes("--ignore-term")) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
}

function send(...messages) {
  output = output.then(async () => {
    const bytes = Buffer.from(messages.map((message) => JSON.stringify({ jsonrpc: "2.0", ...message })).join("\r\n") + "\r\n");
    const unicode = bytes.indexOf(Buffer.from("👋"));
    if (unicode >= 0) {
      process.stdout.write("fixture startup chatter\r\n");
      process.stdout.write(bytes.subarray(0, unicode + 1));
      await setImmediate();
      process.stdout.write(bytes.subarray(unicode + 1));
    } else {
      process.stdout.write(bytes);
    }
  });
}

function update(sessionId, fields) {
  return { method: "session/update", params: { sessionId, update: fields } };
}

for await (const line of lines) {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  if (method) calls.push(request);
  if (method === undefined && typeof id === "string" && clientReplies.has(id)) {
    clientReplies.get(id)(request);
    clientReplies.delete(id);
    continue;
  }
  switch (method) {
    case undefined: {
      replies.push(request);
      const prompt = permissions.get(id);
      if (prompt) {
        permissions.delete(id);
        send({ id: prompt.id, result: { stopReason: "end_turn", permission: request.result ?? request.error } });
      }
      break;
    }
    case "initialize":
      if (process.argv.includes("--slow-init")) await new Promise((resolve) => setTimeout(resolve, 120));
      initializeCount += 1;
      send({ id, result: { protocolVersion: 1, agentInfo: { name: "fixture", version: "1" } } });
      break;
    case "session/new":
    case "session/resume": {
      const sessionId = params.sessionId ?? `session-${sessions.size + 1}`;
      sessions.set(sessionId, { sessionId, cwd: params.cwd, title: "Fixture session" });
      send({ id, result: { sessionId } });
      break;
    }
    case "session/list":
      if (process.argv.includes("--no-list")) send({ id, error: { code: -32601, message: "Unsupported" } });
      else send({ id, result: { sessions: [...sessions.values()].filter((session) => !params.cwd || session.cwd === params.cwd) } });
      break;
    case "session/load": {
      const { sessionId, cwd } = params;
      sessions.set(sessionId, { sessionId, cwd });
      send(
        update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Old question" } }),
        { id, result: { configOptions: [{ id: "model" }] } },
      );
      setTimeout(() => send(
        update("other-session", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Unrelated live" } }),
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Old answer" } }),
      ), 50);
      setTimeout(() => send(
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " continued" } }),
      ), 375);
      break;
    }
    case "session/prompt": {
      const { sessionId, prompt } = params;
      const text = prompt[0].text;
      if (text.startsWith("perm:")) {
        const permissionId = ++nextPermission;
        permissions.set(permissionId, request);
        send({
          id: permissionId, method: "session/request_permission",
          params: {
            sessionId, toolCall: { toolCallId: "tool-1", title: text },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
      } else {
        send(
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello 👋" } }),
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
          { id, result: { stopReason: "end_turn" } },
        );
      }
      break;
    }
    case "session/cancel":
      send(update(params.sessionId, { sessionUpdate: "fixture_cancelled" }));
      break;
    case "session/set_config_option":
      send({ id, result: { configOptions: [{ id: params.configId, currentValue: params.value }] } });
      break;
    case "session/close":
      sessions.delete(params.sessionId);
      if (process.env.ACP_CLOSE_FILE) appendFileSync(process.env.ACP_CLOSE_FILE, params.sessionId + "\n");
      send({ id, result: {} });
      break;
    case "fixture/inspect":
      send({ id, result: { initializeCount, pid: process.pid, cwd: process.cwd(), env: process.env.ACP_FIXTURE, calls, replies } });
      break;
    case "fixture/crash":
      if (process.argv.includes("--allow-crash")) process.exit(23);
      break;
    case "fixture/hang":
      break;
    case "fixture/echo":
      setTimeout(() => send({ id, result: { id, params, extra: request.extra } }), params?.delay ?? 0);
      break;
    case "fixture/clientTerminal": {
      const ask = (method, params) => new Promise((resolve) => {
        const requestId = "client-" + (++nextClientRequest);
        clientReplies.set(requestId, resolve);
        send({ id: requestId, method, params });
      });
      void (async () => {
        const created = await ask("terminal/create", { sessionId: params.sessionId, command: process.execPath, args: ["-e", params.script], cwd: params.cwd, env: params.env });
        clientRequests.push({ method: "terminal/create", response: created });
        if (created.error) { send({ id, result: { created } }); return; }
        const terminalId = created.result.terminalId;
        if (params.kill) {
          const killed = await ask("terminal/kill", { sessionId: params.sessionId, terminalId });
          clientRequests.push({ method: "terminal/kill", response: killed });
          send({ id, result: { created, killed } });
          return;
        }
        const exited = await ask("terminal/wait_for_exit", { sessionId: params.sessionId, terminalId });
        clientRequests.push({ method: "terminal/wait_for_exit", response: exited });
        const output = await ask("terminal/output", { sessionId: params.sessionId, terminalId });
        clientRequests.push({ method: "terminal/output", response: output });
        const released = await ask("terminal/release", { sessionId: params.sessionId, terminalId });
        clientRequests.push({ method: "terminal/release", response: released });
        send({ id, result: { created, exited, output, released } });
      })();
      break;
    }
    case "fixture/clientRequests":
      send({ id, result: { clientRequests, capabilities: calls.find((call) => call.method === "initialize")?.params?.clientCapabilities } });
      break;
    case "fixture/unsupportedClient":
      send({ id: "agent-request", method: "fs/read_text_file", params: { path: "example" } });
      send({ id, result: null });
      break;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "Unknown method", data: { method } } });
  }
}
await output;
if (process.stdout.writableNeedDrain) await once(process.stdout, "drain");
