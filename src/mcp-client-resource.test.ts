import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { McpClient } from "../electron/mcp/client";

const fixture = path.resolve(__dirname, "__fixtures__", "mcp-echo-server.mjs");

describe("McpClient · 资源释放", () => {
  it("dispose 销毁父侧管道，helper 继承 stdio 时也不能钉住宿主事件循环", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ox-mcp-dispose-"));
    const readyFile = path.join(dir, "ready");
    const children: ChildProcess[] = [];
    const spawnTracked = ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      children.push(child);
      return child;
    }) as typeof spawn;
    const client = new McpClient({
      manifest: {
        name: "fixture",
        command: process.execPath,
        args: [fixture, "--mode=inherit-helper", `--ready-file=${readyFile}`],
        env: {},
        timeoutMs: 5_000,
      },
      cwd: process.cwd(),
      spawn: spawnTracked,
    });

    let helperPid: number | undefined;
    try {
      await client.connect();
      await vi.waitFor(() => expect(fs.existsSync(readyFile)).toBe(true), { timeout: 5_000 });
      helperPid = Number(fs.readFileSync(readyFile, "utf8"));
      expect(children).toHaveLength(1);

      client.dispose();
      await vi.waitFor(() => {
        expect(children[0]!.stdout?.destroyed).toBe(true);
        expect(children[0]!.stdin?.destroyed).toBe(true);
        expect(children[0]!.stderr?.destroyed).toBe(true);
      }, { timeout: 1_000 });
    } finally {
      client.dispose();
      if (helperPid === undefined && fs.existsSync(readyFile)) {
        helperPid = Number(fs.readFileSync(readyFile, "utf8"));
      }
      if (helperPid !== undefined) {
        try {
          process.kill(helperPid, "SIGTERM");
        } catch {
          // taskkill 已经连同 helper 一起收掉。
        }
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 15_000);
});
