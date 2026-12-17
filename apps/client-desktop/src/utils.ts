export function normalizeOrigin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Укажите адрес Relay-сервера");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("Некорректный адрес Relay-сервера");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Адрес Relay должен начинаться с https:// или http://");
  }
  if (!url.hostname) throw new Error("Некорректный адрес Relay-сервера");
  if (url.username || url.password) throw new Error("Адрес Relay не должен содержать логин и пароль");
  return url.origin;
}

export function isSameOriginNavigation(target: string, origin: string): boolean {
  try {
    return new URL(target).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

export function isAllowedWebUiNavigation(target: string, origin: string, hostId: string): boolean {
  try {
    const url = new URL(target);
    const base = new URL(origin);
    const mount = `/ui/${encodeURIComponent(hostId)}`;
    return url.origin === base.origin && (url.pathname === mount || url.pathname.startsWith(mount + "/"));
  } catch {
    return false;
  }
}

export function mimeForPath(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "bmp": return "image/bmp";
    case "pdf": return "application/pdf";
    case "txt":
    case "md":
    case "log": return "text/plain";
    case "json": return "application/json";
    case "yaml":
    case "yml": return "text/yaml";
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "kt":
    case "py":
    case "go":
    case "rs":
    case "java":
    case "c":
    case "h":
    case "cpp":
    case "css":
    case "html":
    case "xml":
    case "sh":
    case "ps1": return "text/plain";
    case "zip": return "application/zip";
    case "gz":
    case "tgz": return "application/gzip";
    default: return "application/octet-stream";
  }
}

export function isImageMime(mime: string): boolean {
  return mime.startsWith("image/");
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 Б";
  if (value < 1024) return `${Math.round(value)} Б`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

export function hostOsLabel(platform: string): string {
  const value = (platform || "").toLowerCase();
  if (value.includes("darwin") || value.includes("macos") || value.includes("mac os")) return "macOS";
  if (value.includes("win32") || value.includes("windows")) return "Windows";
  if (value.includes("linux")) return "Linux";
  const label = platform.split("·")[1]?.trim();
  return label || platform || "Неизвестная ОС";
}

export function taskStatusLabel(status: string): string {
  switch (status) {
    case "running": return "Выполняется";
    case "done": return "Готово";
    case "error": return "Ошибка";
    case "cancelled": return "Отменено";
    default: return status || "—";
  }
}

export function agentKindLabel(kind: string): string {
  return kind === "acp" ? "ACP" : kind === "exec" ? "CLI" : kind;
}

export function tailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

export function base64ToText(value: string): string {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
