import type { AgentQuota, HostSummary } from "../shared.ts";
import { chatAgentsOf, execAgentsOf } from "./state.ts";

/**
 * Client-side token estimation for tasks and chats.
 *
 * There is no server-side tokenizer; this is a rough estimator used to help
 * the user gauge whether a task fits the model's context window, how much
 * context/budget each available harness offers, and which harness/model to
 * prefer. Numbers are approximate.
 */

/** Per-model context windows in tokens. Missing = unknown; callers fall back to `DEFAULT_CONTEXT`. */
export const MODEL_CONTEXT: Record<string, number> = {
  // DeepSeek harness / MultiTool catalog
  "deepseek-v4.1-flash": 632000,
  "deepseek-flash": 632000,
  "deepseek-v4-pro": 128000,
  "deepseek-v4.1": 128000,
  // GigaChat (MultiTool)
  "GigaChat-4-Reasoning": 311296,
  "GigaChat 4": 311296,
  // Codex generation
  "gpt-6.2-sol": 128000,
  "gpt-6.2-astra": 128000,
  "gpt-6.1-terra": 128000,
  // Claude
  "claude-sonnet-4.6": 128000,
  // ZCode / GLM (Z.AI)
  "GLM-5.4": 200000,
  "GLM-5.3": 200000,
  "GLM-5.3-Flash": 200000,
  "GLM-5.1": 200000,
  "GLM-5": 200000,
  "GLM-4.7": 200000,
  "GLM-4.6": 200000,
  "GLM-4.5": 128000,
};

export const DEFAULT_CONTEXT = 128_000;

/** Model a harness defaults to when the user does not pick one explicitly. */
export const HARNESS_DEFAULT_MODEL: Record<string, string> = {
  dsh: "deepseek-v4.1-flash",
  antigravity: "claude-sonnet-4.6",
  opencode: "GLM-4.6",
  zcode: "GLM-5.3-Flash",
  codex: "gpt-6.2-sol",
  claude: "claude-sonnet-4.6",
  gemini: "gpt-6.2-sol",
};

export interface TokenEstimate {
  /** Rough number of input tokens in the prompt. */
  inputTokens: number;
  /** Tokens read/written for a typical agent loop (input + a few tool rounds). */
  estimatedTotal: number;
}

/** Very rough tokenization: ~1 token per 1.6 Cyrillic chars, per 4 Latin chars/words. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let eastAsian = 0;
  let cyrillic = 0;
  let latin = 0;
  let asciiSpace = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0)!;
    if (code > 0x2e80 && code < 0x9fff) eastAsian++;
    else if (code >= 0x0400 && code <= 0x04ff) cyrillic++;
    else if (ch === " " || ch === "\n" || ch === "\t") asciiSpace++;
    else if (code < 0x80) latin++;
  }
  return Math.ceil(
    eastAsian / 1.2 + cyrillic / 1.8 + latin / 4 + asciiSpace / 10,
  ) + 1;
}

export function resolveContextWindow(model?: string): number {
  if (!model) return DEFAULT_CONTEXT;
  const key = Object.keys(MODEL_CONTEXT).find(k => k.toLowerCase() === model.toLowerCase());
  return key ? MODEL_CONTEXT[key] : DEFAULT_CONTEXT;
}

/** Estimate including a few loop turns so the user can judge headroom. */
export function estimateTaskTokens(prompt: string): TokenEstimate {
  const inputTokens = estimateTokens(prompt);
  // Each agent loop round roughly duplicates the input plus tool output.
  const estimatedTotal = Math.min(inputTokens * 3, inputTokens + 8_000);
  return { inputTokens, estimatedTotal };
}

const BUILD_HINTS = /(напиш|создай|добавь|реализуй|исправь|сделай|refactor|implement|build|рефактори|fix|add feature|сверстай|feature)/i;
const PLAN_HINTS = /(спланируй|план|обсуди|гипотез|архитектур|plan|design|обзор|review|аудит|audit|что думаешь|compare|сравни|объясни|explain|исследу|research|проанализируй)/i;
const SHORT_TASK = /(ответь|переведи|перескажи|кратк|переведи|summar|translate|коротко|одним словом)/i;

export type TaskKind = "build" | "plan" | "short";

export function classifyTask(prompt: string): TaskKind {
  if (SHORT_TASK.test(prompt)) return "short";
  if (PLAN_HINTS.test(prompt) && !BUILD_HINTS.test(prompt)) return "plan";
  return "build";
}

/**
 * How much of a model's context window the prompt already consumes.
 * Returns percent 0..100+ and a headroom label.
 */
export function contextUsage(prompt: string, model?: string): { context: number; inputTokens: number; percent: number } {
  const context = resolveContextWindow(model);
  const inputTokens = estimateTokens(prompt);
  const percent = Math.min(999, Math.round((inputTokens / context) * 1000) / 10);
  return { context, inputTokens, percent };
}

export interface HarnessCandidate {
  agentId: string;
  name: string;
  hostId: string;
  hostName: string;
  kind: string;
  /** Model used for the context-window estimate. */
  model: string;
  contextWindow: number;
  /** Estimated share of that window consumed by the task loop. */
  percent: number;
  fits: boolean;
  online: boolean;
  /** Whether the harness participates in chat (ACP) or tasks (exec). */
  chat: boolean;
  exec: boolean;
}

/** Harnesses installed on the user's computers with their context capacity. */
export function installableCandidates(hosts: HostSummary[], prompt: string, includeChat = true): HarnessCandidate[] {
  const total = prompt.trim() ? estimateTaskTokens(prompt).estimatedTotal : 0;
  const out: HarnessCandidate[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    const agents = [...execAgentsOf(host), ...(includeChat ? chatAgentsOf(host) : [])];
    for (const agent of agents) {
      const key = `${host.id}:${agent.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const model = HARNESS_DEFAULT_MODEL[agent.id] || "";
      const contextWindow = resolveContextWindow(model || undefined);
      const percent = total ? Math.min(999, Math.round((total / contextWindow) * 1000) / 10) : 0;
      out.push({
        agentId: agent.id,
        name: agent.name,
        hostId: host.id,
        hostName: host.name,
        kind: agent.kind,
        model: model || "—",
        contextWindow,
        percent,
        fits: total === 0 || total < contextWindow * 0.9,
        online: host.online,
        chat: Boolean(agent.capabilities?.chat),
        exec: Boolean(agent.capabilities?.exec) || agent.kind === "exec",
      });
    }
  }
  out.sort((a, b) => Number(b.fits) - Number(a.fits) || Number(b.online) - Number(a.online) || a.contextWindow - b.contextWindow);
  return out;
}

export interface Recommendation {
  kind: TaskKind;
  preferredModel?: string;
  /** Harness recommended for this task on the user's computers. */
  preferredAgentId?: string;
  /** Human-readable hint displayed next to the prompt. */
  hint: string;
}

/**
 * Recommend how to run a task given the available harnesses and the prompt.
 * Prefer an installed harness that fits the estimated budget, using the
 * smallest sufficient context window (cheapest) unless the task is long.
 */
export function recommendRun(prompt: string, hosts: HostSummary[]): Recommendation {
  const kind = classifyTask(prompt);
  const context = estimateTaskTokens(prompt);
  const tooBig = context.estimatedTotal > 60_000;
  const candidates = installableCandidates(hosts, prompt, true);
  const usable = candidates.filter(candidate => candidate.online && candidate.fits);
  const pick = usable.find(candidate => (kind === "build" ? candidate.exec || candidate.chat : candidate.chat))
    ?? usable[0]
    ?? candidates[0];
  const agentNames = new Set<string>();
  for (const host of hosts) for (const agent of execAgentsOf(host)) agentNames.add(agent.id);

  let hint = "";
  if (!prompt.trim()) {
    hint = "Введите задачу, чтобы увидеть оценку и какой харнес её потянет.";
  } else if (kind === "build") {
    hint = `Похоже на задачу на изменения кода · ~${context.estimatedTotal.toLocaleString("ru-RU")} ток. всего.${tooBig ? " Задача большая — нужен харнес с большим контекстом." : ""}`;
  } else if (kind === "plan") {
    hint = `Похоже на исследование/план · ~${context.inputTokens.toLocaleString("ru-RU")} ток. на вход.`;
  } else {
    hint = `Короткая задача · ~${context.inputTokens.toLocaleString("ru-RU")} ток. Подойдёт любой харнес.`;
  }
  if (pick && pick.online) {
    hint += ` Рекомендуем: ${pick.name} (${pick.model}, контекст ${pick.contextWindow.toLocaleString("ru-RU")} ток.${pick.percent ? `, занято ~${pick.percent}%` : ""}).`;
  }
  if (tooBig && !agentNames.has("dsh") && !agentNames.has("zcode") && !candidates.some(candidate => candidate.fits && candidate.online)) {
    hint += " На этих компьютерах нет установленного харнеса с большим контекстом.";
  }
  if (prompt.trim() && !candidates.length) {
    hint += " Харнесы не найдены — добавьте компьютер и установите харнес.";
  }
  return { kind, preferredModel: pick?.model, preferredAgentId: pick?.agentId, hint };
}

/** Balance/quota panel: what the account currently has left on the connected harness. */
function quotaPanelHtml(quota: AgentQuota | null): string {
  if (!quota) return "";
  const windows = quota.windows || [];
  const rows = windows.map(window => {
    const left = Math.max(0, 100 - Math.round(window.usedPercent));
    const resets = window.resetsAt ? ` · сброс ${escHtml(fmtShortTime(window.resetsAt))}` : "";
    return `<div class="token-row">
      <span>${escHtml(window.label || "Лимит")}</span>
      <b>${quota.exhausted ? 0 : left}% осталось${resets}</b>
    </div>`;
  }).join("");
  const credits = quota.creditsBalance
    ? `<div class="token-row"><span>Баланс</span><b>${escHtml(quota.creditsBalance)}</b></div>`
    : "";
  const summary = quota.summary ? `<div class="muted small">${escHtml(quota.summary)}</div>` : "";
  const auto = quota.autoContinue?.enabled ? '<span class="pill ok">Автопродолжение</span>' : "";
  if (!rows && !credits && !summary) return "";
  return `
    <div class="token-panel" style="margin-top:8px">
      <div class="token-panel-head">
        <span><b>Лимит и остаток на харнесе</b></span>
        ${auto}
      </div>
      ${rows}${credits}
      ${quota.exhausted ? `<div class="error-box" style="margin:8px 0 0">Лимит исчерпан${quota.resetsAt ? `, обновится ${escHtml(fmtShortTime(quota.resetsAt))}` : ""}. ${escHtml(quota.warningMessage || "")}</div>` : ""}
      ${summary}
    </div>`;
}

function fmtShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Build HTML for the live token-estimate panel used in the tasks view. */
export function renderTokenEstimate(prompt: string, hosts: HostSummary[], quota: AgentQuota | null = null): string {
  const rec = recommendRun(prompt, hosts);
  const estimate = estimateTaskTokens(prompt);
  const candidates = installableCandidates(hosts, prompt, true);
  const recommendedModel = rec.preferredModel && rec.preferredModel !== "—" ? rec.preferredModel : undefined;
  const context = contextUsage(prompt, recommendedModel);
  const pct = Math.min(context.percent, 100);
  const barColor = context.percent > 90 ? "danger" : context.percent > 60 ? "warn" : "ok";
  const kbd = {
    inputTokens: context.inputTokens.toLocaleString("ru-RU"),
    context: context.context.toLocaleString("ru-RU"),
    total: estimate.estimatedTotal.toLocaleString("ru-RU"),
  };
  const candidatesHtml = candidates.length
    ? candidates.map(candidate => {
        const tone = candidate.fits ? (candidate.percent > 60 ? "warn" : "ok") : "err";
        const badge = !candidate.online ? '<span class="pill">не в сети</span>'
          : candidate.fits ? `<span class="pill ${tone}">~${candidate.percent}%</span>`
          : '<span class="pill err">не поместится</span>';
        const recommended = candidate.agentId === rec.preferredAgentId && candidate.online ? ' <span class="pill blue">рекомендуем</span>' : "";
        return `<div class="token-row">
          <span>${escHtml(candidate.name)} <span class="muted">· ${escHtml(candidate.model)} · ${candidate.contextWindow.toLocaleString("ru-RU")} ток.</span>${recommended}</span>
          ${badge}
        </div>`;
      }).join("")
    : "";
  return `
    <div class="token-panel">
      <div class="token-panel-head">
        <span><b>Оценка токенов на задачу</b></span>
        <span class="pill ${barColor}">${pct.toLocaleString("ru-RU")}% контекста</span>
      </div>
      <div class="token-row">
        <span>Входной промпт</span><b>~${kbd.inputTokens} ток.</b>
      </div>
      <div class="token-row">
        <span>Бюджет на задачу (всего)</span><b>~${kbd.total} ток.</b>
      </div>
      <div class="token-row">
        <span>Контекст выбранной модели</span><b>${kbd.context} ток.</b>
      </div>
      <div class="token-bar"><i style="width:${pct}%" class="bar-${barColor}"></i></div>
      <div class="muted small">${escHtml(rec.hint)}</div>
      ${candidatesHtml ? `<div class="token-panel-head" style="margin-top:8px"><span><b>Харнесы на ваших компьютерах</b></span></div>${candidatesHtml}` : ""}
    </div>
    ${quotaPanelHtml(quota)}`;
}

/** Build HTML for the compact token estimate under the chat composer. */
export function renderChatTokenEstimate(prompt: string, quota: AgentQuota | null = null): string {
  if (!prompt.trim()) {
    return quota ? "Введите сообщение, чтобы увидеть примерный расход токенов" : "Введите сообщение, чтобы увидеть примерный расход токенов";
  }
  const tokens = estimateTokens(prompt);
  const estimate = estimateTaskTokens(prompt);
  const parts = [`Расход на это сообщение: ~${tokens.toLocaleString("ru-RU")} ток.`];
  if (estimate.estimatedTotal > tokens * 1.2) parts.push(`с учётом ответа агента ~${estimate.estimatedTotal.toLocaleString("ru-RU")} ток.`);
  const windows = quota?.windows || [];
  if (quota) {
    if (windows.length) {
      const left = quota.exhausted ? 0 : Math.max(0, 100 - Math.round(windows[0].usedPercent));
      parts.push(`${quota.exhausted ? "лимит исчерпан" : `осталось ${left}% лимита`}${windows[0].label ? ` (${windows[0].label})` : ""}.`);
    } else if (quota.creditsBalance) {
      parts.push(`баланс: ${quota.creditsBalance}.`);
    } else if (quota.summary) {
      parts.push(`${quota.summary}.`);
    }
  }
  return escHtml(parts.join(" "));
}

function escHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string
  ));
}
