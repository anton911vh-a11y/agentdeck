import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Logger } from "@agentdeck/acp-bridge";
import { detached, prepareSpawn, stopChild } from "../util.ts";
import { asRecord, asText } from "./types.ts";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface Connection {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  pending: Map<number, PendingRequest>;
}

export interface CodexAppServerOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  logger?: Logger;
  onNotification(method: string, params: Record<string, unknown>): void;
  onDisconnect(error: Error): void;
  onServerRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

const REQUEST_TIMEOUT_MS = 60_000;

export class CodexAppServer {
  private connection?: Connection;
  private cleanup?: Promise<void>;
  private closed = false;
  private nextId = 0;

  constructor(private readonly options: CodexAppServerOptions) {}

  async start(): Promise<void> {
    await this.getConnection();
  }

  async request(method: string, params: object): Promise<unknown> {
    return this.sendRequest(await this.getConnection(), method, params);
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.connection) this.disconnect(this.connection, new Error("Codex app-server stopped"));
    await this.cleanup;
  }

  private async getConnection(): Promise<Connection> {
    await this.cleanup;
    if (this.closed) throw new Error("Codex app-server stopped");
    const connection = this.connection ?? this.launch();
    await connection.ready;
    if (this.connection !== connection) throw new Error("Codex app-server disconnected");
    return connection;
  }

  private launch(): Connection {
    const { command, cwd, env, logger } = this.options;
    const prepared = prepareSpawn(command, ["app-server", "--stdio"]);
    const child = spawn(prepared.command, prepared.args, {
      cwd, env: { ...process.env, ...env }, detached, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    const connection: Connection = { child, pending: new Map(), ready: Promise.resolve() };
    this.connection = connection;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const fail = (error: Error) => this.disconnect(connection, error);
    child.once("error", fail);
    child.once("exit", (code, signal) => fail(new Error("Codex app-server exited (" + (signal ?? code) + ")")));
    child.stdin.on("error", fail);
    child.stderr.on("error", fail);
    lines.on("error", fail);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => logger?.debug("Codex app-server stderr", chunk.trimEnd()));

    lines.on("line", line => {
      if (this.connection !== connection || !line.trim()) return;
      try {
        this.receive(connection, asRecord(JSON.parse(line)));
      } catch (error) {
        logger?.warn("Could not process Codex app-server frame", error);
      }
    });
    connection.ready = this.sendRequest(connection, "initialize", {
      clientInfo: { name: "AgentDeck", title: "AgentDeck", version: "1.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }).then(() => this.write(connection, { method: "initialized" })).catch((error: Error) => {
      fail(error);
      throw error;
    });
    return connection;
  }

  private sendRequest(connection: Connection, method: string, params: object): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new Error("Codex " + method + " timed out after 60 seconds"));
      }, REQUEST_TIMEOUT_MS);
      connection.pending.set(id, { resolve, reject, timer });
      try {
        this.write(connection, { id, method, params });
      } catch (error) {
        clearTimeout(timer);
        connection.pending.delete(id);
        reject(error);
      }
    });
  }

  private write(connection: Connection, message: object): void {
    if (this.connection !== connection) throw new Error("Codex app-server disconnected");
    connection.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private receive(connection: Connection, message: Record<string, unknown>): void {
    const { method, id } = message;
    if (typeof method === "string") {
      if (typeof id === "string" || typeof id === "number") {
        this.answerRequest(connection, id, method, asRecord(message.params));
      } else {
        this.options.onNotification(method, asRecord(message.params));
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = connection.pending.get(id);
    if (!pending) return;
    connection.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(asText(asRecord(message.error).message) ?? "Codex app-server request failed"));
    } else {
      pending.resolve(message.result);
    }
  }

  private answerRequest(connection: Connection, id: number | string, method: string, params?: Record<string, unknown>): void {
    const fallbackResult = (): unknown | undefined => {
      if (/^item\/.+\/requestApproval$/.test(method)) {
        return method === "item/permissions/requestApproval" ? { permissions: {}, scope: "turn" } : { decision: "cancel" };
      }
      if (method === "item/tool/requestUserInput") return { answers: {} };
      if (method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
      return undefined;
    };

    const fallback = fallbackResult();
    if (fallback === undefined) {
      this.write(connection, { id, error: { code: -32601, message: "Unsupported client method: " + method } });
      return;
    }

    if (this.options.onServerRequest && /^item\/.+\/requestApproval$/.test(method)) {
      void this.options.onServerRequest(method, params ?? {}).then(
        result => {
          try { this.write(connection, { id, result: result ?? fallback }); } catch {}
        },
        () => {
          try { this.write(connection, { id, result: fallback }); } catch {}
        },
      );
      return;
    }

    this.write(connection, { id, result: fallback });
  }

  private disconnect(connection: Connection, error: Error): void {
    if (this.connection !== connection) return;
    this.connection = undefined;
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    connection.pending.clear();
    connection.child.stdin.end();
    this.cleanup = stopChild(connection.child);
    this.options.onDisconnect(error);
  }
}
