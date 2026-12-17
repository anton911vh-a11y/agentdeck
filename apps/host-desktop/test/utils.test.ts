import { test, expect } from "vitest";
import {
  findDeepLink, linuxAutostartEntry, parseDeepLink, statusTone, tailLines, tunnelLabel, validateRelayUrl,
} from "../src/desktop-utils.ts";

test("parseDeepLink understands agentdeck://pair links", () => {
  expect(parseDeepLink("agentdeck://pair?relay=https%3A%2F%2Frelay.example.com%3A8444&code=7k4m-9q2p&name=MacBook")).toEqual({
    relay: "https://relay.example.com:8444",
    code: "7K4M-9Q2P",
    name: "MacBook",
  });
  expect(parseDeepLink("agentdeck:///pair?relay=http://127.0.0.1:8787&code=ABCD")).toEqual({
    relay: "http://127.0.0.1:8787",
    code: "ABCD",
  });
});

test("parseDeepLink rejects malformed or unsupported links", () => {
  expect(parseDeepLink("https://relay.example.com/pair?code=1234")).toBeUndefined();
  expect(parseDeepLink("agentdeck://pair?code=1234")).toBeUndefined();
  expect(parseDeepLink("agentdeck://pair?relay=ftp://relay&code=1234")).toBeUndefined();
  expect(parseDeepLink("agentdeck://pair?relay=http://relay.example.com&code=1234")).toBeUndefined();
  expect(parseDeepLink("agentdeck://other?relay=https://relay.example.com&code=1234")).toBeUndefined();
  expect(parseDeepLink("not a url")).toBeUndefined();
});

test("findDeepLink extracts first protocol link from argv", () => {
  expect(findDeepLink(["--background", "agentdeck://pair?relay=https://r.test&code=AB"])).toBe(
    "agentdeck://pair?relay=https://r.test&code=AB",
  );
  expect(findDeepLink(["--background"])).toBeUndefined();
});

test("validateRelayUrl checks protocol and host", () => {
  expect(validateRelayUrl("https://relay.example.com:8444")).toBeUndefined();
  expect(validateRelayUrl("http://127.0.0.1:8787")).toBeUndefined();
  expect(validateRelayUrl("http://host.local:8787")).toBeUndefined();
  expect(validateRelayUrl("http://192.168.1.5:8787")).toMatch(/https/);
  expect(validateRelayUrl("http://relay.example.com:8444")).toMatch(/https/);
  expect(validateRelayUrl("https://user:pass@relay.example.com")).toMatch(/логин/);
  expect(validateRelayUrl("")).toMatch(/Укажите/);
  expect(validateRelayUrl("relay.example.com")).toMatch(/Некорректный/);
  expect(validateRelayUrl("ftp://relay.example.com")).toMatch(/https/);
});

test("tailLines keeps the latest lines and normalizes newlines", () => {
  expect(tailLines("a\r\nb\r\nc\n", 2)).toEqual(["b", "c"]);
  expect(tailLines("", 5)).toEqual([]);
  expect(tailLines("one", 5)).toEqual(["one"]);
});

test("linuxAutostartEntry builds a valid desktop entry for packaged and dev launches", () => {
  const packaged = linuxAutostartEntry("/opt/AgentDeck Host/agentdeck-host", "/opt/app", true);
  expect(packaged).toContain('Exec="/opt/AgentDeck Host/agentdeck-host" --background');
  expect(packaged).toContain("X-GNOME-Autostart-enabled=true");
  const dev = linuxAutostartEntry("/usr/bin/electron", "/home/user/app", false);
  expect(dev).toContain('Exec="/usr/bin/electron" "/home/user/app" --background');
});

test("status labels map tunnel states", () => {
  expect(tunnelLabel("online")).toBe("В сети");
  expect(statusTone("online")).toBe("ok");
  expect(statusTone("connecting")).toBe("warn");
  expect(statusTone("offline")).toBe("bad");
  expect(statusTone("stopped")).toBe("idle");
});
