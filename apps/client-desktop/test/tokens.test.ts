import { expect, test } from "vitest";

Object.defineProperty(globalThis, "window", { configurable: true, value: { agentdeck: {} } });
const {
  classifyTask, contextUsage, estimateTokens, installableCandidates, recommendRun, renderChatTokenEstimate, renderTokenEstimate,
  resolveContextWindow,
} = await import("../src/renderer/tokens.ts");

const hosts = [
  {
    id: "h1", name: "Mac", platform: "darwin", online: true,
    agents: [
      { id: "dsh", name: "DeepSeek Harness", kind: "acp", status: "stopped", capabilities: { chat: true } },
      { id: "codex", name: "Codex", kind: "exec", status: "stopped", capabilities: { exec: true } },
      { id: "zcode", name: "ZCode", kind: "exec", status: "stopped", capabilities: { exec: true } },
    ],
  },
  {
    id: "h2", name: "PC", platform: "win32", online: false,
    agents: [{ id: "claude", name: "Claude", kind: "exec", status: "stopped", capabilities: { exec: true } }],
  },
] as unknown as import("../src/shared.ts").HostSummary[];

test("estimateTokens is a rough but monotonic token counter", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("hello world")).toBeGreaterThan(0);
  expect(estimateTokens("привет мир")).toBeGreaterThan(estimateTokens("hi"));
});

test("resolveContextWindow understands GLM and falls back for unknown models", () => {
  expect(resolveContextWindow("GLM-5.3-Flash")).toBe(200000);
  expect(resolveContextWindow("unknown-model")).toBe(128000);
  expect(resolveContextWindow()).toBe(128000);
});

test("installableCandidates lists only installed harnesses with fit and online flags", () => {
  const candidates = installableCandidates(hosts, "x".repeat(4000), true);
  const ids = candidates.map(c => `${c.hostId}:${c.agentId}`);
  expect(ids).toContain("h1:dsh");
  expect(ids).toContain("h1:zcode");
  expect(ids).toContain("h2:claude");
  expect(candidates.find(c => c.agentId === "zcode")?.contextWindow).toBe(200000);
  expect(candidates.find(c => c.agentId === "claude")?.online).toBe(false);
  // online & fitting candidates are listed first
  expect(candidates[0].online).toBe(true);
});

test("recommendRun picks an installed harness for the task", () => {
  const rec = recommendRun("Исправь баг в парсере", hosts);
  expect(rec.kind).toBe("build");
  expect(rec.hint).toContain("ток.");
  expect(rec.preferredAgentId).toBeTruthy();
  expect(rec.preferredModel).toBeTruthy();
  expect(classifyTask("Спланируй архитектуру сервиса")).toBe("plan");
});

test("recommendRun notes missing harnesses", () => {
  const rec = recommendRun("Исправь баг", []);
  expect(rec.preferredAgentId).toBeUndefined();
  expect(rec.hint).toContain("Харнесы не найдены");
});

test("renderTokenEstimate includes candidate list and quota balance", () => {
  const html = renderTokenEstimate("Исправь баг в парсере", hosts, {
    exhausted: false, windows: [{ label: "5 часов", usedPercent: 42, resetsAt: "2026-12-18T10:00:00.000Z" }],
    creditsBalance: "12.50 $",
  });
  expect(html).toContain("Оценка токенов на задачу");
  expect(html).toContain("Харнесы на ваших компьютерах");
  expect(html).toContain("ZCode");
  expect(html).toContain("рекомендуем");
  expect(html).toContain("58% осталось");
  expect(html).toContain("12.50 $");
});

test("renderChatTokenEstimate shows quota summary when available", () => {
  const html = renderChatTokenEstimate("привет", { exhausted: false, windows: [{ label: "5 часов", usedPercent: 90 }] });
  expect(html).toContain("Расход на это сообщение");
  expect(html).toContain("осталось 10%");
  expect(renderChatTokenEstimate("", null)).toContain("Введите сообщение");
});

test("contextUsage reports share of the model window", () => {
  const usage = contextUsage("a".repeat(4000), "GLM-5.3-Flash");
  expect(usage.context).toBe(200000);
  expect(usage.percent).toBeLessThan(5);
});
