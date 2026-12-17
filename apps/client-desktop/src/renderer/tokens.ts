import type { HostSummary } from "../shared.ts";
import { execAgentsOf } from "./state.ts";

/**
 * Client-side token estimation for tasks and chats.
 *
 * There is no server-side tokenizer; this is a rough estimator used to help
 * the user gauge whether a task fits the model's context window and which
 * harness/model to prefer. Numbers are approximate.
 */

/** Per-model context windows in tokens. Blank = unknown; callers fall back to `DEFAULT_CONTEXT`. */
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
};

export const DEFAULT_CONTEXT = 128_000;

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

export interface Recommendation {
  kind: TaskKind;
  preferredModel?: string;
  /** Human-readable hint displayed next to the prompt. */
  hint: string;
}

/**
 * Recommend how to run a task given the available exec harnesses and the
 * prompt. Kept intentionally simple: prefer DeepSeek-side harnesses for
 * cheap/large-context runs, mark very long tasks and suggest a fallback model.
 */
export function recommendRun(prompt: string, hosts: HostSummary[]): Recommendation {
  const kind = classifyTask(prompt);
  const context = estimateTaskTokens(prompt);
  const preferredModel = kind === "plan" ? "deepseek-flash" : undefined;
  const tooBig = context.estimatedTotal > 60_000;
  const agentNames = new Set<string>();
  for (const host of hosts) for (const agent of execAgentsOf(host)) agentNames.add(agent.id);

  let hint = "";
  if (!prompt.trim()) {
    hint = "Введите задачу, чтобы увидеть оценку.";
  } else if (kind === "build") {
    hint = `Похоже на задачу на изменения кода · ~${context.estimatedTotal.toLocaleString("ru-RU")} ток. всего.${tooBig ? " Задача большая — рекомендуем DeepSeek Harness / ZCode на большой контекст." : ""}`;
  } else if (kind === "plan") {
    hint = `Похоже на исследование/план · ~${context.inputTokens.toLocaleString("ru-RU")} ток. на вход. Обычно быстрее через DeepSeek-flash.`;
  } else {
    hint = `Короткая задача · ~${context.inputTokens.toLocaleString("ru-RU")} ток. Подойдёт любой харнес.`;
  }
  if (tooBig && !agentNames.has("dsh") && !agentNames.has("zcode")) {
    hint += " На этом компьютере нет харнеса с большим контекстом.";
  }
  return { kind, preferredModel, hint };
}

/** Build HTML for the live token-estimate panel used in the tasks view. */
export function renderTokenEstimate(prompt: string, hosts: HostSummary[]): string {
  const rec = recommendRun(prompt, hosts);
  const context = contextUsage(prompt);
  const pct = Math.min(context.percent, 100);
  const barColor = context.percent > 90 ? "danger" : context.percent > 60 ? "warn" : "ok";
  const kbd = {
    inputTokens: context.inputTokens.toLocaleString("ru-RU"),
    context: context.context.toLocaleString("ru-RU"),
    total: estimateTaskTokens(prompt).estimatedTotal.toLocaleString("ru-RU"),
  };
  return `
    <div class="token-panel">
      <div class="token-panel-head">
        <span><b>Оценка токенов</b></span>
        <span class="pill ${barColor}">${pct.toLocaleString("ru-RU")}% контекста</span>
      </div>
      <div class="token-row">
        <span>Входной промпт</span><b>~${kbd.inputTokens} ток.</b>
      </div>
      <div class="token-row">
        <span>Бюджет на задачу (всего)</span><b>~${kbd.total} ток.</b>
      </div>
      <div class="token-row">
        <span>Контекст модели</span><b>${kbd.context} ток.</b>
      </div>
      <div class="token-bar"><i style="width:${pct}%" class="bar-${barColor}"></i></div>
      <div class="muted small">${escHtml(rec.hint)}</div>
    </div>`;
}

function escHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string
  ));
}