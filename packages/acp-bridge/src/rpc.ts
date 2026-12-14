import type { JsonRpcErrorObject, JsonRpcMessage } from "@agentdeck/protocol";

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function parseLine(line: string): JsonRpcMessage | undefined {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(line));
  } catch {
    return undefined;
  }

  if (value?.jsonrpc !== "2.0") return undefined;
  const hasId = typeof value.id === "string" ||
    (typeof value.id === "number" && Number.isFinite(value.id));
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  if (typeof value.method === "string") {
    if (hasResult || hasError || (!hasId && Object.hasOwn(value, "id"))) return undefined;
  } else {
    if (!hasId || Object.hasOwn(value, "method") || hasResult === hasError) return undefined;
    if (hasError) {
      const error = record(value.error);
      if (typeof error?.code !== "number" || !Number.isInteger(error.code) ||
        typeof error.message !== "string") return undefined;
    }
  }
  return value as unknown as JsonRpcMessage;
}

export class AcpProcessError extends Error {
  constructor(readonly code: string, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "AcpProcessError";
  }
}

export class RpcError extends Error {
  constructor(readonly rpc: JsonRpcErrorObject) {
    super(rpc.message);
  }
}
