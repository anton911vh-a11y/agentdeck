#!/usr/bin/env node
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const cwd = process.cwd();
const thread = {
  id: "recorded", cwd, name: "Fixture chat", updatedAt: 1796547454, preview: "Question", turns: [{ items: [
    { type: "userMessage", id: "u", content: [{ type: "text", text: "Question" }] },
    { type: "reasoning", id: "r", summary: ["Summary"], content: ["Details"] },
    { type: "commandExecution", id: "cmd", command: "hostname", status: "completed", aggregatedOutput: "localhost" },
    { type: "fileChange", id: "patch", changes: [{ path: "file.txt", diff: "+line" }], status: "completed" },
    { type: "mcpToolCall", id: "mcp", server: "test", tool: "read", arguments: { id: 9 }, status: "completed",
      result: { content: [{ type: "text", text: "result" }] } },
    { type: "agentMessage", id: "a", text: "Answer" },
  ] }],
};
let initialized = false;
let quotaExhausted = false;
let nextTurn = 0;
const turns = new Map();
const decisions = new Map();

for await (const line of lines) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    if (params.clientInfo.name !== "AgentDeck" || typeof params.capabilities.experimentalApi !== "boolean" ||
        params.capabilities.requestAttestation !== false) process.exit(2);
    reply(id, {});
    continue;
  }
  if (method === "initialized") {
    initialized = true;
    continue;
  }
  if (!initialized) process.exit(3);
  switch (method) {
    case "thread/list":
      if (params.limit !== 100) process.exit(4);
      reply(id, params.cursor ? { data: [{ ...thread, id: "older", updatedAt: 1 }] } : { data: [thread], nextCursor: "page2" });
      break;
    case "thread/read":
      if (typeof params.includeTurns !== "boolean") process.exit(5);
      if (params.threadId === "older") {
        reply(id, {
          thread: {
            ...thread,
            id: "older",
            turns: [{
              id: "t-err",
              status: "failed",
              completedAt: 1796547500,
              items: [{ type: "userMessage", id: "u-err", content: [{ type: "text", text: "как дела" }] }],
              error: { message: "You've hit your usage limit. Try again at 15:23.", codexErrorInfo: "usageLimitExceeded" },
            }],
          },
        });
        break;
      }
      if (params.threadId !== thread.id) process.exit(5);
      reply(id, { thread });
      break;
    case "thread/unsubscribe":
      reply(id, { status: "unsubscribed" });
      break;
    case "account/rateLimits/read":
      reply(id, {
        ordinaryUsageAllowed: !quotaExhausted,
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: quotaExhausted ? 100 : 42, windowDurationMins: 300, resetsAt: 1797337427 },
          secondary: { usedPercent: 63, windowDurationMins: 10080, resetsAt: 1797676450 },
          planType: "plus",
          rateLimitReachedType: quotaExhausted ? "rate_limit_reached" : null,
        },
      });
      break;
    case "model/list":
      reply(id, {
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          },
          {
            id: "gpt-6.2-astra",
            displayName: "GPT-6.2-Astra",
            isDefault: false,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }],
          },
        ],
      });
      break;
    case "collaborationMode/list":
      reply(id, { data: [{ name: "Default", mode: "default" }, { name: "Plan", mode: "plan" }] });
      break;
    case "config/read":
      reply(id, { config: { model: "gpt-6.2-sol", model_reasoning_effort: "medium" } });
      break;
    case "thread/resume":
    case "thread/start":
      if (params.approvalPolicy !== "never" && params.approvalPolicy !== "on-request") process.exit(6);
      reply(id, { thread: method === "thread/start" ? { id: "new", cwd: params.cwd } : thread });
      break;
    case "turn/start": {
      const { threadId, input } = params;
      const hasValidItem = input.every(item =>
        (item.type === "text" && Array.isArray(item.text_elements)) || item.type === "localImage");
      if (!input.length || !hasValidItem) process.exit(7);
      const firstText = input.find(item => item.type === "text")?.text ?? "";
      const turnId = "turn-" + ++nextTurn;
      turns.set(threadId, turnId);
      notify("turn/started", { threadId, turn: { id: turnId } });
      if (firstText === "crash") process.exit(8);
      if (firstText === "wait") {
        reply(id, { turn: { id: turnId } });
        break;
      }
      if (firstText === "quota-fail") {
        quotaExhausted = true;
        notify("turn/completed", {
          threadId,
          turn: {
            id: turnId,
            status: "failed",
            error: { message: "You’ve hit your usage limit.", codex_error_info: "usage_limit_exceeded" },
          },
        });
        reply(id, { turn: { id: turnId } });
        break;
      }
      if (firstText === "ask-perm") {
        send({ id: "ask-approval", method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "t1", command: "ls -la" } });
        // Complete turn once approval decision arrives via case undefined.
        turns.set("pending:" + turnId, { id, threadId, turnId });
        break;
      }
      const fields = { threadId, turnId };
      const reasoning = { id: "r-live", type: "reasoning", summary: ["Think"] };
      const tool = { id: "tool-live", type: "commandExecution", command: "hostname" };
      notify("item/completed", { ...fields, item: reasoning });
      notify("item/started", { ...fields, item: { ...tool, status: "inProgress" } });
      notify("item/completed", { ...fields, item: { ...tool, status: "completed", aggregatedOutput: "localhost" } });
      notify("item/agentMessage/delta", { ...fields, itemId: "a-live", delta: "O" });
      notify("item/agentMessage/delta", { ...fields, itemId: "a-live", delta: "K" });
      notify("item/completed", { ...fields, item: { id: "a-live", type: "agentMessage", text: "OK" } });
      send({ id: "approval", method: "item/commandExecution/requestApproval", params: {} });
      send({ id: "input", method: "item/tool/requestUserInput", params: {} });
      send({ id: "elicitation", method: "mcpServer/elicitation/request", params: {} });
      notify("turn/completed", { threadId, turn: { id: turnId, status: firstText === "fail" ? "failed" : "completed" } });
      reply(id, { turn: { id: turnId } });
      break;
    }
    case "turn/interrupt":
      if (turns.get(params.threadId) !== params.turnId) process.exit(9);
      notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } });
      reply(id, {});
      break;
    case undefined:
      if (id === "ask-approval") {
        for (const [key, pending] of [...turns.entries()]) {
          if (!String(key).startsWith("pending:")) continue;
          turns.delete(key);
          notify("item/agentMessage/delta", { threadId: pending.threadId, turnId: pending.turnId, itemId: "a-ask", delta: String(result?.decision ?? "none") });
          notify("turn/completed", { threadId: pending.threadId, turn: { id: pending.turnId, status: "completed" } });
          reply(pending.id, { turn: { id: pending.turnId } });
        }
        break;
      }
      decisions.set(id, result);
      if (decisions.size === 3 && ((decisions.get("approval")?.decision !== "cancel" && decisions.get("approval")?.decision !== "accept") ||
          Object.keys(decisions.get("input")?.answers ?? { invalid: true }).length ||
          decisions.get("elicitation")?.action !== "decline")) process.exit(10);
      break;
    default:
      send({ id, error: { code: -32601, message: "Unknown method" } });
  }
}
