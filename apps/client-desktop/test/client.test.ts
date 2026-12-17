import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, expect } from "vitest";
import { ProfileStore, type StoreCrypto } from "../src/store.ts";
import {
  base64ToText, formatBytes, hostOsLabel, isAllowedWebUiNavigation, isImageMime, isSameOriginNavigation, mimeForPath, normalizeOrigin, tailText, taskStatusLabel,
} from "../src/utils.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentdeck-client-test-"));
  tempDirs.push(dir);
  return join(dir, "profiles.json");
}

const fakeCrypto: StoreCrypto = {
  seal: value => "test:" + Buffer.from(value, "utf8").toString("base64"),
  unseal: sealed => {
    if (!sealed.startsWith("test:")) throw new Error("bad secret");
    return Buffer.from(sealed.slice(5), "base64").toString("utf8");
  },
};

test("normalizeOrigin accepts URLs without a scheme and strips paths", () => {
  expect(normalizeOrigin("https://relay.example.com:8444/path?x=1")).toBe("https://relay.example.com:8444");
  expect(normalizeOrigin("relay.example.com")).toBe("https://relay.example.com");
  expect(normalizeOrigin("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
  expect(() => normalizeOrigin("")).toThrow(/Укажите/);
  expect(() => normalizeOrigin("ftp://relay.example.com")).toThrow(/https/);
  expect(() => normalizeOrigin("https://user:pass@relay.example.com")).toThrow(/логин/);
});

test("isSameOriginNavigation only allows the configured relay origin", () => {
  expect(isSameOriginNavigation("https://relay.example.com/ui/h/", "https://relay.example.com")).toBe(true);
  expect(isSameOriginNavigation("https://relay.example.com:443/other", "https://relay.example.com")).toBe(true);
  expect(isSameOriginNavigation("https://evil.example/phish", "https://relay.example.com")).toBe(false);
  expect(isSameOriginNavigation("javascript:alert(1)", "https://relay.example.com")).toBe(false);
  expect(isAllowedWebUiNavigation("https://relay.example.com/ui/h1/?x=1", "https://relay.example.com", "h1")).toBe(true);
  expect(isAllowedWebUiNavigation("https://relay.example.com/ui/h1/page", "https://relay.example.com", "h1")).toBe(true);
  expect(isAllowedWebUiNavigation("https://relay.example.com/ui/h2/", "https://relay.example.com", "h1")).toBe(false);
  expect(isAllowedWebUiNavigation("https://relay.example.com/account", "https://relay.example.com", "h1")).toBe(false);
  expect(isAllowedWebUiNavigation("https://evil.example/ui/h1/", "https://relay.example.com", "h1")).toBe(false);
});

test("mime and file helpers", () => {
  expect(mimeForPath("photo.PNG")).toBe("image/png");
  expect(mimeForPath("doc.pdf")).toBe("application/pdf");
  expect(mimeForPath("archive.unknown")).toBe("application/octet-stream");
  expect(isImageMime("image/webp")).toBe(true);
  expect(isImageMime("application/pdf")).toBe(false);
  expect(formatBytes(1536)).toBe("1.5 КБ");
  expect(tailText("abcdef", 3)).toBe("def");
  expect(base64ToText(Buffer.from("привет", "utf8").toString("base64"))).toBe("привет");
});

test("host and task labels", () => {
  expect(hostOsLabel("darwin-arm64 · macOS 15")).toBe("macOS");
  expect(hostOsLabel("win32-x64 · Windows 11")).toBe("Windows");
  expect(hostOsLabel("linux-x64 · Ubuntu 24.04")).toBe("Linux");
  expect(taskStatusLabel("running")).toBe("Выполняется");
  expect(taskStatusLabel("done")).toBe("Готово");
});

test("ProfileStore seals tokens and persists profiles", () => {
  const file = tempFile();
  const store = new ProfileStore(file, fakeCrypto);
  const user = { id: "u1", email: "user@example.com", displayName: "User", role: "admin" as const };
  store.saveSession("https://relay.example.com", "user@example.com", "User", user, {
    accessToken: "access-1", refreshToken: "refresh-1", cookie: "cookie-1",
  });
  expect(store.activeOrigin()).toBe("https://relay.example.com");
  expect(store.list()).toMatchObject([{
    origin: "https://relay.example.com", email: "user@example.com", displayName: "User", authenticated: true,
  }]);
  expect(store.getActive()?.tokens).toEqual({
    accessToken: "access-1", refreshToken: "refresh-1", cookie: "cookie-1",
  });

  const reopened = new ProfileStore(file, fakeCrypto);
  expect(reopened.getSession("https://relay.example.com")?.tokens.accessToken).toBe("access-1");

  reopened.updateTokens("https://relay.example.com", { accessToken: "access-2", refreshToken: "refresh-2" });
  expect(reopened.getActive()?.tokens.accessToken).toBe("access-2");

  reopened.clearSession("https://relay.example.com");
  expect(reopened.list()[0]?.authenticated).toBe(false);
  expect(reopened.getSession("https://relay.example.com")).toBeUndefined();

  reopened.removeProfile("https://relay.example.com");
  expect(reopened.list()).toEqual([]);
  expect(reopened.activeOrigin()).toBeUndefined();
});

test("ProfileStore treats undecryptable secrets as signed out", () => {
  const file = tempFile();
  const store = new ProfileStore(file, fakeCrypto);
  store.saveSession("https://relay.example.com", "user@example.com", "User", undefined, {
    accessToken: "a", refreshToken: "r",
  });
  const broken = new ProfileStore(file, {
    seal: fakeCrypto.seal,
    unseal: () => { throw new Error("keychain unavailable"); },
  });
  expect(broken.list()[0]?.authenticated).toBe(false);
  expect(broken.getSession("https://relay.example.com")).toBeUndefined();
});

test("ProfileStore keeps tokens in memory only when OS encryption is unavailable", () => {
  const file = tempFile();
  const insecure: StoreCrypto = {
    seal: fakeCrypto.seal,
    unseal: fakeCrypto.unseal,
    isSecure: () => false,
  };
  const store = new ProfileStore(file, insecure);
  store.saveSession("https://relay.example.com", "user@example.com", "User", undefined, {
    accessToken: "secret-access", refreshToken: "secret-refresh",
  });
  expect(store.getSession("https://relay.example.com")?.tokens.accessToken).toBe("secret-access");
  const disk = readFileSync(file, "utf8");
  expect(disk).not.toContain("secret-access");
  expect(disk).not.toContain("sealed");
  const reopened = new ProfileStore(file, insecure);
  expect(reopened.getSession("https://relay.example.com")).toBeUndefined();
  expect(reopened.list()[0]?.authenticated).toBe(false);
});

test("RelayClient coalesces concurrent 401 refreshes into a single refresh request", async () => {
  const { RelayClient } = await import("../src/relay.ts");
  const file = tempFile();
  const store = new ProfileStore(file, fakeCrypto);
  const user = { id: "u1", email: "user@example.com", displayName: "User", role: "user" as const };
  store.saveSession("https://relay.example.com", "user@example.com", "User", user, {
    accessToken: "old-access", refreshToken: "refresh-1", cookie: "c1",
  });
  const events: unknown[] = [];
  const client = new RelayClient(store, event => events.push(event));
  const internal = client as unknown as {
    origin: string; accessToken: string; refreshToken: string; cookie: string; user: unknown;
    request: (method: string, path: string) => Promise<Record<string, unknown>>;
  };
  internal.origin = "https://relay.example.com";
  internal.accessToken = "old-access";
  internal.refreshToken = "refresh-1";
  internal.cookie = "c1";
  internal.user = user;

  let refreshCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/v1/auth/refresh")) {
      refreshCount++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return new Response(JSON.stringify({ accessToken: "new-access", refreshToken: "refresh-2", user }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/hosts")) {
      if (headers.get("authorization") === "Bearer new-access") {
        return new Response(JSON.stringify({ hosts: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "expired" } }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    const [first, second] = await Promise.all([
      internal.request("GET", "/v1/hosts"),
      internal.request("GET", "/v1/hosts"),
    ]);
    expect(first).toEqual({ hosts: [] });
    expect(second).toEqual({ hosts: [] });
    expect(refreshCount).toBe(1);
    expect(events.some(event => (event as { type?: string }).type === "session-expired")).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
