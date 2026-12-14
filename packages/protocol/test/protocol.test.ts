import { describe, expect, it } from "vitest";
import {
  ACP_PROTOCOL_VERSION, CONTRACT_VERSION, HOST_ID_HEADER, SESSION_COOKIE, isNotification, isRequest,
  isTunnelFrame, jsonRpcError, jsonRpcResult, nowIso, parseJsonRpcLine, randomId, uiMountFor,
} from "../src/index.ts";

describe("protocol", () => {
  it("exposes stable version constants", () => {
    expect(CONTRACT_VERSION).toBe(1);
    expect(ACP_PROTOCOL_VERSION).toBe(1);
    expect(SESSION_COOKIE).toBe("ad_sess");
    expect(HOST_ID_HEADER).toBe("x-agentdeck-host-id");
  });

  it("builds the documented UI mount", () => {
    expect(uiMountFor("h_abc")).toBe("/ui/h_abc/");
  });

  it("parses JSON-RPC requests, notifications and responses", () => {
    const request = parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    expect(request).toBeDefined();
    expect(isRequest(request!)).toBe(true);
    expect(isNotification(request!)).toBe(false);

    const notification = parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update" }));
    expect(isNotification(notification!)).toBe(true);
    expect(isRequest(notification!)).toBe(false);

    expect(parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }))).toBeDefined();
    expect(parseJsonRpcLine("not json")).toBeUndefined();
    expect(parseJsonRpcLine(JSON.stringify({ jsonrpc: "1.0", id: 1 }))).toBeUndefined();
  });

  it("builds JSON-RPC responses", () => {
    expect(jsonRpcResult(7, { ok: true })).toEqual({ jsonrpc: "2.0", id: 7, result: { ok: true } });
    expect(jsonRpcError(7, -32601, "nope")).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: "nope", data: undefined } });
  });

  it("recognises tunnel frames", () => {
    expect(isTunnelFrame({ type: "hello" })).toBe(true);
    expect(isTunnelFrame({ type: 1 })).toBe(false);
    expect(isTunnelFrame(null)).toBe(false);
  });

  it("creates unique prefixed ids and ISO timestamps", () => {
    const a = randomId("h");
    const b = randomId("h");
    expect(a.startsWith("h_")).toBe(true);
    expect(a).not.toBe(b);
    expect(Number.isNaN(Date.parse(nowIso()))).toBe(false);
  });
});
