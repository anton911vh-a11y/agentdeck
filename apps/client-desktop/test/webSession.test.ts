import { beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearStorageData: vi.fn(async () => undefined),
  fromPartition: vi.fn(),
}));

vi.mock("electron", () => ({
  session: { fromPartition: mocks.fromPartition },
}));

const { clearWebUiSession, WEB_UI_PARTITION } = await import("../src/webSession.ts");

beforeEach(() => {
  mocks.clearStorageData.mockClear();
  mocks.fromPartition.mockClear();
  mocks.fromPartition.mockReturnValue({ clearStorageData: mocks.clearStorageData });
});

test("clearing the web UI session wipes the persist:agentdeck-ui partition", () => {
  clearWebUiSession();
  expect(mocks.fromPartition).toHaveBeenCalledWith(WEB_UI_PARTITION);
  expect(WEB_UI_PARTITION).toBe("persist:agentdeck-ui");
  expect(mocks.clearStorageData).toHaveBeenCalledTimes(1);
});

test("clearing the web UI session does not throw when Electron session access fails", () => {
  mocks.fromPartition.mockImplementation(() => { throw new Error("unavailable"); });
  expect(() => clearWebUiSession()).not.toThrow();
});
