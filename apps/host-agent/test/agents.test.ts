import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpChannel, HubOptions } from "@agentdeck/acp-bridge";
import type { TunnelFrame } from "@agentdeck/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AcpManager, type HubFactory } from "../src/acpManager.ts";
import type { Agent } from "../src/agentRegistry.ts";
import { DshWebSupervisor } from "../src/dshAgent.ts";
import { ExecManager } from "../src/execAgent.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agentdeck-agents-")); });
afterEach(() => { rmSync(home, { force: true, recursive: true }); });

function agent(args: string[], kind: "acp" | "exec" = "exec"): Agent {
  return {
    command: process.execPath, args, enabled: true,
    info: {
      id: "sample", name: "Sample", kind, status: "stopped", builtin: false,
      capabilities: { acp: kind === "acp", webUi: false },
    },
  };
}

it("starts DSH on port 0, parses a split stdout line and reuses the process", async () => {
  const script = join(home, "dsh");
  const argsFile = join(home, "args.json");
  writeFileSync(script, `#!${process.execPath}
require("node:fs").writeFileSync(process.env.TEST_ARGS, JSON.stringify(process.argv.slice(2)));
console.log("notice");
process.stdout.write("dsh web: ht");
setTimeout(() => console.log("tp://127.0.0.1:49123/?token=test"), 15);
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const supervisor = new DshWebSupervisor();
  const route = { publicUrl: "https://relay.example", relayHost: "relay.example", uiMountBase: "/ui/h1/" };
  try {
    const bootstrap = await supervisor.bootstrap(script, route, { TEST_ARGS: argsFile });
    expect(bootstrap).toEqual({ tokenUrl: "http://127.0.0.1:49123/?token=test", port: 49123, publicPath: "/ui/h1/" });
    expect(await supervisor.bootstrap(script, route, { TEST_ARGS: argsFile })).toBe(bootstrap);
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
      "--profile", "web", "--no-open", "--port", "0", "--public-url", "https://relay.example/ui/h1/",
      "--trusted-host", "relay.example",
    ]);
  } finally {
    await supervisor.stop();
  }
});

it("streams exec arguments literally and stdin, persists history, cancels and times out", async () => {
  const emit = vi.fn();
  const exec = new ExecManager("h_test", home, [home], emit, vi.fn(), vi.fn(), 500);
  const stdout = (id: string, stream: string) => Buffer.concat(emit.mock.calls
    .filter(([topic, payload]) => topic === "task.output" && payload.taskId === id && payload.stream === stream)
    .map(([, payload]) => Buffer.from(payload.data, "base64"))).toString();
  const status = (taskId: string, value: string) => emit.mock.calls.some(([topic, payload]) =>
    topic === "task.status" && payload.taskId === taskId && payload.status === value);
  try {
    const literal = 'my $& $(echo literal) "text"';
    const substitution = await exec.create(agent(["-e", "process.stdout.write(process.argv[1]); process.stderr.write('err')",
      "before:{prompt}:after"]), literal, home);
    await vi.waitFor(() => expect(status(substitution.taskId, "done")).toBe(true));
    expect(stdout(substitution.taskId, "stdout")).toBe(`before:${literal}:after`);
    expect(stdout(substitution.taskId, "stderr")).toBe("err");
    const stdin = await exec.create(agent(["-e", "process.stdin.pipe(process.stdout)"]), literal, home);
    await vi.waitFor(() => expect(status(stdin.taskId, "done")).toBe(true));
    expect(stdout(stdin.taskId, "stdout")).toBe(literal);
    const long = agent(["-e", "setInterval(() => {}, 1000)"]);
    const cancelled = await exec.create(long, "cancel", home);
    expect(await exec.cancel(cancelled.taskId)).toEqual({ ok: true });
    expect(status(cancelled.taskId, "cancelled")).toBe(true);
    const timedOut = await exec.create(long, "timeout", home);
    await vi.waitFor(() => expect(status(timedOut.taskId, "error")).toBe(true), { timeout: 2_000 });
    expect(JSON.parse(readFileSync(join(home, "tasks.json"), "utf8")).map((task: { status: string }) => task.status))
      .toEqual(["done", "done", "cancelled", "error"]);
  } finally {
    await exec.stopAgent();
  }
});

it("attaches ACP channels lazily, orders readiness before frames, and keeps the hub on disconnect", async () => {
  let options!: HubOptions;
  const channels = new Map<string, AcpChannel>();
  const frames: TunnelFrame[] = [];
  const status = vi.fn();
  const receive = vi.fn();
  const stop = vi.fn(async () => {});
  const factory = vi.fn<HubFactory>(input => {
    options = input;
    return {
      async attach(channel) {
        channels.set(channel.id, channel);
        options.onState?.("ready");
        channel.json("buffered");
      },
      detach(id) { channels.get(id)?.closed(); channels.delete(id); },
      receive, stop,
      request: vi.fn(), resumeSession: vi.fn(), loadSession: vi.fn(), isSessionActive: vi.fn(() => false),
      start: async () => ({ initialize: { protocolVersion: 1 } }),
      listSessions: async () => ({ sessions: [] }),
      transcript: async () => ({ entries: [], nextSeq: 0 }),
    };
  });
  const manager = new AcpManager(home, [home], status, undefined, factory);
  expect(factory).not.toHaveBeenCalled();
  const acp = agent([], "acp");
  await manager.open(acp, "a1", frame => frames.push(frame));
  expect(frames).toEqual([
    { type: "acp.ready", channelId: "a1" }, { type: "acp.frame", channelId: "a1", data: "buffered" },
  ]);
  expect(status).toHaveBeenCalledWith("sample", "running", undefined);
  expect(options.transcriptDir).toBe(join(home, "transcripts"));
  await expect(options.validateCwd?.(home)).resolves.toBeUndefined();
  await manager.receive("a1", "{}");
  expect(receive).toHaveBeenCalledWith("a1", "{}");
  manager.disconnect();
  expect(channels.size).toBe(0);
  expect(stop).not.toHaveBeenCalled();
  await manager.open(acp, "a2", frame => frames.push(frame));
  expect(factory).toHaveBeenCalledTimes(1);
  channels.get("a2")!.closed();
  expect(frames.at(-1)).toEqual({ type: "acp.close", channelId: "a2" });
  await manager.stop();
  expect(stop).toHaveBeenCalledTimes(1);
});

it("reports an attach failure even when the hub calls closed on its pending channel", async () => {
  const manager = new AcpManager(home, [home], vi.fn(), undefined, () => ({
    async attach(channel) { channel.closed(); throw new Error("initialize failed"); },
    detach() {}, async receive() {},
    request: vi.fn(), resumeSession: vi.fn(), loadSession: vi.fn(), isSessionActive: vi.fn(() => false),
    async stop() {}, async start() { return { initialize: { protocolVersion: 1 } }; },
    async listSessions() { return { sessions: [] }; },
    async transcript() { return { entries: [], nextSeq: 0 }; },
  }));
  await expect(manager.open(agent([], "acp"), "broken", vi.fn())).rejects.toThrow("initialize failed");
  await manager.stop();
});

it("finds the actual DSH loopback port when stdout reports the public launch URL", async () => {
  const script = join(home, "dsh-public");
  writeFileSync(script, `#!${process.execPath}
const server = require("node:http").createServer((req, res) => res.end("DSH"));
server.listen(0, "127.0.0.1", () => {
  const url = new URL(process.argv[process.argv.indexOf("--public-url") + 1]);
  url.searchParams.set("token", "launch");
  console.log("dsh web: " + url);
});
`, { mode: 0o700 });
  const supervisor = new DshWebSupervisor();
  try {
    const bootstrap = await supervisor.bootstrap(script, {
      publicUrl: "https://relay.example", relayHost: "relay.example", uiMountBase: "/ui/h1/",
    });
    expect(bootstrap.tokenUrl).toBe("https://relay.example/ui/h1/?token=launch");
    const result = await fetch(`http://127.0.0.1:${bootstrap.port}/`, { signal: AbortSignal.timeout(2_000) });
    expect(await result.text()).toBe("DSH");
  } finally {
    await supervisor.stop();
  }
});