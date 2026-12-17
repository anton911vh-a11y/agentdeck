import type { PairLink } from "./shared.ts";

// Mirrors Android isCleartextAllowedHost: plain HTTP is only allowed for loopback and .local.
export function isCleartextAllowedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "local" || host.endsWith(".local");
}

export function parseDeepLink(raw: string): PairLink | undefined {
  const value = raw.trim();
  if (!value.toLowerCase().startsWith("agentdeck://")) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "agentdeck:") return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/^\/+/, "").toLowerCase();
  if (host !== "pair" && path !== "pair") return undefined;
  const relay = (url.searchParams.get("relay") ?? "").trim().replace(/\/+$/, "");
  const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
  const name = (url.searchParams.get("name") ?? "").trim().slice(0, 80);
  if (!relay || !code) return undefined;
  let parsedRelay: URL;
  try {
    parsedRelay = new URL(relay);
  } catch {
    return undefined;
  }
  if (parsedRelay.protocol !== "https:" && parsedRelay.protocol !== "http:") return undefined;
  if (parsedRelay.protocol === "http:" && !isCleartextAllowedHost(parsedRelay.hostname)) return undefined;
  return { relay: parsedRelay.origin, code, ...(name ? { name } : {}) };
}

export function findDeepLink(args: string[]): string | undefined {
  return args.find(arg => arg.toLowerCase().startsWith("agentdeck://"));
}

export function validateRelayUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return "Укажите адрес Relay-сервера";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Некорректный адрес Relay-сервера";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "Адрес Relay должен начинаться с https:// или http://";
  }
  if (!url.hostname) return "Некорректный адрес Relay-сервера";
  if (url.username || url.password) return "Адрес Relay не должен содержать логин и пароль";
  if (url.protocol === "http:" && !isCleartextAllowedHost(url.hostname)) {
    return "Для внешних серверов используйте защищённый протокол https://";
  }
  return undefined;
}

export function tailLines(text: string, maxLines: number): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(Math.max(0, lines.length - maxLines));
}

function desktopQuote(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("`", "\\`").replaceAll("$", "\\$");
  return `"${escaped}"`;
}

export function linuxAutostartEntry(execPath: string, appPath: string, packaged: boolean): string {
  const command = packaged
    ? `${desktopQuote(execPath)} --background`
    : `${desktopQuote(execPath)} ${desktopQuote(appPath)} --background`;
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=AgentDeck Host",
    "Comment=AgentDeck Host — удалённое управление AI-агентами на этом компьютере",
    `Exec=${command}`,
    "Icon=agentdeck-host",
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "Categories=Development;Utility;",
    "",
  ].join("\n");
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 Б";
  if (value < 1024) return `${Math.round(value)} Б`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

export function tunnelLabel(tunnel: string): string {
  switch (tunnel) {
    case "online":
      return "В сети";
    case "connecting":
      return "Подключение…";
    case "starting":
      return "Запуск…";
    case "offline":
      return "Нет связи с Relay";
    default:
      return "Демон остановлен";
  }
}

export function statusTone(tunnel: string): "ok" | "warn" | "bad" | "idle" {
  if (tunnel === "online") return "ok";
  if (tunnel === "connecting" || tunnel === "starting") return "warn";
  if (tunnel === "offline") return "bad";
  return "idle";
}
