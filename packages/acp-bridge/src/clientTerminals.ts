import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { prepareSpawn, terminateChild } from "./connection.js";
import { record, RpcError } from "./rpc.js";

export interface ClientTerminalOptions {
  /** Reject a working directory the host must not run commands in (throws on rejection). */
  validateCwd?: (cwd: string) => Promise<void>;
  /** Fallback cwd when terminal/create omits cwd (the owning session's cwd). */
  sessionCwd?: (sessionId: string) => string | undefined;
  /** Cap on retained output bytes per terminal (default 512 KiB). */
  maxOutputBytes?: number;
  /** Cap on simultaneously running terminals (default 64). */
  maxTerminals?: number;
}

interface TerminalEntry {
  id: string;
  sessionId: string;
  child: ChildProcess;
  output: Buffer;
  limit: number;
  truncated: boolean;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  waiters: Set<() => void>;
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value) throw new RpcError({ code: -32602, message: `Expected a ${key} string` });
  return value;
}

function stringArray(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw new RpcError({ code: -32602, message: "Expected args to be an array of strings" });
  }
  return value as string[];
}

/**
 * Client-side ACP terminals: the agent asks the host (as ACP client) to run a
 * local command and read its output. Commands are spawned directly (never
 * through a shell) inside a working directory the host accepts.
 */
export class ClientTerminals {
  private readonly entries = new Map<string, TerminalEntry>();
  private readonly maxOutputBytes: number;
  private readonly maxTerminals: number;

  constructor(private readonly options: ClientTerminalOptions = {}) {
    this.maxOutputBytes = Math.max(1, options.maxOutputBytes ?? 512 * 1024);
    this.maxTerminals = Math.max(1, options.maxTerminals ?? 64);
  }

  async handle(method: string, paramsInput: unknown): Promise<unknown> {
    const params = record(paramsInput) ?? {};
    switch (method) {
      case "terminal/create": return this.create(params);
      case "terminal/output": return this.output(params);
      case "terminal/wait_for_exit": return this.waitForExit(params);
      case "terminal/kill": return this.kill(params);
      case "terminal/release": return this.release(params);
      default: throw new RpcError({ code: -32601, message: `Unsupported client method: ${method}` });
    }
  }

  /** Release terminal processes that belong to a closed session. */
  closeSession(sessionId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId !== sessionId) continue;
      if (!entry.exited) terminateChild(entry.child);
      this.finish(entry, entry.exitCode, entry.signal ?? "SIGKILL");
      this.entries.delete(entry.id);
    }
  }

  /** Kill every terminal child process and release blocked waiters (hub shutdown). */
  closeAll(): void {
    for (const entry of this.entries.values()) {
      if (!entry.exited) terminateChild(entry.child);
      this.finish(entry, null, "SIGKILL");
    }
    this.entries.clear();
  }

  private find(params: Record<string, unknown>): TerminalEntry {
    const sessionId = requireString(params, "sessionId");
    const terminalId = requireString(params, "terminalId");
    const entry = this.entries.get(terminalId);
    if (!entry || entry.sessionId !== sessionId) throw new RpcError({ code: -32004, message: "Terminal not found: " + terminalId });
    return entry;
  }

  private async directory(params: Record<string, unknown>, sessionId: string): Promise<string> {
    const raw = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
    if (raw) {
      if (this.options.validateCwd) {
        try {
          await this.options.validateCwd(raw);
        } catch (error) {
          throw new RpcError({ code: -32602, message: error instanceof Error ? error.message : "Terminal directory is not allowed" });
        }
      }
      return raw;
    }
    const fallback = this.options.sessionCwd?.(sessionId);
    if (!fallback) throw new RpcError({ code: -32602, message: "Expected a cwd string" });
    return fallback;
  }

  private async create(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = requireString(params, "sessionId");
    const command = requireString(params, "command");
    const args = stringArray(params.args);
    if (this.entries.size >= this.maxTerminals) throw new RpcError({ code: -32000, message: "Too many terminals" });
    const cwd = await this.directory(params, sessionId);
    const env: Record<string, string> = {};
    if (params.env !== undefined) {
      if (!Array.isArray(params.env)) throw new RpcError({ code: -32602, message: "Expected env to be an array" });
      for (const raw of params.env) {
        const item = record(raw) ?? {};
        if (typeof item.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name) || typeof item.value !== "string") {
          throw new RpcError({ code: -32602, message: "Expected env entries with name and value strings" });
        }
        env[item.name] = item.value;
      }
    }
    const limit = typeof params.outputByteLimit === "number" && Number.isFinite(params.outputByteLimit)
      ? Math.max(0, Math.min(Math.floor(params.outputByteLimit), this.maxOutputBytes))
      : this.maxOutputBytes;
    let prepared;
    try {
      prepared = prepareSpawn(command, args);
    } catch (error) {
      throw new RpcError({ code: -32602, message: error instanceof Error ? error.message : "Invalid terminal command" });
    }
    const id = "term_" + randomUUID();
    const child = spawn(prepared.command, prepared.args, {
      cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    const entry: TerminalEntry = {
      id, sessionId, child, output: Buffer.alloc(0), limit, truncated: false,
      exited: false, exitCode: null, signal: null, waiters: new Set(),
    };
    this.entries.set(id, entry);
    const append = (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (!buffer.length) return;
      if (entry.limit === 0) {
        entry.truncated = true;
        return;
      }
      const combined = Buffer.concat([entry.output, buffer]);
      if (combined.length > entry.limit) {
        entry.truncated = true;
        entry.output = combined.subarray(combined.length - entry.limit);
      } else {
        entry.output = combined;
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", error => {
      append(`\n[agentdeck] ${error.message}\n`);
      this.finish(entry, null, null);
    });
    child.once("close", (code, signal) => this.finish(entry, code, signal));
    return { terminalId: id };
  }

  private finish(entry: TerminalEntry, code: number | null, signal: string | null): void {
    if (entry.exited) return;
    entry.exited = true;
    entry.exitCode = code;
    entry.signal = signal;
    for (const wake of [...entry.waiters]) wake();
    entry.waiters.clear();
  }

  private output(params: Record<string, unknown>): unknown {
    const entry = this.find(params);
    return {
      output: entry.output.toString("utf8"),
      truncated: entry.truncated,
      ...(entry.exited ? {
        exitStatus: {
          ...(entry.exitCode !== null ? { exitCode: entry.exitCode } : {}),
          ...(entry.signal ? { signal: entry.signal } : {}),
        },
      } : {}),
    };
  }

  private async waitForExit(params: Record<string, unknown>): Promise<unknown> {
    const entry = this.find(params);
    while (!entry.exited) {
      await new Promise<void>(resolve => {
        if (entry.exited) return resolve();
        const wake = () => { entry.waiters.delete(wake); resolve(); };
        entry.waiters.add(wake);
      });
    }
    return {
      exitCode: entry.exitCode,
      ...(entry.signal ? { signal: entry.signal } : {}),
    };
  }

  private kill(params: Record<string, unknown>): unknown {
    const entry = this.find(params);
    if (!entry.exited) terminateChild(entry.child);
    return {};
  }

  private release(params: Record<string, unknown>): unknown {
    const entry = this.find(params);
    if (!entry.exited) terminateChild(entry.child);
    this.finish(entry, entry.exitCode, entry.signal ?? "SIGKILL");
    this.entries.delete(entry.id);
    return {};
  }
}

export function isClientTerminalMethod(method: string): boolean {
  return method === "terminal/create" || method === "terminal/output" || method === "terminal/wait_for_exit" ||
    method === "terminal/kill" || method === "terminal/release";
}
