import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CmdFrame, type HostInfo, type TunnelFrame } from "@agentdeck/protocol";
import { AcpManager } from "./acpManager.ts";
import { AutoContinueManager } from "./chats/autoContinue.ts";
import { AgentRegistry } from "./agentRegistry.ts";
import { RoomSpace } from "./roomSpace.ts";
import { bootstrapAntigravity } from "./antigravityAgent.ts";
import { cli, daemonStatusPath, isAlive, PLATFORM } from "./cli.ts";
import { loadConfig, saveConfig, writeJson, type HostConfig } from "./config.ts";
import { DshWebSupervisor, type UiRoute } from "./dshAgent.ts";
import { ExecManager } from "./execAgent.ts";
import { browseWorkspaces, gitSummary, readHostLogs, validateWorkspaceRoots } from "./hostTools.ts";
import { createLogger } from "./logger.ts";
import type { SendFrame } from "./localProxy.ts";
import { Tunnel, type TunnelState } from "./tunnel.ts";
import { HostError, optionalString, record, string, validateCwd } from "./util.ts";

async function run(config: HostConfig, home: string): Promise<void> {
  const logger = createLogger(home, [config.hostToken]);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, "daemon.pid");
  const acquire = () => writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
  try {
    acquire();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = Number(readFileSync(lock, "utf8"));
    if (!owner || isAlive(owner)) throw new HostError("conflict", "AgentDeck host is already running");
    rmSync(lock);
    acquire();
  }

  const statusPath = daemonStatusPath(home);
  let onSignal: (() => void) | undefined;
  try {
    let state: TunnelState = "offline";
    let closing = false;
    const queued = new Map<string, Promise<unknown>>();
    const changing = new Set<string>();
    const serial = <T>(id: string, operation: () => T | Promise<T>): Promise<T> => {
      const current = (queued.get(id) ?? Promise.resolve()).catch(() => {}).then(() => {
        if (closing) throw new HostError("host-offline", "Host is shutting down");
        return operation();
      });
      queued.set(id, current);
      const release = () => { if (queued.get(id) === current) queued.delete(id); };
      void current.then(release, release);
      return current;
    };
    const registry = new AgentRegistry(config, home, () => {
      publishStatus();
      emit("agents.changed", { agents: registry.list() });
    }, () => logger.warn("Skipped an invalid agent in config.json"));
    const rooms = new Map<string, RoomSpace>();
    const roomSpace = (roomId: string): RoomSpace => {
      let space = rooms.get(roomId);
      if (!space) {
        space = new RoomSpace(home, roomId);
        rooms.set(roomId, space);
      }
      return space;
    };
    const dsh = new DshWebSupervisor();
    const acp = new AcpManager(home, config.allowedWorkspaces, (id, value, error) => registry.status(id, value, error), logger,
      undefined, event => emit("agent.notification", event), () => dsh.stop());
    const exec = new ExecManager(config.hostId, home, config.allowedWorkspaces, (topic, payload) => emit(topic, payload),
      (id, running, failed) => registry.status(id, running ? "running" : failed ? "error" : "stopped",
        failed && !running ? "Task process failed" : null),
      () => logger.error("Could not load or save task history"));
    const autoContinue = new AutoContinueManager(home, {
      refreshQuota: async (agentId, force) => {
        try { return await acp.quota(registry.get(agentId), force); } catch { return undefined; }
      },
      runResumePrompt: async (agentId, sessionId, cwd, promptText) => {
        await acp.runResumePrompt(registry.get(agentId), sessionId, cwd, promptText);
      },
      isSessionBusy: (agentId, sessionId) => acp.isSessionBusy(agentId, sessionId),
      onQuotaChanged: (agentId, sessionId, quota) => acp.publishQuota(agentId, sessionId, quota),
      onResumingMessage: (agentId, sessionId, promptText) => acp.publishUserMessage(agentId, sessionId, promptText),
      onNotify: event => {
        let agentName = event.agentId;
        try { agentName = registry.get(event.agentId).info.name; } catch { /* removed agent */ }
        emit("agent.notification", { ...event, agentName });
      },
      logger: { warn: (message, detail) => logger.warn(message, detail) },
    });
    acp.setAutoContinue(autoContinue);
    autoContinue.restore();
    const allowedUiPorts = new Set<number>();
    const tunnel = new Tunnel(config, {
      info,
      frame: handle,
      state: value => {
        state = value;
        publishStatus();
        if (value === "online") exec.publishFinished();
      },
      disconnect: () => acp.disconnect(),
      isPortAllowed: port => allowedUiPorts.has(port),
    }, logger);

    function info(): HostInfo {
      return {
        name: config.hostName || hostname(), platform: PLATFORM, version: config.version,
        allowedWorkspaces: config.allowedWorkspaces, agents: registry.list(),
      };
    }

    function publishStatus(): void {
      if (closing) return;
      const agents = registry.list().map(({ id, name, kind, status, version }) => ({ id, name, kind, status, version }));
      try {
        writeJson(statusPath, { pid: process.pid, hostId: config.hostId, tunnel: state, agents });
      } catch {
        logger.warn("Could not save daemon status");
      }
    }

    function emit(topic: string, payload: unknown): void {
      if (!closing && state === "online") tunnel.send({ type: "event", topic, payload });
    }

    async function lifecycle<T>(id: string, operation: () => T | Promise<T>): Promise<T> {
      changing.add(id);
      try {
        return await operation();
      } finally {
        changing.delete(id);
      }
    }

    async function stopAgent(id: string): Promise<void> {
      const prevDshPort = id === "dsh" ? dsh.currentPort : undefined;
      await Promise.all([acp.stop(id), exec.stopAgent(id), id === "dsh" ? dsh.stop() : undefined]);
      if (prevDshPort) allowedUiPorts.delete(prevDshPort);
      registry.status(id, "stopped");
    }

    async function command(frame: CmdFrame, route: UiRoute): Promise<unknown> {
      const data = record(frame.payload ?? {});
      if (typeof frame.cmd === "string" && frame.cmd.startsWith("rooms.")) {
        const roomId = string(data.roomId, "roomId");
        const space = roomSpace(roomId);
        if (frame.cmd === "rooms.agents.sync") {
          return await serial(roomId, async () =>
            { await space.syncCatalog(registry.list()); return { agents: await space.listAgents() }; });
        }
        return await serial(roomId, async () => space.dispatch(frame.cmd, data));
      }
      switch (frame.cmd) {
        case "host.info": return info();
        case "agents.list": return { agents: registry.list() };
        case "agents.rescan": return serial("", async () => ({ agents: await registry.rescan() }));
        case "agents.add": return serial("", async () => ({ agent: await registry.add(data) }));
        case "workspaces.list": return { allowedWorkspaces: [...config.allowedWorkspaces] };
        case "workspaces.update": return serial("", async () => {
          const next = await validateWorkspaceRoots(data.allowedWorkspaces);
          const disk = loadConfig(home);
          if (!disk || disk.hostToken !== config.hostToken || disk.hostId !== config.hostId) {
            throw new HostError("conflict", "Host pairing changed. Restart the daemon.");
          }
          saveConfig({ ...disk, allowedWorkspaces: next }, home);
          config.allowedWorkspaces = next;
          registry.updateWorkspaces(next);
          acp.updateWorkspaces(next);
          exec.updateWorkspaces(next);
          return { allowedWorkspaces: [...next] };
        });
        case "workspaces.browse": return browseWorkspaces(config.allowedWorkspaces, optionalString(data.path, "path"));
        case "host.logs": return readHostLogs(home, typeof data.lines === "number" ? data.lines : 200);
        case "git.summary": return gitSummary(string(data.cwd, "cwd"), config.allowedWorkspaces);
        case "task.cancel": {
          const taskId = string(data.taskId, "taskId");
          return acp.hasTask(taskId) ? acp.cancelTask(taskId) : exec.cancel(taskId);
        }
      }
      switch (frame.cmd) {
        case "agents.update": case "agents.remove": case "agent.start": case "agent.stop": case "ui.bootstrap":
        case "sessions.list": case "transcript.get": case "task.create": break;
        default: throw new HostError("bad-request", "Unknown host command");
      }
      const id = string(data.agentId, "agentId");
      return serial(id, async () => {
        switch (frame.cmd) {
          case "agents.update":
            return lifecycle(id, async () => ({ agent: await registry.update(id, data.patch, () => stopAgent(id)) }));
          case "agents.remove":
            return lifecycle(id, async () => {
              registry.get(id);
              await stopAgent(id);
              registry.remove(id);
              return { ok: true };
            });
          case "agent.start": {
            const agent = registry.active(id);
            if (agent.info.kind === "acp") await acp.start(agent);
            return { agent: agent.info };
          }
          case "agent.stop":
            return lifecycle(id, async () => {
              registry.get(id);
              await stopAgent(id);
              return { agent: registry.get(id).info };
            });
          case "ui.bootstrap": {
            const agent = registry.active(id);
            if (!agent.info.capabilities.webUi) throw new HostError("agent-error", "Agent has no Web UI");
            const boot = id === "dsh"
              ? await dsh.bootstrap(
                  agent.command,
                  route,
                  agent.env,
                  agent.info.cwd ? await validateCwd(agent.info.cwd, config.allowedWorkspaces) : undefined,
                )
              : await bootstrapAntigravity(route.uiMountBase);
            allowedUiPorts.add(boot.port);
            return boot;
          }
          case "sessions.list":
            return acp.sessions(registry.active(id, "acp"), optionalString(data.cwd, "cwd"));
          case "transcript.get": {
            const seq = data.afterSeq;
            if (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)) {
              throw new HostError("bad-request", "Invalid afterSeq");
            }
            return acp.transcript(registry.active(id, "acp"), string(data.sessionId, "sessionId"), seq);
          }
          case "task.create": {
            const agent = registry.active(id);
            const cwd = optionalString(data.cwd, "cwd") ?? agent.info.cwd ?? config.allowedWorkspaces[0] ?? homedir();
            const model = optionalString(data.model, "model");
            const prompt = string(data.prompt, "prompt", true);
            if (agent.info.capabilities.exec === true) {
              return exec.create(agent, prompt, cwd, model);
            }
            if (agent.info.capabilities.chat === true) {
              return acp.runTask(agent, prompt, cwd, model, (topic, payload) => emit(topic, payload));
            }
            throw new HostError("bad-request", `${agent.info.name} не поддерживает запуск задач`);
          }
        }
      });
    }

    function errorBody(error: unknown, fallback: string) {
      if (error instanceof HostError) return { code: error.code, message: error.message };
      logger.warn(fallback);
      return { code: "agent-error", message: fallback };
    }

    async function handle(frame: TunnelFrame, send: SendFrame, route: UiRoute): Promise<void> {
      if (closing) return;
      switch (frame.type) {
        case "cmd":
          if (typeof frame.id !== "string") return;
          try {
            send({ type: "cmd.result", id: frame.id, ok: true, payload: await command(frame, route) });
          } catch (error) {
            send({ type: "cmd.result", id: frame.id, ok: false, error: errorBody(error, "Host command failed") });
          }
          break;
        case "acp.open":
          if (typeof frame.channelId !== "string" || !frame.channelId) return;
          try {
            const id = string(frame.agentId, "agentId");
            if (changing.has(id)) throw new HostError("conflict", "Agent configuration is changing");
            await acp.open(registry.active(id), frame.channelId, send);
          } catch (error) {
            send({ type: "acp.error", channelId: frame.channelId, error: errorBody(error, "Could not open ACP channel") });
          }
          break;
        case "acp.frame":
          if (typeof frame.data === "string") await acp.receive(frame.channelId, frame.data);
          break;
        case "acp.close":
          acp.close(frame.channelId);
          break;
      }
    }

    let finish!: () => void;
    const untilStopped = new Promise<void>(resolve => { finish = resolve; });
    onSignal = () => { closing = true; finish(); };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (process.platform === "win32") process.on("SIGBREAK", onSignal);
    await registry.initialize();
    if (closing) return;
    tunnel.start();
    const parentPid = Number(process.env.AGENTDECK_PARENT_PID || "");
    const check = setInterval(() => {
      try {
        const current = loadConfig(home);
        if (!current || current.hostToken !== config.hostToken || current.hostId !== config.hostId) {
          onSignal?.();
          return;
        }
        if (Number.isSafeInteger(parentPid) && parentPid > 0 && !isAlive(parentPid)) onSignal?.();
      } catch {
        logger.warn("Could not read daemon config");
      }
    }, 1_000);

    try {
      await untilStopped;
    } finally {
      clearInterval(check);
      tunnel.stop();
      autoContinue.shutdown();
      await Promise.allSettled([dsh.shutdown(), acp.shutdown(), exec.shutdown(), ...queued.values()]);
    }
  } finally {
    if (onSignal) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (process.platform === "win32") process.off("SIGBREAK", onSignal);
    }
    rmSync(statusPath, { force: true });
    rmSync(lock, { force: true });
  }
}

export async function main(args = process.argv.slice(2), entrypoint = fileURLToPath(new URL("../bin/agentdeck-host.mjs", import.meta.url))) {
  try {
    await cli(args, entrypoint, run);
  } catch (error) {
    const message = error instanceof HostError ? error.message : "AgentDeck host command failed";
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  }
}

function isEntrypoint(): boolean {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntrypoint()) await main();