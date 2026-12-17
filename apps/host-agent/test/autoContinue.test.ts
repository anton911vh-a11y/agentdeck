import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentQuotaInfo } from "@agentdeck/protocol";
import { loadAgentPrefs } from "../src/config.ts";
import {
  AutoContinueManager, detectLimitExhaustion, enrichQuotaWithWarnings, matchesLimitPattern,
  parseNumericBalance, parseResetTimeFromText,
} from "../src/chats/autoContinue.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentdeck-autocontinue-test-"));
  vi.stubEnv("AGENTDECK_HOME", home);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const quota = (over: Partial<AgentQuotaInfo> = {}): AgentQuotaInfo => ({
  exhausted: false,
  windows: [{ id: "five", label: "5 ч", usedPercent: 42, windowMinutes: 300 }],
  ...over,
});

it("parses balances, reset times and limit text", () => {
  expect(parseNumericBalance("$7.15")).toEqual({ currency: "USD", amount: 7.15 });
  expect(parseNumericBalance("¥11.5")).toEqual({ currency: "CNY", amount: 11.5 });
  expect(parseNumericBalance("not a number")).toBeUndefined();
  const now = Date.parse("2026-01-01T10:00:00.000Z");
  expect(parseResetTimeFromText("Лимит восстановится через 2 ч 30 мин", now)).toBe(now + 150 * 60_000);
  expect(matchesLimitPattern("You hit your usage limit. Try again at 3:00 PM.")).toBe(true);
  expect(matchesLimitPattern("Просто обычный ответ")).toBe(false);
});

it("detects exhausted quota and schedules using the nearest future reset", () => {
  const now = Date.parse("2026-01-01T10:00:00.000Z");
  const raw = quota({
    exhausted: true, resetsAt: "2026-01-01T12:00:00.000Z",
    windows: [
      { label: "5 ч", usedPercent: 100, resetsAt: "2026-01-01T11:00:00.000Z" },
      { label: "Неделя", usedPercent: 100, resetsAt: "2026-01-05T00:00:00.000Z" },
    ],
  });
  const hit = detectLimitExhaustion({ stopReason: "error", errorText: "usage limit reached", quota: raw, nowMs: now, resetBufferMs: 20_000 });
  expect(hit).toMatchObject({ hit: true, scheduledAt: "2026-01-01T11:00:20.000Z" });
  expect(detectLimitExhaustion({ stopReason: "cancelled", quota: raw, nowMs: now }).hit).toBe(false);
  expect(detectLimitExhaustion({ stopReason: "end_turn", quota: quota(), nowMs: now }).hit).toBe(false);
  expect(detectLimitExhaustion({ stopReason: "error", errorText: "rate limit exceeded", nowMs: now }).hit).toBe(true);
});

it("adds quota warnings and autoContinue state without mutating the source", () => {
  const raw = quota({ windows: [{ label: "Неделя", usedPercent: 92, windowMinutes: 10080 }] });
  const decorated = enrichQuotaWithWarnings(raw, { enabled: true, includeWhenEmpty: true });
  expect(decorated).toMatchObject({ warning: true, autoContinue: { enabled: true } });
  expect(decorated?.warningMessage).toContain("Неделя");
  expect(raw.warning).toBeUndefined();
  expect(enrichQuotaWithWarnings(undefined, { enabled: true, includeWhenEmpty: true })).toMatchObject({ autoContinue: { enabled: true } });
});

it("schedules, decorates and cancels an auto-continue entry on quota exhaustion", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));
  const raw = quota({
    exhausted: true, resetsAt: "2026-01-01T11:00:00.000Z",
    windows: [{ label: "5 ч", usedPercent: 100, resetsAt: "2026-01-01T11:00:00.000Z" }],
  });
  const onQuotaChanged = vi.fn();
  const onNotify = vi.fn();
  const manager = new AutoContinueManager(home, {
    refreshQuota: vi.fn(async () => raw),
    runResumePrompt: vi.fn(async () => {}),
    isSessionBusy: () => false,
    onQuotaChanged,
    onNotify,
  });
  try {
    await manager.onTurnFinished({
      agentId: "dsh", sessionId: "s1", cwd: "/workspace/project", stopReason: "error",
      errorText: "usage limit reached", quota: raw,
    });
    const entry = manager.entryFor("dsh", "s1");
    expect(entry).toMatchObject({ sessionId: "s1", attempts: 0, status: "scheduled", scheduledAt: "2026-01-01T11:00:20.000Z" });
    expect(onNotify.mock.calls[0][0]).toMatchObject({ title: expect.stringContaining("автопродолжение") });
    const decorated = manager.decorateQuota("dsh", "s1", raw, true);
    expect(decorated?.autoContinue).toMatchObject({ enabled: true, sessionId: "s1", status: "scheduled", scheduledAt: entry?.scheduledAt });
    expect(onQuotaChanged).toHaveBeenCalled();
    await manager.cancelEntry("dsh", "s1");
    expect(manager.entryFor("dsh", "s1")).toBeUndefined();
    await manager.setEnabled("dsh", false);
    expect(manager.isEnabled("dsh")).toBe(false);
    await manager.setEnabled("dsh", true);
    expect(manager.isEnabled("dsh")).toBe(true);
  } finally {
    manager.shutdown();
  }
});

it("toggling auto-continue for one agent leaves the global default untouched", async () => {
  const manager = new AutoContinueManager(home, {
    refreshQuota: vi.fn(async () => undefined),
    runResumePrompt: vi.fn(async () => {}),
    isSessionBusy: () => false,
    onQuotaChanged: () => {},
    onNotify: () => {},
  });
  try {
    await manager.setEnabled("dsh", false);
    const prefs = loadAgentPrefs(home);
    expect(prefs.autoContinueOnLimit).toBeUndefined();
    expect((prefs as unknown as Record<string, { autoContinueOnLimit?: boolean }>).dsh?.autoContinueOnLimit).toBe(false);
    expect(manager.isEnabled("dsh")).toBe(false);
    expect(manager.isEnabled("codex")).toBe(true);

    await manager.setEnabled(undefined, false);
    expect(loadAgentPrefs(home).autoContinueOnLimit).toBe(false);
    expect(manager.isEnabled("codex")).toBe(false);
  } finally {
    manager.shutdown();
  }
});

it("logs auto-continue timer failures instead of leaking unhandled rejections", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));
  const raw = quota({
    exhausted: true,
    windows: [{ label: "5 ч", usedPercent: 100, resetsAt: "2026-01-01T11:00:00.000Z" }],
  });
  const logger = { warn: vi.fn() };
  const manager = new AutoContinueManager(home, {
    refreshQuota: vi.fn(async () => raw),
    runResumePrompt: vi.fn(async () => {}),
    isSessionBusy: () => false,
    onQuotaChanged: () => {},
    onNotify: () => {},
    logger,
  });
  try {
    await manager.onTurnFinished({
      agentId: "dsh", sessionId: "s1", cwd: "/workspace/project", stopReason: "error",
      errorText: "usage limit reached", quota: raw,
    });
    expect(manager.entryFor("dsh", "s1")).toBeDefined();
    (manager as unknown as { executeEntry: (key: string) => Promise<void> }).executeEntry =
      () => Promise.reject(new Error("boom"));
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    await Promise.resolve();
    expect(logger.warn).toHaveBeenCalled();
  } finally {
    manager.shutdown();
  }
});
