import { join } from "node:path";
import type { AgentQuotaInfo, QuotaAutoContinueInfo } from "@agentdeck/protocol";
import { loadAgentPrefs, readJson, saveAgentPrefs, writeJson, type AgentPrefs } from "../config.ts";
import { asArray, asRecord, asText } from "./types.ts";

export const QUOTA_WARN_PERCENT = 85;
export const DEFAULT_POLL_INTERVAL_MS = 15 * 60_000;
export const RESET_BUFFER_MS = 20_000;
export const MAX_AUTO_CONTINUE_ATTEMPTS = 6;
export const MAX_PREPAID_ATTEMPTS = 8;
export const RESUME_PROMPT =
  "Продолжай выполнение задачи с того места, где остановились из-за лимита, и доведи её до конца.";

const MAX_TIMEOUT_STEP_MS = 2_000_000_000;
const STALE_ENTRY_MS = 7 * 24 * 3_600_000;

const LIMIT_ERROR_REGEX =
  /(usage[ _-]?limit|rate[ _-]?limit|hit your (?:usage )?limit|quota(?: exceeded)?|insufficient[ _-]?(?:quota|balance|funds)|budget exceeded|лимит.*(?:исчерпан|закончил|превышен)|закончился лимит|превышен лимит|try again at\s+\d{1,2}:\d{2}|resets?\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\b429\b|\b402\b)/i;

export interface AutoContinueEntry {
  key: string;
  agentId: string;
  sessionId: string;
  cwd?: string;
  scheduledAt: string;
  attempts: number;
  status: "scheduled" | "resuming";
  reason?: string;
  maxAttempts: number;
  createdAt: string;
}

export interface AutoContinueCallbacks {
  refreshQuota: (agentId: string, force?: boolean) => Promise<AgentQuotaInfo | undefined>;
  runResumePrompt: (agentId: string, sessionId: string, cwd: string | undefined, promptText: string) => Promise<void>;
  isSessionBusy: (agentId: string, sessionId: string) => boolean;
  onQuotaChanged: (agentId: string, sessionId: string | undefined, quota: AgentQuotaInfo) => void;
  onResumingMessage?: (agentId: string, sessionId: string, promptText: string) => void;
  onNotify: (event: { agentId: string; kind: "done" | "error"; sessionId?: string; title: string; body?: string }) => void;
  logger?: { warn(message: string, detail?: unknown): void };
  pollIntervalMs?: number;
  resetBufferMs?: number;
}

export interface LimitDetectionInput {
  stopReason?: string;
  errorText?: string;
  streamedText?: string;
  quota?: AgentQuotaInfo;
  nowMs?: number;
  pollIntervalMs?: number;
  resetBufferMs?: number;
}

export interface LimitDetectionResult {
  hit: boolean;
  scheduledAt?: string;
  reason?: string;
  maxAttempts: number;
}

export function matchesLimitPattern(text?: string): boolean {
  return Boolean(text && LIMIT_ERROR_REGEX.test(text));
}

export function parseNumericBalance(creditsBalance?: string): { currency: "USD" | "CNY" | "OTHER"; amount: number } | undefined {
  if (!creditsBalance) return undefined;
  const trimmed = creditsBalance.trim();
  const match = /^([$¥₽])?\s*(-?\d+(?:[.,]\d+)?)\s*(USD|CNY|RMB|RUB)?$/i.exec(trimmed);
  if (!match) return undefined;
  const num = Number(match[2].replace(",", "."));
  if (!Number.isFinite(num)) return undefined;
  const symbol = match[1];
  const code = match[3]?.toUpperCase();
  const currency = symbol === "$" || code === "USD"
    ? "USD"
    : symbol === "¥" || code === "CNY" || code === "RMB"
      ? "CNY"
      : "OTHER";
  return { currency, amount: num };
}

export function parseResetTimeFromText(text: string, nowMs = Date.now()): number | undefined {
  if (!text) return undefined;

  const relRe = /(?:через|in)\s+(?:(\d+)\s*(?:дн\.?|days?|d)\s*)?(?:(\d+)\s*(?:ч(?:ас(?:а|ов)?)?|hours?|hr|h)\s*)?(?:(\d+)\s*(?:мин(?:ут[ы]?)?|mins?|minutes?|m))?/i;
  const rel = relRe.exec(text);
  if (rel && (rel[1] || rel[2] || rel[3])) {
    const days = Number(rel[1] ?? 0);
    const hours = Number(rel[2] ?? 0);
    const mins = Number(rel[3] ?? 0);
    const totalMs = ((days * 24 + hours) * 60 + mins) * 60_000;
    if (totalMs > 0) return nowMs + totalMs;
  }

  const clockRe =
    /(?:try\s+again\s+at|resets?(?:\s+at)?|обновится(?:\s+(?:в|после))?|доступ\s+восстановится(?:\s+в)?|после|в)\s*(?:(\d{1,2}):(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*(am|pm))/i;
  const clock = clockRe.exec(text);
  if (!clock) return undefined;

  let hours = Number(clock[1] ?? clock[4]);
  const mins = Number(clock[2] ?? 0);
  const ampm = (clock[3] ?? clock[5])?.toLowerCase();
  if (!Number.isInteger(hours) || !Number.isInteger(mins) || mins < 0 || mins > 59) return undefined;
  if (ampm) {
    if (hours < 1 || hours > 12) return undefined;
    if (ampm === "pm" && hours !== 12) hours += 12;
    else if (ampm === "am" && hours === 12) hours = 0;
  } else if (hours < 0 || hours > 23) {
    return undefined;
  }

  const candidate = new Date(nowMs);
  candidate.setHours(hours, mins, 0, 0);
  let targetMs = candidate.getTime();
  if (targetMs <= nowMs - 60_000) {
    targetMs += 24 * 3_600_000;
  }
  return targetMs;
}

export function detectLimitExhaustion(input: LimitDetectionInput): LimitDetectionResult {
  if (input.stopReason === "cancelled") {
    return { hit: false, maxAttempts: MAX_AUTO_CONTINUE_ATTEMPTS };
  }

  const nowMs = input.nowMs ?? Date.now();
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const resetBufferMs = input.resetBufferMs ?? RESET_BUFFER_MS;
  const combined = [input.errorText, input.streamedText].filter(Boolean).join("\n").trim();
  const hasLimitMsg = matchesLimitPattern(combined);
  const streamedTrimmed = input.streamedText?.trim() ?? "";
  const hasSubstantiveText = streamedTrimmed.length >= 600 && !matchesLimitPattern(streamedTrimmed);

  const hit = input.stopReason === "error"
    ? Boolean(input.quota?.exhausted || hasLimitMsg)
    : Boolean((input.quota?.exhausted && !hasSubstantiveText) || (hasLimitMsg && !hasSubstantiveText));

  if (!hit) return { hit: false, maxAttempts: MAX_AUTO_CONTINUE_ATTEMPTS };

  const bal = parseNumericBalance(input.quota?.creditsBalance);
  const hasWindows = Boolean(input.quota?.windows?.length);
  if (bal && bal.amount <= 0.01 && !hasWindows) {
    return {
      hit: true,
      scheduledAt: new Date(nowMs + pollIntervalMs).toISOString(),
      reason: "Ожидание пополнения баланса",
      maxAttempts: MAX_PREPAID_ATTEMPTS,
    };
  }

  const futureWindowResets = (input.quota?.windows ?? [])
    .filter(w => w.usedPercent >= 100 && w.resetsAt)
    .map(w => Date.parse(w.resetsAt!))
    .filter(ms => Number.isFinite(ms) && ms > nowMs)
    .sort((a, b) => a - b);

  const quotaResetMs = input.quota?.resetsAt ? Date.parse(input.quota.resetsAt) : Number.NaN;
  let targetMs: number | undefined;

  if (futureWindowResets.length > 0) {
    targetMs = futureWindowResets[0] + resetBufferMs;
  } else if (Number.isFinite(quotaResetMs) && quotaResetMs > nowMs) {
    targetMs = quotaResetMs + resetBufferMs;
  } else {
    const parsedFromText = parseResetTimeFromText(combined, nowMs);
    if (parsedFromText !== undefined) {
      targetMs = parsedFromText + resetBufferMs;
    }
  }

  if (targetMs === undefined || !Number.isFinite(targetMs)) {
    targetMs = nowMs + pollIntervalMs;
  }

  return {
    hit: true,
    scheduledAt: new Date(Math.max(nowMs + 5_000, targetMs)).toISOString(),
    reason: "Ожидание обновления лимита",
    maxAttempts: MAX_AUTO_CONTINUE_ATTEMPTS,
  };
}

export function enrichQuotaWithWarnings(
  quota: AgentQuotaInfo | undefined,
  state: {
    enabled: boolean;
    entry?: Pick<AutoContinueEntry, "scheduledAt" | "sessionId" | "attempts" | "status" | "reason">;
    includeWhenEmpty?: boolean;
  },
): AgentQuotaInfo | undefined {
  if (!quota && !state.entry && !state.includeWhenEmpty) return undefined;

  const base: AgentQuotaInfo = quota
    ? { ...quota, windows: [...quota.windows] }
    : { exhausted: false, windows: [] };

  let warning = base.warning;
  let warningMessage = base.warningMessage;

  if (!base.exhausted) {
    const highWindow = [...base.windows]
      .filter(w => w.usedPercent >= QUOTA_WARN_PERCENT)
      .sort((a, b) => b.usedPercent - a.usedPercent)[0];
    if (highWindow) {
      warning = true;
      warningMessage = `Лимит скоро закончится (${highWindow.label}: осталось ${Math.max(0, 100 - highWindow.usedPercent)}%)`;
    } else if (base.creditsBalance) {
      const bal = parseNumericBalance(base.creditsBalance);
      if (bal && bal.amount > 0 && ((bal.currency === "USD" && bal.amount < 1.5) || (bal.currency === "CNY" && bal.amount < 10.0))) {
        warning = true;
        warningMessage = `Низкий баланс аккаунта: осталось ${base.creditsBalance}`;
      }
    }
  } else {
    warning = undefined;
    warningMessage = undefined;
  }

  const autoContinue: QuotaAutoContinueInfo = {
    enabled: state.enabled,
    ...(state.entry
      ? {
          scheduledAt: state.entry.scheduledAt,
          sessionId: state.entry.sessionId,
          attempts: state.entry.attempts,
          status: state.entry.status,
          ...(state.entry.reason ? { reason: state.entry.reason } : {}),
        }
      : {}),
  };

  return {
    ...base,
    ...(warning ? { warning: true, warningMessage } : {}),
    autoContinue,
  };
}

type PrefAgentKey = "dsh" | "codex" | "claude" | "antigravity" | "opencode" | "multitool";

function asPrefAgentKey(agentId: string): PrefAgentKey | undefined {
  if (
    agentId === "dsh" || agentId === "codex" || agentId === "claude"
    || agentId === "antigravity" || agentId === "opencode" || agentId === "multitool"
  ) {
    return agentId;
  }
  return undefined;
}

export class AutoContinueManager {
  private readonly entries = new Map<string, AutoContinueEntry>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly resumingKeys = new Set<string>();
  private readonly cancelledSessions = new Set<string>();
  private readonly notifiedWarnings = new Set<string>();
  private closing = false;

  constructor(
    private readonly deckHome: string,
    private readonly callbacks: AutoContinueCallbacks,
  ) {
    this.loadFromDisk();
  }

  private entryKey(agentId: string, sessionId: string): string {
    return `${agentId}:${sessionId}`;
  }

  private storePath(): string {
    return join(this.deckHome, "auto-continue.json");
  }

  private loadFromDisk(): void {
    try {
      const raw = asRecord(readJson(this.storePath()));
      const nowMs = Date.now();
      for (const item of asArray(raw.entries).map(asRecord)) {
        const agentId = asText(item.agentId);
        const sessionId = asText(item.sessionId);
        const scheduledAt = asText(item.scheduledAt);
        const createdAt = asText(item.createdAt) ?? new Date(nowMs).toISOString();
        const createdMs = Date.parse(createdAt);
        if (!agentId || !sessionId || !scheduledAt) continue;
        if (Number.isFinite(createdMs) && nowMs - createdMs > STALE_ENTRY_MS) continue;
        const key = asText(item.key) ?? this.entryKey(agentId, sessionId);
        this.entries.set(key, {
          key,
          agentId,
          sessionId,
          cwd: asText(item.cwd),
          scheduledAt,
          attempts: typeof item.attempts === "number" && Number.isFinite(item.attempts) ? item.attempts : 0,
          status: "scheduled",
          reason: asText(item.reason),
          maxAttempts: typeof item.maxAttempts === "number" && Number.isFinite(item.maxAttempts)
            ? item.maxAttempts
            : MAX_AUTO_CONTINUE_ATTEMPTS,
          createdAt,
        });
      }
    } catch {
      // Ignore corrupt/missing auto-continue file; starts cleanly.
    }
  }

  private saveToDisk(): void {
    try {
      writeJson(this.storePath(), { entries: [...this.entries.values()] });
    } catch (error) {
      this.callbacks.logger?.warn("Could not save auto-continue state", error instanceof Error ? error.message : String(error));
    }
  }

  restore(): void {
    if (this.closing) return;
    for (const key of this.entries.keys()) {
      this.armTimer(key);
    }
  }

  shutdown(): void {
    this.closing = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  isEnabled(agentId?: string): boolean {
    const prefs = loadAgentPrefs(this.deckHome);
    const key = agentId ? asPrefAgentKey(agentId) : undefined;
    const perAgent = key ? prefs[key]?.autoContinueOnLimit : undefined;
    return perAgent ?? prefs.autoContinueOnLimit ?? true;
  }

  hasExplicitPref(agentId?: string): boolean {
    const prefs = loadAgentPrefs(this.deckHome);
    const key = agentId ? asPrefAgentKey(agentId) : undefined;
    return (key ? prefs[key]?.autoContinueOnLimit !== undefined : false) || prefs.autoContinueOnLimit !== undefined;
  }

  async setEnabled(agentId: string | undefined, enabled: boolean): Promise<void> {
    const prefs: AgentPrefs = loadAgentPrefs(this.deckHome);
    const prefKey = agentId ? asPrefAgentKey(agentId) : undefined;
    if (prefKey) {
      const perAgent = prefs as unknown as Record<string, { autoContinueOnLimit?: boolean }>;
      perAgent[prefKey] = { ...(perAgent[prefKey] ?? {}), autoContinueOnLimit: enabled };
    } else {
      prefs.autoContinueOnLimit = enabled;
    }
    saveAgentPrefs(prefs, this.deckHome);

    if (!enabled) {
      for (const [key, entry] of [...this.entries.entries()]) {
        if (!agentId || entry.agentId === agentId) {
          this.clearEntry(key);
        }
      }
    }
  }

  entryFor(agentId: string, sessionId?: string): AutoContinueEntry | undefined {
    if (sessionId) return this.entries.get(this.entryKey(agentId, sessionId));
    let latest: AutoContinueEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.agentId !== agentId) continue;
      if (!latest || entry.scheduledAt < latest.scheduledAt) latest = entry;
    }
    return latest;
  }

  decorateQuota(
    agentId: string,
    sessionId: string | undefined,
    quota: AgentQuotaInfo | undefined,
    includeWhenEmpty = false,
  ): AgentQuotaInfo | undefined {
    return enrichQuotaWithWarnings(quota, {
      enabled: this.isEnabled(agentId),
      entry: this.entryFor(agentId, sessionId),
      includeWhenEmpty: includeWhenEmpty || this.hasExplicitPref(agentId),
    });
  }

  onUserPrompt(agentId: string, sessionId: string, cwd?: string): void {
    const key = this.entryKey(agentId, sessionId);
    this.cancelledSessions.delete(key);
    if (this.entries.has(key)) {
      this.clearEntry(key);
    } else if (cwd) {
      const existing = this.entries.get(key);
      if (existing) existing.cwd = cwd;
    }
  }

  onUserCancel(agentId: string, sessionId: string): void {
    const key = this.entryKey(agentId, sessionId);
    this.cancelledSessions.add(key);
    if (this.entries.has(key)) {
      this.clearEntry(key);
    }
  }

  async cancelEntry(agentId: string, sessionId: string): Promise<void> {
    const key = this.entryKey(agentId, sessionId);
    const had = this.clearEntry(key);
    if (had) {
      const raw = await this.callbacks.refreshQuota(agentId).catch(() => undefined);
      const decorated = this.decorateQuota(agentId, sessionId, raw, true);
      if (decorated) this.callbacks.onQuotaChanged(agentId, sessionId, decorated);
    }
  }

  async resumeNow(agentId: string, sessionId: string, cwd?: string): Promise<boolean> {
    const key = this.entryKey(agentId, sessionId);
    const existing = this.entries.get(key);
    if (!existing && !cwd) return false;
    if (!existing && cwd) {
      this.entries.set(key, {
        key,
        agentId,
        sessionId,
        cwd,
        scheduledAt: new Date().toISOString(),
        attempts: 0,
        status: "scheduled",
        reason: "Запрос пользователя",
        maxAttempts: MAX_AUTO_CONTINUE_ATTEMPTS,
        createdAt: new Date().toISOString(),
      });
    } else if (existing && cwd && !existing.cwd) {
      existing.cwd = cwd;
    }
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    await this.executeEntry(key, true);
    return true;
  }

  async onTurnFinished(input: {
    agentId: string;
    sessionId: string;
    cwd?: string;
    stopReason?: string;
    errorText?: string;
    streamedText?: string;
    quota?: AgentQuotaInfo;
  }): Promise<void> {
    if (this.closing || !input.sessionId) return;
    const key = this.entryKey(input.agentId, input.sessionId);
    const wasUserCancelled = this.cancelledSessions.delete(key) || input.stopReason === "cancelled";

    let rawQuota = input.quota;
    if (!rawQuota && (input.stopReason === "error" || matchesLimitPattern(input.errorText ?? input.streamedText))) {
      rawQuota = await this.callbacks.refreshQuota(input.agentId, true).catch(() => undefined);
    }

    const enabled = this.isEnabled(input.agentId);
    const preDecorated = enrichQuotaWithWarnings(rawQuota, {
      enabled,
      entry: this.entries.get(key),
    });

    if (preDecorated?.warning && !preDecorated.exhausted) {
      const warnKey = `${input.agentId}:${preDecorated.resetsAt ?? preDecorated.warningMessage ?? "warn"}`;
      if (!this.notifiedWarnings.has(warnKey)) {
        this.notifiedWarnings.add(warnKey);
        if (this.notifiedWarnings.size > 100) {
          this.notifiedWarnings.delete(this.notifiedWarnings.values().next().value!);
        }
        this.callbacks.onNotify({
          agentId: input.agentId,
          kind: "done",
          sessionId: input.sessionId,
          title: "Лимиты заканчиваются",
          body: preDecorated.warningMessage,
        });
      }
      this.callbacks.onQuotaChanged(input.agentId, input.sessionId, preDecorated);
    }

    if (wasUserCancelled) {
      this.resumingKeys.delete(key);
      return;
    }

    const detected = detectLimitExhaustion({
      stopReason: input.stopReason,
      errorText: input.errorText,
      streamedText: input.streamedText,
      quota: rawQuota,
      pollIntervalMs: this.callbacks.pollIntervalMs,
      resetBufferMs: this.callbacks.resetBufferMs,
    });

    if (!detected.hit) {
      this.resumingKeys.delete(key);
      if (input.stopReason === "end_turn" && this.entries.has(key)) {
        this.clearEntry(key);
        const updated = this.decorateQuota(input.agentId, input.sessionId, rawQuota, true);
        if (updated) this.callbacks.onQuotaChanged(input.agentId, input.sessionId, updated);
      }
      return;
    }

    if (!enabled || !detected.scheduledAt) {
      this.resumingKeys.delete(key);
      if (preDecorated) this.callbacks.onQuotaChanged(input.agentId, input.sessionId, preDecorated);
      return;
    }

    const previous = this.entries.get(key);
    const fromResume = this.resumingKeys.delete(key);
    const attempts = fromResume ? (previous?.attempts ?? 1) : 0;
    if (attempts >= detected.maxAttempts) {
      this.clearEntry(key);
      const updated = this.decorateQuota(input.agentId, input.sessionId, rawQuota, true);
      if (updated) this.callbacks.onQuotaChanged(input.agentId, input.sessionId, updated);
      this.callbacks.onNotify({
        agentId: input.agentId,
        kind: "error",
        sessionId: input.sessionId,
        title: "Автопродолжение остановлено",
        body: "Превышено число попыток ожидания обновления лимита.",
      });
      return;
    }

    const entry: AutoContinueEntry = {
      key,
      agentId: input.agentId,
      sessionId: input.sessionId,
      cwd: input.cwd ?? previous?.cwd,
      scheduledAt: detected.scheduledAt,
      attempts,
      status: "scheduled",
      reason: detected.reason,
      maxAttempts: detected.maxAttempts,
      createdAt: previous?.createdAt ?? new Date().toISOString(),
    };
    this.entries.set(key, entry);
    this.saveToDisk();
    this.armTimer(key);

    const decorated = this.decorateQuota(input.agentId, input.sessionId, rawQuota, true);
    if (decorated) this.callbacks.onQuotaChanged(input.agentId, input.sessionId, decorated);
    if (!fromResume) {
      this.callbacks.onNotify({
        agentId: input.agentId,
        kind: "done",
        sessionId: input.sessionId,
        title: "Лимит исчерпан — автопродолжение запланировано",
        body: detected.reason,
      });
    }
  }

  private clearEntry(key: string): boolean {
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    const existed = this.entries.delete(key);
    if (existed) this.saveToDisk();
    return existed;
  }

  private armTimer(key: string): void {
    const existingTimer = this.timers.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    const entry = this.entries.get(key);
    if (!entry || this.closing) return;

    const targetMs = Date.parse(entry.scheduledAt);
    const delayMs = Number.isFinite(targetMs) ? Math.max(1_000, targetMs - Date.now()) : (this.callbacks.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const stepMs = Math.min(delayMs, MAX_TIMEOUT_STEP_MS);

    const timer = setTimeout(() => {
      this.timers.delete(key);
      const current = this.entries.get(key);
      if (!current || this.closing) return;
      const remaining = Date.parse(current.scheduledAt) - Date.now();
      if (Number.isFinite(remaining) && remaining > 5_000) {
        this.armTimer(key);
        return;
      }
      void this.executeEntry(key).catch(error => {
        this.callbacks.logger?.warn("Auto-continue entry failed", error instanceof Error ? error.message : String(error));
      });
    }, stepMs);
    timer.unref();
    this.timers.set(key, timer);
  }

  private async executeEntry(key: string, ignoreQuotaWait = false): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry || this.closing) return;

    if (!this.isEnabled(entry.agentId)) {
      this.clearEntry(key);
      return;
    }

    if (this.callbacks.isSessionBusy(entry.agentId, entry.sessionId)) {
      entry.scheduledAt = new Date(Date.now() + 60_000).toISOString();
      this.saveToDisk();
      this.armTimer(key);
      return;
    }

    const pollIntervalMs = this.callbacks.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const resetBufferMs = this.callbacks.resetBufferMs ?? RESET_BUFFER_MS;
    const freshQuota = await this.callbacks.refreshQuota(entry.agentId, true).catch(() => undefined);

    if (!ignoreQuotaWait && freshQuota?.exhausted) {
      const bal = parseNumericBalance(freshQuota.creditsBalance);
      if (bal && bal.amount <= 0.01 && (!freshQuota.windows || freshQuota.windows.length === 0)) {
        if (entry.attempts + 1 >= entry.maxAttempts) {
          this.clearEntry(key);
          this.callbacks.onNotify({
            agentId: entry.agentId,
            kind: "error",
            sessionId: entry.sessionId,
            title: "Автопродолжение остановлено",
            body: "Баланс аккаунта не пополнен.",
          });
          return;
        }
        entry.attempts += 1;
        entry.scheduledAt = new Date(Date.now() + pollIntervalMs).toISOString();
        entry.reason = "Ожидание пополнения баланса";
        this.saveToDisk();
        this.armTimer(key);
        const decorated = this.decorateQuota(entry.agentId, entry.sessionId, freshQuota, true);
        if (decorated) this.callbacks.onQuotaChanged(entry.agentId, entry.sessionId, decorated);
        return;
      }

      const resetMs = freshQuota.resetsAt ? Date.parse(freshQuota.resetsAt) : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs > Date.now() + 5_000) {
        entry.scheduledAt = new Date(resetMs + resetBufferMs).toISOString();
        this.saveToDisk();
        this.armTimer(key);
        const decorated = this.decorateQuota(entry.agentId, entry.sessionId, freshQuota, true);
        if (decorated) this.callbacks.onQuotaChanged(entry.agentId, entry.sessionId, decorated);
        return;
      }
    }

    entry.status = "resuming";
    entry.attempts += 1;
    this.saveToDisk();
    this.resumingKeys.add(key);

    const resumingQuota = this.decorateQuota(entry.agentId, entry.sessionId, freshQuota, true);
    if (resumingQuota) this.callbacks.onQuotaChanged(entry.agentId, entry.sessionId, resumingQuota);
    this.callbacks.onResumingMessage?.(entry.agentId, entry.sessionId, RESUME_PROMPT);
    this.callbacks.onNotify({
      agentId: entry.agentId,
      kind: "done",
      sessionId: entry.sessionId,
      title: "Лимит обновился — продолжаю задачу",
    });

    try {
      await this.callbacks.runResumePrompt(entry.agentId, entry.sessionId, entry.cwd, RESUME_PROMPT);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.onTurnFinished({
        agentId: entry.agentId,
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        stopReason: "error",
        errorText: msg,
        quota: freshQuota,
      });
    }
  }
}
