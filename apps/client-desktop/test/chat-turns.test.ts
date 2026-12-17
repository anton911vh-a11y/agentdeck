import { beforeAll, expect, test, vi } from "vitest";

Object.defineProperty(globalThis, "window", { configurable: true, value: { agentdeck: {} } });

let chatView: typeof import("../src/renderer/chat-view.ts");
let chat: typeof import("../src/renderer/chat.ts");
let S: typeof import("../src/renderer/state.ts").S;

beforeAll(async () => {
  S = (await import("../src/renderer/state.ts")).S;
  chatView = await import("../src/renderer/chat-view.ts");
  chat = await import("../src/renderer/chat.ts");
});

test("activity steps (thinking/tool) fold into a collapsible card; assistant text stays visible", () => {
  S.items = [
    { role: "user", text: "Сделай X" },
    { role: "thinking", text: "Думаю" },
    { role: "tool", title: "bash", status: "done", detail: "ls" },
    { role: "assistant", text: "Готово" },
  ];
  const html = chatView.groupsHtml(S.items, 0);
  // The turn card exists and is collapsed by default.
  expect(html).toContain('<div class="turn">');
  expect(html).toContain('data-action="toggle-turn"');
  expect(html).toContain("Шаги агента");
  expect(html).toMatch(/turn-body hidden/);
  // Assistant answer is rendered outside the collapsed body.
  const beforeTurnEnd = html.slice(0, html.indexOf("</div></div>"));
  expect(beforeTurnEnd).not.toContain("Готово");
  expect(html.slice(html.indexOf("</div></div>"))).toContain("Готово");
});

test("toggleTurn expands and collapses a whole activity group in place", async () => {
  S.items = [
    { role: "user", text: "q" },
    { role: "thinking", text: "t" },
    { role: "tool", title: "x", status: "done" },
    { role: "assistant", text: "answer" },
  ];
  const render = vi.spyOn((await import("../src/renderer/state.ts")).hooks, "render").mockImplementation(() => {});
  // Default collapsed → click expands.
  chat.toggleTurn(1);
  expect(S.items[1]._collapsed).toBe(false);
  expect(S.items[2]._collapsed).toBe(false);
  expect(S.items[3]._collapsed).toBeUndefined();
  expect(chatView.groupsHtml(S.items, 0)).not.toMatch(/turn-body hidden/);
  // Click again collapses.
  chat.toggleTurn(1);
  expect(S.items[1]._collapsed).toBe(true);
  expect(S.items[2]._collapsed).toBe(true);
  expect(chatView.groupsHtml(S.items, 0)).toMatch(/turn-body hidden/);
  render.mockRestore();
});

test("tool-only group gets a Russian summary with commands and errors", () => {
  S.items = [
    { role: "tool", title: "a", status: "done" },
    { role: "tool", title: "b", status: "failed" },
  ];
  const html = chatView.groupsHtml(S.items, 0);
  expect(html).toContain("команды");
  expect(html).toContain("ошибка");
});
