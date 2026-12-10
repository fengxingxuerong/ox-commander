import { beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(async (_channel: string, ..._args: unknown[]) => "ok"),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: fakes.expose },
  ipcRenderer: {
    invoke: fakes.invoke,
    on: fakes.on,
    removeListener: fakes.removeListener,
  },
}));

import type { OxCommanderApi } from "../electron/preload";
import "../electron/preload";

const exposed = fakes.expose.mock.calls[0]!;
const api = exposed[1] as OxCommanderApi;
const exposeCallCount = fakes.expose.mock.calls.length;

beforeEach(() => {
  fakes.invoke.mockClear();
  fakes.on.mockClear();
  fakes.removeListener.mockClear();
});

describe("preload · renderer bridge", () => {
  it("只暴露命名 API，不把原始 ipcRenderer 交给渲染层", () => {
    expect(exposed[0]).toBe("oxCommander");
    expect(exposeCallCount).toBe(1);
    expect(api).not.toHaveProperty("invoke");
    expect(api).not.toHaveProperty("send");
  });

  it("参数原样转发，receipt 默认不复跑、显式 true 才复跑", async () => {
    fakes.invoke.mockResolvedValueOnce("created").mockResolvedValueOnce("verified").mockResolvedValueOnce("checked");

    await expect(api.createProject("demo", "需求")).resolves.toBe("created");
    expect(fakes.invoke).toHaveBeenNthCalledWith(1, "projects:create", "demo", "需求");

    await expect(api.verifyReceipt("p1")).resolves.toBe("verified");
    expect(fakes.invoke).toHaveBeenNthCalledWith(2, "receipt:verify", "p1", undefined);

    await expect(api.verifyReceipt("p1", true)).resolves.toBe("checked");
    expect(fakes.invoke).toHaveBeenNthCalledWith(3, "receipt:verify", "p1", { replay: true });
  });

  it("onEvent 解绑时移除同一个监听器", () => {
    const handler = vi.fn();
    const unsubscribe = api.onEvent(handler);
    const listener = fakes.on.mock.calls[0]![1] as (_event: unknown, payload: unknown) => void;

    listener({}, { type: "log", text: "hello" });
    expect(handler).toHaveBeenCalledWith({ type: "log", text: "hello" });

    unsubscribe();
    expect(fakes.removeListener).toHaveBeenCalledWith("ox:event", listener);
  });
});
