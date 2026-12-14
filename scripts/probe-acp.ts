import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AcpHub, type AcpAgentSpec } from "../packages/acp-bridge/src/index.js";

const cwd = "/tmp/agentdeck-e2e";
const specs: AcpAgentSpec[] = [
  {
    id: "dsh",
    name: "DeepSeek Harness",
    command: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    args: ["--profile", "acp"],
    env: {
      DSH_DESKTOP_NODE_EXECUTABLE: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      DSH_HOME: "/tmp/agentdeck-dsh-home",
    },
    cwd,
  },
  {
    id: "agy",
    name: "Antigravity",
    command: join(process.env.HOME ?? homedir(), ".gemini/bin/agy"),
    args: ["acp"],
    cwd,
  },
];

async function probe(spec: AcpAgentSpec): Promise<void> {
  const print = (step: string, value: unknown) => console.log(JSON.stringify({ agent: spec.id, step, value }));
  const hub = new AcpHub({
    spec,
    requestTimeoutMs: 20_000,
    onUpdate: (sessionId, update) => {
      if (process.env.AGENTDECK_REAL_PROMPT === "1") print("session/update", { sessionId, update });
    },
  });
  const interrupt = () => {
    process.exitCode = 130;
    void hub.stop().catch((error: unknown) => print("stop/error", String(error)));
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    print("initialize", (await hub.start()).initialize);
    const session = await hub.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    print("session/new", session);
    try {
      print("session/list", await hub.request("session/list", { cwd }));
    } catch (error) {
      print("session/list/error", describeError(error));
      print("x/sessions", await hub.listSessions(cwd));
    }
    if (process.env.AGENTDECK_REAL_PROMPT === "1") {
      print("session/prompt", await hub.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "Reply with exactly: OK" }],
      }, 120_000));
    }
  } catch (error) {
    print("error", describeError(error));
    process.exitCode ||= 1;
  } finally {
    await hub.stop();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) return String(error);
  return {
    name: error.name,
    message: error.message,
    ...("code" in error ? { code: error.code } : {}),
    ...("rpc" in error ? { rpc: error.rpc } : {}),
    ...(error.cause ? { cause: describeError(error.cause) } : {}),
  };
}

const requested = process.argv.slice(2);
if (requested.some((id) => !specs.some((spec) => spec.id === id))) {
  console.error("Usage: npx tsx scripts/probe-acp.ts [dsh] [agy]");
  process.exitCode = 2;
} else {
  await mkdir(cwd, { recursive: true });
  for (const spec of specs) {
    if (process.exitCode === 130) break;
    if (requested.length === 0 || requested.includes(spec.id)) await probe(spec);
  }
}
