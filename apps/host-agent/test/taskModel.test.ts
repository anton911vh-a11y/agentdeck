import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AcpManager } from "../src/acpManager.ts";
import { applyModelArg } from "../src/execAgent.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("injects model flags safely for exec harnesses without duplicating existing flags", () => {
  expect(applyModelArg("codex", ["exec", "--json", "{prompt}"], "gpt-6.2-sol"))
    .toEqual(["exec", "-m", "gpt-6.2-sol", "--json", "{prompt}"]);
  expect(applyModelArg("claude", ["-p", "{prompt}"], "claude-sonnet-4.6"))
    .toEqual(["--model", "claude-sonnet-4.6", "-p", "{prompt}"]);
  expect(applyModelArg("gemini", ["-p", "{prompt}"], "gemini-2.5-pro"))
    .toEqual(["-m", "gemini-2.5-pro", "-p", "{prompt}"]);
  expect(applyModelArg("zcode", ["/app/zcode.cjs", "--prompt", "{prompt}"], "GLM-5.4"))
    .toEqual(["/app/zcode.cjs", "--model", "GLM-5.4", "--prompt", "{prompt}"]);
  expect(applyModelArg("codex", ["exec", "-m", "existing", "{prompt}"], "other"))
    .toEqual(["exec", "-m", "existing", "{prompt}"]);
  expect(applyModelArg("claude", ["-p", "{prompt}"], "bad;rm -rf /"))
    .toEqual(["-p", "{prompt}"]);
});

it("runs room tasks through AcpManager for ACP harnesses and streams output chunks", async () => {
  const home = await mkdtemp(join(tmpdir(), "agentdeck-acp-task-"));
  tempDirs.push(home);
  const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const manager = new AcpManager(home, [home], () => {}, undefined, options => ({
    receive: async () => {},
    attach: async () => {},
    detach: () => {},
    start: async () => ({ initialize: { protocolVersion: 1 } }),
    stop: async () => {},
    listSessions: async () => ({ sessions: [] }),
    transcript: async () => ({ entries: [], nextSeq: 0 }),
    resumeSession: async () => ({}),
    loadSession: async () => ({ result: {}, updates: [] }),
    isSessionActive: () => true,
    request: async (method, params) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === "session/new") return { sessionId: "s-room-1" };
      if (method === "session/prompt") {
        options.onUpdate?.("s-room-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Привет от ACP" },
        } as never);
        return { stopReason: "end_turn" };
      }
      return {};
    },
  }));

  const agent = {
    info: {
      id: "dsh",
      name: "DeepSeek Harness",
      kind: "acp" as const,
      status: "stopped" as const,
      builtin: true,
      capabilities: { acp: true, webUi: false, chat: true },
    },
    command: "dsh",
    args: [],
    enabled: true,
  };

  const { taskId } = await manager.runTask(agent, "Ответь коротко", home, "deepseek-v4-pro", (topic, payload) => {
    events.push({ topic, payload: payload as Record<string, unknown> });
  });
  await vi.waitFor(() => expect(events.some(ev => ev.topic === "task.status" && ev.payload.status === "done")).toBe(true));
  expect(calls.some(call => call.method === "session/set_config_option" && call.params.value === "deepseek-v4-pro")).toBe(true);
  const out = events.find(ev => ev.topic === "task.output");
  expect(Buffer.from(String(out?.payload.data ?? ""), "base64").toString("utf8")).toBe("Привет от ACP");
  expect(events.some(ev => ev.topic === "task.status" && ev.payload.taskId === taskId && ev.payload.status === "done")).toBe(true);
});
