import { session } from "electron";

export const WEB_UI_PARTITION = "persist:agentdeck-ui";

/** Wipe the web UI partition (including the ad_sess cookie) after logout or expiry. */
export function clearWebUiSession(): void {
  try {
    void session.fromPartition(WEB_UI_PARTITION).clearStorageData().catch(() => undefined);
  } catch {
    // Best-effort cleanup; no web UI window may have been opened.
  }
}
