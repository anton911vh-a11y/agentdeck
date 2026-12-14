import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }

  get body() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export const badRequest = (message: string) => new ApiError(400, "bad-request", message);
export const unauthorized = () => new ApiError(401, "unauthorized", "Valid credentials required");
export const notFound = () => new ApiError(404, "not-found", "Resource not found");
export const offline = () => new ApiError(503, "host-offline", "Host is offline");
export const agentError = (message: string) => new ApiError(502, "agent-error", message);

export function json(res: ServerResponse, status: number, body?: unknown) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  if (body !== undefined) res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

export function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  // Leaving the iterator early must not destroy the socket before the error response.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new ApiError(413, "bad-request", "JSON body exceeds 1 MiB");
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (asObject(value) === value) return asObject(value);
  } catch {
    // All invalid JSON bodies have the same API response.
  }
  throw badRequest("Expected a JSON object");
}

export function field(body: Record<string, unknown>, key: string, limit = 4096): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw badRequest(`Invalid ${key}`);
  }
  return value;
}

export function bearer(req: IncomingMessage) {
  return /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
}

export function cookie(req: IncomingMessage, name: string) {
  return req.headers.cookie?.split(";").map(part => part.trim())
    .find(part => part.startsWith(name + "="))?.slice(name.length + 1);
}

export function rejectUpgrade(socket: Duplex, error: ApiError) {
  const body = JSON.stringify(error.body);
  socket.end(
    `HTTP/1.1 ${error.status} Request Rejected\r\nConnection: close\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export class RateLimits {
  private buckets = new Map<string, { count: number; reset: number }>();

  check(key: string, max: number, windowMs: number) {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.reset <= now) {
      this.buckets.set(key, { count: 1, reset: now + windowMs });
    } else if (bucket.count >= max) {
      throw new ApiError(429, "rate-limited", "Too many attempts. Try again later.");
    } else {
      bucket.count++;
    }
  }

  sweep() {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.reset <= now) this.buckets.delete(key);
    }
  }
}
