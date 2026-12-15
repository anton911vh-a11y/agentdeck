import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { JsonRpcMessage, JsonRpcRequest, JsonRpcResponse } from "@agentdeck/protocol";
import type { AcpAgentSpec } from "./index.js";
import { AcpProcessError, parseLine } from "./rpc.js";

export interface SpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function quoteWinCmdArg(value: string): string {
  if (value.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(value)) return value;
  return '"' + value
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, '"^%"') + '"';
}

function resolveWinNpmShim(command: string): string | undefined {
  try {
    const content = readFileSync(command, "utf8").slice(0, 4096);
    if (!/\bnode(?:\.exe)?\b|%_prog%|dp0/i.test(content)) return undefined;
    if (/ELECTRON_RUN_AS_NODE/i.test(content)) return undefined;
    const match = /["']?(?:%~?dp0|%dp0%)[\\/]([^"'\r\n]+?\.(?:mjs|cjs|js))["']?/i.exec(content);
    if (!match) return undefined;
    const script = resolve(dirname(command), match[1].replaceAll("\\", "/"));
    return existsSync(script) ? script : undefined;
  } catch {
    return undefined;
  }
}

export function prepareSpawn(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  nodeExec: string = process.execPath,
): SpawnSpec {
  for (const part of [command, ...args]) {
    if (/[\0\r\n]/.test(part)) {
      throw new Error("Control characters are not allowed in spawn arguments");
    }
  }
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
    return { command, args };
  }
  const script = resolveWinNpmShim(command);
  if (script) {
    return { command: nodeExec, args: [script, ...args] };
  }
  const cmdLine = [command, ...args].map(quoteWinCmdArg).join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}

export function killWinProcessTree(pid: number | undefined): void {
  if (!pid || process.platform !== "win32") return;
  try {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", () => {});
  } catch {
    // Ignore errors if process already exited.
  }
}

export function terminateChild(child: ChildProcess): void {
  if (process.platform === "win32") {
    killWinProcessTree(child.pid);
    try { child.kill(); } catch {}
  } else {
    try { child.kill("SIGKILL"); } catch {}
  }
}

interface PendingRequest {
  resolve(response: JsonRpcResponse): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 0;
  private failure?: AcpProcessError;
  private incoming = Promise.resolve();
  private shuttingDown = false;
  private termination?: Promise<void>;
  private hasExited = false;
  readonly sessions = new Set<string>();

  constructor(
    private readonly spec: AcpAgentSpec,
    onMessage: (connection: AcpConnection, message: JsonRpcMessage) => Promise<void>,
    onProcessError: (connection: AcpConnection, error: AcpProcessError) => void,
    onProtocolError: (error: Error) => void,
  ) {
    const prepared = prepareSpawn(spec.command, spec.args);
    this.child = spawn(prepared.command, prepared.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });

    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.exited = new Promise((resolve) => {
      const markExited = () => {
        this.hasExited = true;
        lines.close();
        resolve();
      };
      this.child.once("exit", (code, signal) => {
        this.fail(new AcpProcessError("agent-exited", `${spec.name} exited (${signal ?? code})`));
        markExited();
      });
      this.child.on("error", (cause) => {
        this.fail(new AcpProcessError("agent-process", `Process error from ${spec.name}: ${cause.message}`, cause));
        if (this.child.pid === undefined) markExited();
      });
    });

    const onStreamError = (cause: Error) => {
      this.fail(new AcpProcessError("agent-io", `I/O error from ${spec.name}: ${cause.message}`, cause));
    };
    this.child.stdin.on("error", onStreamError);
    this.child.stderr.on("error", onStreamError);
    lines.on("error", onStreamError);
    this.child.stderr.resume();

    lines.on("line", (line) => {
      if (!line.trim()) return;
      this.incoming = this.incoming.then(async () => {
        if (this.failure) return;
        const message = parseLine(line);
        if (!message) {
          onProtocolError(new Error(`Invalid JSON-RPC frame from ${spec.name}`));
          return;
        }
        if ("method" in message) await onMessage(this, message);
        else this.resolve(message);
      }).catch((error: unknown) => {
        onProtocolError(error instanceof Error ? error : new Error(String(error)));
      });
    });

    this.fail = (error) => {
      if (this.failure) return;
      this.failure = error;
      this.rejectPending(error);
      if (!this.shuttingDown) onProcessError(this, error);
    };
  }

  private readonly fail: (error: AcpProcessError) => void;

  get pid(): number | undefined {
    return this.child.pid;
  }

  get hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }

  assertActive(): void {
    if (this.failure) throw this.failure;
  }

  async request(message: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    this.assertActive();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpProcessError("request-timeout", `${message.method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ ...message, id });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  send(message: JsonRpcMessage): void {
    this.assertActive();
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private resolve(response: JsonRpcResponse): void {
    if (typeof response.id !== "number") return;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    pending.resolve(response);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  terminate(closeSessions: boolean): Promise<void> {
    this.termination ??= this.shutdown(closeSessions);
    return this.termination;
  }

  private async shutdown(closeSessions: boolean): Promise<void> {
    this.shuttingDown = true;
    const stopped = new AcpProcessError("agent-stopped", `${this.spec.name} stopped`);
    this.rejectPending(stopped);
    if (!this.failure && closeSessions) {
      // Give session/close a bounded opportunity to finish before ending stdin.
      await Promise.allSettled([...this.sessions].map((sessionId) =>
        this.request({ jsonrpc: "2.0", id: 0, method: "session/close", params: { sessionId } }, 250)));
    }
    if (!this.hasExited) {
      this.child.stdin.end();
      if (process.platform === "win32") {
        // Give stdin EOF a brief window to close gracefully, then kill the process tree.
        const killTimer = setTimeout(() => {
          if (!this.hasExited) killWinProcessTree(this.child.pid);
        }, 500);
        try {
          await this.exited;
        } finally {
          clearTimeout(killTimer);
        }
      } else {
        this.child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (!this.hasExited) this.child.kill("SIGKILL");
        }, 2_000);
        try {
          await this.exited;
        } finally {
          clearTimeout(killTimer);
        }
      }
    }
    this.fail(stopped);
    await this.incoming;
  }
}
