import { isPermissionMode, parseLine } from "@agentdeck/acp-bridge";
import { jsonRpcError, jsonRpcResult, nowIso, type JsonRpcRequest, type PermissionMode, type SubagentModelRef } from "@agentdeck/protocol";
import { HostError, optionalString, record, string } from "../util.ts";
import { DshChats } from "./dshChats.ts";
import { asArray, asRecord, asText, type ChatProvider, type CustomChatBackend } from "./types.ts";

class ChatMethodError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

async function chatRequest(provider: ChatProvider | undefined, request: JsonRpcRequest): Promise<unknown> {
  const { method } = request;
  if (!provider) throw new ChatMethodError(-32601, "Chat API is unavailable for this agent");
  const params = record(request.params ?? {});
  switch (method) {
    case "x/chats/list":
      return { chats: await provider.list() };
    case "x/chats/open":
      return provider.open(string(params.chatId, "chatId"));
    case "x/chats/new":
      return provider.new({ cwd: string(params.cwd, "cwd"), model: optionalString(params.model, "model") });
    case "x/chats/fork":
      if (!provider.fork) throw new ChatMethodError(-32601, "Fork is not supported for this agent");
      return provider.fork(string(params.chatId, "chatId"));
    case "x/chats/branch":
      if (!provider.branch) throw new ChatMethodError(-32601, "Branching is not supported for this agent");
      return provider.branch({
        chatId: string(params.chatId, "chatId"),
        quote: optionalString(params.quote, "quote"),
        messageText: optionalString(params.messageText, "messageText"),
        messageRole: optionalString(params.messageRole, "messageRole"),
      });
    case "x/chats/takeover":
      if (!provider.takeover) throw new ChatMethodError(-32601, "Takeover is not supported for this agent");
      return provider.takeover(string(params.chatId, "chatId"));
    case "x/chats/options":
      return (await provider.options?.()) ?? {};
    case "x/chats/subagents": {
      if (!(provider instanceof DshChats)) {
        return (await provider.options?.())?.subagentSettings ?? { enabled: false, allowedModels: [] };
      }
      if (params.enabled !== undefined || params.allowedModels !== undefined) {
        const allowedModels = Array.isArray(params.allowedModels)
          ? params.allowedModels.map(item => {
              const entry = asRecord(item);
              return { provider: string(entry.provider, "provider"), model: string(entry.model, "model") } satisfies SubagentModelRef;
            })
          : undefined;
        const enabled = params.enabled === undefined ? undefined : Boolean(params.enabled);
        return provider.updateSubagentSettings({ enabled, allowedModels });
      }
      return provider.getSubagentSettings();
    }
    default:
      throw new ChatMethodError(-32601, "Unknown chat method: " + method);
  }
}

async function backendRequest(backend: CustomChatBackend, request: JsonRpcRequest): Promise<unknown> {
  switch (request.method) {
    case "initialize":
      return backend.initialize();
    case "x/ping":
      return { pong: true, now: nowIso() };
    case "x/permissions": {
      const params = record(request.params ?? {});
      const sessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
      return { permissions: backend.pendingPermissions?.(sessionId) ?? [] };
    }
    case "x/session/auto_approve": {
      const params = record(request.params ?? {});
      const enabled = params.enabled === true;
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      backend.setAutoApprove?.(sessionId, enabled);
      return { ok: true, enabled };
    }
    case "x/session/permission_mode": {
      const params = record(request.params ?? {});
      const mode = params.mode;
      if (!isPermissionMode(mode)) throw new ChatMethodError(-32602, "Expected a valid permission mode");
      const all = params.all === true;
      const sessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
      backend.setPermissionMode?.(sessionId, mode, all);
      return { ok: true, mode, all };
    }
    case "session/set_config_option": {
      const params = record(request.params);
      const sessionId = string(params.sessionId, "sessionId");
      const configId = string(params.configId, "configId");
      const value = string(params.value, "value", true);
      if (!backend.setConfigOption) throw new ChatMethodError(-32601, "Config options are not supported");
      return backend.setConfigOption(sessionId, configId, value);
    }
    case "session/prompt": {
      const params = record(request.params);
      const blocks = asArray(params.prompt).map(asRecord);
      if (!blocks.length) throw new ChatMethodError(-32602, "Prompt cannot be empty");
      for (const block of blocks) {
        const type = asText(block.type);
        if (type === "text" && typeof block.text === "string") continue;
        if (type === "image" && typeof block.data === "string") continue;
        if (type === "resource" || type === "resource_link") continue;
        throw new ChatMethodError(-32602, "Unsupported prompt block type: " + String(type));
      }
      return backend.prompt(string(params.sessionId, "sessionId"), blocks);
    }
    case "session/cancel":
      await backend.cancel(string(record(request.params).sessionId, "sessionId"));
      return {};
    case "session/close": {
      const sid = optionalString(record(request.params ?? {}).sessionId, "sessionId");
      if (sid) await backend.closeSession?.(sid);
      return {};
    }
    default:
      throw new ChatMethodError(-32601, "Unsupported chat method: " + request.method);
  }
}

/** Return false to pass a normal ACP frame through to its hub. */
export async function receiveChatFrame(
  line: string,
  send: (line: string) => void,
  provider?: ChatProvider,
  backend?: CustomChatBackend,
  hooks?: {
    onAutoApprove?: (sessionId: string | undefined, enabled: boolean, all: boolean) => void;
    onPermissionMode?: (sessionId: string | undefined, mode: PermissionMode, all: boolean) => void;
    mutateLine?: (line: string) => string;
  },
): Promise<boolean> {
  const message = parseLine(line);
  if (!message) return backend !== undefined;
  if (!("method" in message)) {
    if (backend && typeof message.id === "string") {
      backend.answerPermission?.(message.id, "result" in message ? message.result : message.error);
      return true;
    }
    return backend !== undefined;
  }

  const { method, id } = message;
  const isChat = method.startsWith("x/chats/");

  if (method === "x/session/auto_approve" && !backend) {
    const params = asRecord(message.params);
    hooks?.onAutoApprove?.(asText(params.sessionId), params.enabled === true, params.all === true);
    return false;
  }

  if (method === "x/session/permission_mode" && !backend) {
    const params = asRecord(message.params);
    const mode = params.mode;
    if (isPermissionMode(mode)) {
      const sid = asText(params.sessionId);
      const all = params.all === true;
      hooks?.onPermissionMode?.(sid, mode, all);
      await provider?.setPermissionMode?.(sid, mode, all);
    }
    return false;
  }

  if (method === "session/set_config_option" && !backend && provider?.setSyntheticOption && id !== undefined) {
    try {
      const params = record(message.params);
      const handled = await provider.setSyntheticOption(
        string(params.sessionId, "sessionId"),
        string(params.configId, "configId"),
        string(params.value, "value", true),
      );
      if (handled) {
        send(JSON.stringify(jsonRpcResult(id, handled)));
        return true;
      }
    } catch (error) {
      const code = error instanceof HostError && error.code === "bad-request" ? -32602 : -32000;
      send(JSON.stringify(jsonRpcError(id, code, error instanceof Error ? error.message : String(error))));
      return true;
    }
    return false;
  }

  if (!isChat && !backend) return false;
  try {
    if (id !== undefined) {
      const request = { ...message, id };
      const result = isChat ? await chatRequest(provider, request) : await backendRequest(backend!, request);
      send(JSON.stringify(jsonRpcResult(id, result)));
    } else if (method === "session/cancel" && backend) {
      await backend.cancel(string(record(message.params).sessionId, "sessionId"));
    } else if (method === "session/close" && backend) {
      const sid = optionalString(record(message.params ?? {}).sessionId, "sessionId");
      if (sid) await backend.closeSession?.(sid);
    }
  } catch (error) {
    if (id !== undefined) {
      const code = error instanceof ChatMethodError ? error.code
        : error instanceof HostError && error.code === "bad-request" ? -32602 : -32000;
      send(JSON.stringify(jsonRpcError(id, code, error instanceof Error ? error.message : String(error))));
    }
  }
  return true;
}
