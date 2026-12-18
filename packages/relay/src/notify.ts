export interface NotifyConfig {
  telegramBotToken?: string;
  telegramChatId?: string;
  ntfyUrl?: string;
  ntfyToken?: string;
  fetchImpl?: typeof fetch;
}

export interface NotifyEvent {
  hostName: string;
  title: string;
  body?: string;
  kind: "done" | "error" | "permission" | "task";
}

export class Notifier {
  private readonly telegramBotToken?: string;
  private readonly telegramChatId?: string;
  private readonly ntfyUrl?: string;
  private readonly ntfyToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly recent: number[] = [];

  constructor(config: NotifyConfig = {}) {
    this.telegramBotToken = config.telegramBotToken ?? process.env.NOTIFY_TELEGRAM_BOT_TOKEN;
    this.telegramChatId = config.telegramChatId ?? process.env.NOTIFY_TELEGRAM_CHAT_ID;
    this.ntfyUrl = config.ntfyUrl ?? process.env.NOTIFY_NTFY_URL;
    this.ntfyToken = config.ntfyToken ?? process.env.NOTIFY_NTFY_TOKEN;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  get enabled(): boolean {
    return Boolean((this.telegramBotToken && this.telegramChatId) || this.ntfyUrl);
  }

  private allow(): boolean {
    const now = Date.now();
    while (this.recent.length && now - this.recent[0] > 60_000) this.recent.shift();
    if (this.recent.length >= 20) return false;
    this.recent.push(now);
    return true;
  }

  notify(event: NotifyEvent): void {
    if (!this.enabled || !this.allow()) return;
    const prefix = event.kind === "permission" ? "⚠️" : event.kind === "error" ? "❌" : event.kind === "task" ? "▶️" : "✅";
    const text = [
      `${prefix} [${event.hostName}] ${event.title}`,
      event.body?.trim(),
    ].filter(Boolean).join("\n");

    if (this.telegramBotToken && this.telegramChatId) {
      const url = `https://api.telegram.org/bot${encodeURIComponent(this.telegramBotToken)}/sendMessage`;
      void this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: this.telegramChatId, text: text.slice(0, 3500) }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }

    if (this.ntfyUrl) {
      const headers: Record<string, string> = {
        Title: `[${event.hostName}] ${event.title}`.slice(0, 200),
        Priority: event.kind === "permission" ? "high" : "default",
      };
      if (this.ntfyToken) headers.Authorization = `Bearer ${this.ntfyToken}`;
      void this.fetchImpl(this.ntfyUrl, {
        method: "POST",
        headers,
        body: (event.body || event.title).slice(0, 3500),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
  }
}
