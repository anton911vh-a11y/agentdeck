import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "@agentdeck/acp-bridge";

export function createLogger(home: string, secrets: string[] = []): Logger {
  const dir = join(home, "logs");
  function write(level: string, message: string): void {
    let safe = message.replace(/[\r\n]/g, " ");
    for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, "[redacted]");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, "host.log"), `${new Date().toISOString()} ${level} ${safe}\n`, { mode: 0o600 });
    } catch {
      // Logging failures must not interrupt the daemon.
    }
  }
  return {
    debug: () => {},
    info: message => write("INFO", message),
    warn: message => write("WARN", message),
    error: message => write("ERROR", message),
  };
}
