import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ToolRunner, compareEntryNames, type McpToolExecutor } from "../electron/chat/tool-runner";
import type { ChatApprovalRequest } from "../shared/chat-events";
import type { ToolCall } from "../shared/tools/spec";
import type { Skill } from "../shared/skills";

const roots: string[] = [];

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ox-chat-runner-"));
  roots.push(root);
  return root;
}

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, "utf8");
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // temp cleaner
    }
  }
});

const call = (name: ToolCall["name"], args: Record<string, unknown>, id = "t-1"): ToolCall => ({ id, name, args });

function runner(root: string, overrides: Partial<ConstructorParameters<typeof ToolRunner>[0]> = {}): ToolRunner {
  return new ToolRunner({ rootAbs: root, approvalPolicy: "never", ...overrides });
}

describe("ToolRunner · 目录遍历与检索", () => {
  it("目录项按名字升序，大小相等返回 0（排序不能只对一半输入成立）", () => {
    expect(["z", "a", "m"].map((name) => ({ name })).sort(compareEntryNames).map((e) => e.name)).toEqual([
      "a",
      "m",
      "z",
    ]);
    expect(compareEntryNames({ name: "same" }, { name: "same" })).toBe(0);
    expect(compareEntryNames({ name: "b" }, { name: "a" })).toBe(1);
  });

  it("list_dir 跳过不可读项/构建目录后仍继续列后面的条目", async () => {
    const root = project();
    write(root, ".env", "SECRET=1\n");
    write(root, "a.txt", "a");
    write(root, "dist/out.js", "x");
    write(root, "z.txt", "z");
    const res = await runner(root).run(call("list_dir", {}));
    expect(res.ok).toBe(true);
    expect(res.output).toContain("a.txt");
    expect(res.output).toContain("z.txt");
    expect(res.output).not.toContain(".env");
    expect(res.output).not.toContain("dist/");
    // 顺序也要确定：排序分支判反时，模型与测试看到的"先遇到谁"都会漂。
    expect(res.output.split("\n").filter(Boolean)).toEqual(["a.txt", "z.txt"]);
  });

  it("空目录的理由带上目录名，而不是只剩一个点", async () => {
    const root = project();
    fs.mkdirSync(path.join(root, "empty"));
    const res = await runner(root).run(call("list_dir", { path: "empty" }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("empty");
  });

  it("depth：数字才递归，字符串走默认一层", async () => {
    const root = project();
    write(root, "nested/file.txt", "x");
    const deep = await runner(root).run(call("list_dir", { depth: 2 }));
    expect(deep.output).toContain("nested/file.txt");
    const shallow = await runner(root).run(call("list_dir", { depth: "2" }));
    expect(shallow.output).not.toContain("nested/file.txt");
  });

  it("grep maxMatches：数字限流，字符串走默认值", async () => {
    const root = project();
    write(root, "hits.txt", "hit\nhit\nhit\n");
    const limited = await runner(root).run(call("grep_files", { pattern: "hit", maxMatches: 1 }));
    expect(limited.output.split("\n").filter((l) => l.includes("hits.txt:")).length).toBe(1);
    const asString = await runner(root).run(call("grep_files", { pattern: "hit", maxMatches: "1" }));
    expect(asString.output.split("\n").filter((l) => l.includes("hits.txt:")).length).toBe(3);
  });

  it("grep 跳过超大文件后继续扫后面的文件", async () => {
    const root = project();
    write(root, "a-big.txt", "x".repeat(600 * 1024));
    write(root, "b-hit.txt", "needle\n");
    const res = await runner(root).run(call("grep_files", { pattern: "needle" }));
    expect(res.output).toContain("b-hit.txt:1");
  });

  it("grep 同一文件里前面行不命中时继续扫后面的行", async () => {
    const root = project();
    write(root, "multi.txt", "nothing\nneedle here\n");
    const res = await runner(root).run(call("grep_files", { pattern: "needle" }));
    expect(res.output).toContain("multi.txt:2");
  });

  it("grep 遇到读失败的文件后继续扫后面的文件（注入读函数构造 EACCES）", async () => {
    const root = project();
    write(root, "a-broken.txt", "x");
    write(root, "b-hit.txt", "needle\n");
    const r = new ToolRunner({
      rootAbs: root,
      approvalPolicy: "never",
      readTextFile: (abs) => {
        if (abs.endsWith("a-broken.txt")) throw new Error("EACCES");
        return fs.readFileSync(abs, "utf8");
      },
    });
    const res = await r.run(call("grep_files", { pattern: "needle" }));
    expect(res.output).toContain("b-hit.txt:1");
  });

  it("read_file 超长输出在结果上带 truncatedFrom", async () => {
    const root = project();
    write(root, "long.txt", "x".repeat(9000));
    const res = await runner(root).run(call("read_file", { path: "long.txt" }));
    expect(res.ok).toBe(true);
    expect(res.truncatedFrom).toBeGreaterThan(8000);
    expect(res.output).toMatch(/已截断/);
  });
});

describe("ToolRunner · 补丁改动记录", () => {
  it("同一补丁里的 add/update/delete 各自记录 created 与操作名", async () => {
    const root = project();
    write(root, "update.txt", "a\nb\n");
    write(root, "delete.txt", "old\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch: [
          "*** Begin Patch",
          "*** Add File: new.txt",
          "+n",
          "*** Update File: update.txt",
          "@@ ",
          " a",
          "-b",
          "+B",
          "*** Delete File: delete.txt",
          "*** End Patch",
        ].join("\n"),
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("新建 new.txt");
    expect(res.output).toContain("修改 update.txt");
    expect(res.output).toContain("删除 delete.txt");
    expect(res.changes).toHaveLength(3);
    expect(res.changes?.find((c) => c.path === "new.txt")?.created).toBe(true);
    expect(res.changes?.find((c) => c.path === "delete.txt")?.created).toBe(false);
    expect(fs.existsSync(path.join(root, "delete.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toBe("n");
  });

  it("超过可记录上限的改动仍落盘，但标记 revertable=false", async () => {
    const root = project();
    write(root, "big.txt", "x".repeat(600 * 1024));
    const res = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Delete File: big.txt\n*** End Patch" }),
    );
    expect(res.ok).toBe(true);
    expect(res.changes?.[0]).toMatchObject({ path: "big.txt", revertable: false, before: null, after: null });
  });

  it("部分失败时保留已应用文件的 changes；解析失败则没有 changes", async () => {
    const root = project();
    const partial = await runner(root).run(
      call("apply_patch", {
        patch: [
          "*** Begin Patch",
          "*** Add File: partial.txt",
          "+x",
          "*** Update File: missing.txt",
          "-a",
          "+b",
          "*** End Patch",
        ].join("\n"),
      }),
    );
    expect(partial.ok).toBe(false);
    expect(partial.changes?.map((c) => c.path)).toEqual(["partial.txt"]);
    expect(fs.existsSync(path.join(root, "partial.txt"))).toBe(true);

    const parseFail = await runner(root).run(call("apply_patch", { patch: "no patch here" }));
    expect(parseFail.ok).toBe(false);
    expect(parseFail.changes).toBeUndefined();
  });

  it("删除文件后继续处理同一补丁里的后续文件", async () => {
    const root = project();
    write(root, "delete-me.txt", "old\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch: [
          "*** Begin Patch",
          "*** Delete File: delete-me.txt",
          "*** Add File: after.txt",
          "+after",
          "*** End Patch",
        ].join("\n"),
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.changes?.map((c) => c.path)).toEqual(["delete-me.txt", "after.txt"]);
    expect(fs.readFileSync(path.join(root, "after.txt"), "utf8")).toBe("after");
  });

  it("无上下文的纯新增追加到末尾，并把这件事写进结果", async () => {
    const root = project();
    write(root, "append.txt", "a\n");
    const res = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Update File: append.txt\n+b\n*** End Patch" }),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("追加到文件末尾");
    expect(fs.readFileSync(path.join(root, "append.txt"), "utf8")).toBe("a\nb\n");
  });
});

/*
 * 对照 Codex CLI 的 apply-patch 测试集（codex-rs/apply-patch/tests/suite/tool.rs
 * @ main，2026-11-26 抓取）。挑的是本项目声称支持的子集：多块、重复行、上下文
 * 不匹配、空段、缺失文件，外加三处口径差异。Codex 跑 Rust 二进制，这里跑本项目
 * 真实的 ToolRunner（含落盘与 changes 记录），断言的是磁盘结果而不是中间对象。
 *
 * 刻意不同的三处写进用例名：行尾统一 LF、Add 拒绝覆盖、不支持文件移动。
 * 它们是设计口径，不是漏测。
 */
describe("ToolRunner · 对照 Codex apply-patch 用例", () => {
  it("同一文件的多个 @@ 块按顺序应用（Codex applies_multiple_chunks）", async () => {
    const root = project();
    write(root, "multi.txt", "line1\nline2\nline3\nline4\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: multi.txt\n@@\n-line2\n+changed2\n@@\n-line4\n+changed4\n*** End Patch",
      }),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, "multi.txt"), "utf8")).toBe("line1\nchanged2\nline3\nchanged4\n");
  });

  it("重复行保持补丁给出的顺序（Codex preserves_change_order_with_repeated_lines）", async () => {
    const root = project();
    write(root, "repeated.txt", "a\nb\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: repeated.txt\n@@\n-a\n-b\n+b\n+b\n+a\n*** End Patch",
      }),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, "repeated.txt"), "utf8")).toBe("b\nb\na\n");
  });

  it("上下文找不到时失败且不改文件（Codex reports_missing_context）", async () => {
    const root = project();
    write(root, "modify.txt", "line1\nline2\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: modify.txt\n@@\n-missing\n+changed\n*** End Patch",
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("不会模糊匹配");
    expect(fs.readFileSync(path.join(root, "modify.txt"), "utf8")).toBe("line1\nline2\n");
  });

  it("空补丁与只有上下文行的 Update 段都被拒绝（Codex 两个用例合并）", async () => {
    const root = project();
    const empty = await runner(root).run(call("apply_patch", { patch: "*** Begin Patch\n*** End Patch" }));
    expect(empty.ok).toBe(false);
    expect(empty.reason).toContain("没有任何文件段");

    const noop = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Update File: foo.txt\n*** End Patch" }),
    );
    expect(noop.ok).toBe(false);
    expect(noop.reason).toContain("没有任何改动行");
  });

  it("Delete 不存在的文件失败，不静默成功（Codex rejects_missing_file_delete）", async () => {
    const root = project();
    const res = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Delete File: missing.txt\n*** End Patch" }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("文件不存在");
  });

  it("Add 已存在的文件被拒绝（Codex 走覆盖；本项目不用覆盖冒充新增）", async () => {
    const root = project();
    write(root, "duplicate.txt", "old content\n");
    const res = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Add File: duplicate.txt\n+new content\n*** End Patch" }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("文件已存在，不能用 Add File");
    expect(fs.readFileSync(path.join(root, "duplicate.txt"), "utf8")).toBe("old content\n");
  });

  it("*** Move to: 给明确的不支持理由，而不是「不是合法的补丁行」", async () => {
    const root = project();
    write(root, "old/name.txt", "old content\n");
    const res = await runner(root).run(
      call("apply_patch", {
        patch:
          "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n*** End Patch",
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("暂不支持文件移动");
    expect(fs.readFileSync(path.join(root, "old/name.txt"), "utf8")).toBe("old content\n");
  });

  it("CRLF 输入被规范化为 LF（Codex 保留原行尾；本项目口径是统一 LF）", async () => {
    const root = project();
    write(root, "crlf.txt", "one\r\ntwo\r\n");
    const res = await runner(root).run(
      call("apply_patch", { patch: "*** Begin Patch\n*** Update File: crlf.txt\n@@\n-one\n+uno\n*** End Patch" }),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, "crlf.txt"), "utf8")).toBe("uno\ntwo\n");
  });
});

describe("ToolRunner · 命令与审批", () => {
  it("命令输出超限时结果带 truncatedFrom", async () => {
    const root = project();
    write(root, "big-output.js", 'process.stdout.write("y".repeat(9000));\n');
    const res = await runner(root).run(call("run_command", { command: "node", args: ["big-output.js"] }));
    expect(res.ok).toBe(true);
    expect(res.reason).toBeUndefined();
    expect(res.truncatedFrom).toBeGreaterThan(8000);
  });

  it("命令非零退出 ⇒ ok=false 且理由带退出码", async () => {
    const root = project();
    write(root, "exit3.js", "process.exit(3);\n");
    const res = await runner(root).run(call("run_command", { command: "node", args: ["exit3.js"] }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("退出码 3");
  });

  it("on-request 的 approvalCommands 真的按命令名命中（command 必须进裁决）", async () => {
    const root = project();
    const asked: string[] = [];
    const r = runner(root, {
      approvalPolicy: "on-request",
      approvalCommands: ["node"],
      requestApproval: async (req) => {
        asked.push(req.command ?? "");
        return { granted: true, scope: "once" };
      },
    });
    const res = await r.run(call("run_command", { command: "node", args: ["-v"] }));
    expect(res.ok).toBe(true);
    expect(asked).toEqual(["node"]);
  });

  it("审批请求带上 tool 对应的字段：补丁有 paths，命令有 command/args", async () => {
    const root = project();
    write(root, "a.txt", "x");
    const requests: ChatApprovalRequest[] = [];
    const r = runner(root, {
      approvalPolicy: "untrusted",
      requestApproval: async (req) => {
        requests.push(req);
        return { granted: true, scope: "once" };
      },
    });
    await r.run(call("apply_patch", { patch: "*** Begin Patch\n*** Add File: b.txt\n+x\n*** End Patch" }));
    await r.run(call("run_command", { command: "node", args: ["-v"] }));
    expect(requests[0]?.tool).toBe("apply_patch");
    expect(requests[0]?.paths).toEqual(["b.txt"]);
    expect(requests[0]?.command).toBeUndefined();
    expect(requests[0]?.args).toBeUndefined();
    expect(requests[1]?.tool).toBe("run_command");
    expect(requests[1]?.command).toBe("node");
    expect(requests[1]?.args).toEqual(["-v"]);
    expect(requests[1]?.paths).toBeUndefined();
  });
});

/**
 * 并行写冲突（M4c · P1）。
 *
 * 不走 worktree，所以"两条线程撞同一个文件"只能靠**提示 + 人拍板**。这里守的是
 * 那个闸门本身：撞上了要问、问的时候要带"谁刚动过"的事实、拒绝就不许写、
 * 没有审批通道时按拒绝（fail-closed），以及**自己的写不算冲突** ——
 * 最后一条漏了的话，"补丁打一半接着补"会被自己拦住。
 */
describe("ToolRunner · 并行写冲突（M4c）", () => {
  const patch = (rel: string, text: string): string =>
    ["*** Begin Patch", `*** Add File: ${rel}`, `+${text}`, "*** End Patch"].join("\n");

  it("撞上别的线程刚改的文件：先问一句，理由里带线程与多久之前", async () => {
    const root = project();
    const requests: ChatApprovalRequest[] = [];
    const r = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [{ sessionId: "chat-other", path: "a.txt", ts: Date.now() - 30_000 }],
      requestApproval: async (req) => {
        requests.push(req);
        return { granted: true };
      },
    });
    const res = await r.run(call("apply_patch", { patch: patch("a.txt", "y") }));
    expect(res.ok).toBe(true);
    expect(requests[0]?.requestId).toBe("conflict-t-1");
    expect(requests[0]?.reason).toContain("a.txt");
    expect(requests[0]?.reason).toContain("30 秒前");
    expect(requests[0]?.paths).toEqual(["a.txt"]);
  });

  it("人拒绝 = 不写（盘上还是原内容）", async () => {
    const root = project();
    write(root, "a.txt", "原内容");
    const r = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [{ sessionId: "chat-other", path: "a.txt", ts: Date.now() - 1_000 }],
      requestApproval: async () => ({ granted: false, reason: "等它跑完" }),
    });
    const res = await r.run(call("apply_patch", { patch: patch("a.txt", "新内容") }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("等它跑完");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("原内容");
  });

  it("没有审批通道时按拒绝（保护不能因为没有通道就消失）", async () => {
    const root = project();
    const r = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [{ sessionId: "chat-other", path: "a.txt", ts: Date.now() - 1_000 }],
    });
    const res = await r.run(call("apply_patch", { patch: patch("a.txt", "x") }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("没有审批通道");
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(false);
  });

  it("自己刚改过的不算冲突（补丁接着打是最常见的正常动作）", async () => {
    const root = project();
    let asked = 0;
    const r = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [{ sessionId: "chat-mine", path: "a.txt", ts: Date.now() - 1_000 }],
      requestApproval: async () => {
        asked += 1;
        return { granted: true };
      },
    });
    const res = await r.run(call("apply_patch", { patch: patch("a.txt", "x") }));
    expect(res.ok).toBe(true);
    expect(asked).toBe(0);
  });

  it("窗口外的写不算冲突；没注入 sessionId 时压根不检测", async () => {
    const root = project();
    const stale = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [{ sessionId: "chat-other", path: "a.txt", ts: Date.now() - 10 * 60_000 - 5_000 }],
      requestApproval: async () => ({ granted: false }),
    });
    expect((await stale.run(call("apply_patch", { patch: patch("a.txt", "x") }))).ok).toBe(true);

    // 单线程/CLI 形态：不注入 sessionId —— 把自己的历史当冲突去拦自己是错的。
    const single = runner(root, {
      conflictWrites: () => [{ sessionId: "chat-other", path: "b.txt", ts: Date.now() }],
      requestApproval: async () => ({ granted: false }),
    });
    expect((await single.run(call("apply_patch", { patch: patch("b.txt", "x") }))).ok).toBe(true);
  });

  it("自定义窗口生效：宿主给的窗口比默认短时，稍旧的写就不算并发", async () => {
    const root = project();
    // 5 秒前的写：默认窗口（10 分钟）算冲突，1 秒窗口不算。
    const writes = () => [{ sessionId: "chat-other", path: "a.txt", ts: Date.now() - 5_000 }];
    const wide = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: writes,
      requestApproval: async () => ({ granted: false }),
    });
    expect((await wide.run(call("apply_patch", { patch: patch("a.txt", "x") }))).ok).toBe(false);

    const narrow = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: writes,
      conflictWindowMs: 1_000,
      requestApproval: async () => ({ granted: false }),
    });
    expect((await narrow.run(call("apply_patch", { patch: patch("a.txt", "y") }))).ok).toBe(true);
  });

  it("写成功后回灌台账（别的线程下一步才看得见）", async () => {
    const root = project();
    const recorded: string[] = [];
    const r = runner(root, {
      sessionId: "chat-mine",
      conflictWrites: () => [],
      onWrite: (paths) => recorded.push(...paths),
    });
    await r.run(call("apply_patch", { patch: patch("a.txt", "x") }));
    expect(recorded).toEqual(["a.txt"]);
  });
});

/**
 * read_skill（M6b）。判错的形态全是静默的「技能没生效」：名字查不到、停用被当
 * 不存在、全局技能拿不到、会话开始后文件被删 —— 所以逐条钉住，并且**名字永远
 * 不参与路径拼接**这一条放在最前面：模型给的 name 只在注入表里查。
 */
describe("ToolRunner · read_skill", () => {
  const skill = (over: Partial<Skill> = {}): Skill => ({
    name: "run-verify",
    description: "跑本项目 verify 并解读失败",
    origin: "project",
    path: ".ox/skills/run-verify/SKILL.md",
    bodyChars: 12,
    enabled: true,
    ...over,
  });

  it("项目技能给全文（目录块说有什么，工具就真的给得出）", async () => {
    const root = project();
    write(root, ".ox/skills/run-verify/SKILL.md", "---\nname: run-verify\ndescription: 跑 verify\n---\n第一步跑门禁。\n");
    const res = await runner(root, { skills: [skill()] }).run(call("read_skill", { name: "run-verify" }));
    expect(res.ok).toBe(true);
    expect(res.output).toContain("第一步跑门禁。");
  });

  it("名字不在表里就是「没有这个技能」，并把可用名字列出来 —— 名字不参与路径拼接", async () => {
    const root = project();
    // 模型给的 name 就算长得像路径，也只是拿去表里查 —— 盘上真有这份文件也不给。
    write(root, ".ox/skills/anything/SKILL.md", "正文");
    const res = await runner(root, { skills: [skill()] }).run(call("read_skill", { name: "../../outside" }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("没有这个技能：../../outside");
    expect(res.reason).toContain("run-verify");
    // 没注入表时同样报「没有技能可读」，而不是自己扫盘。
    const noTable = await runner(root).run(call("read_skill", { name: "run-verify" }));
    expect(noTable.ok).toBe(false);
    expect(noTable.reason).toContain("本会话没有可用技能");
  });

  it("停用的技能点名拒绝（停用不等于不存在，理由带上 .disabled）", async () => {
    const root = project();
    write(root, ".ox/skills/paused/SKILL.md", "正文");
    const res = await runner(root, {
      skills: [skill({ name: "paused", path: ".ox/skills/paused/SKILL.md", enabled: false })],
    }).run(call("read_skill", { name: "paused" }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("已停用");
    expect(res.reason).toContain(".disabled");
  });

  it("全局技能以技能目录根为界，一样给得出全文（项目外 ≠ 读不到）", async () => {
    const root = project();
    const globalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ox-skills-global-"));
    roots.push(globalRoot);
    write(globalRoot, "deploy/SKILL.md", "---\nname: deploy\ndescription: 部署\n---\n全局部署流程。\n");
    const res = await runner(root, {
      skills: [skill({ name: "deploy", origin: "global", path: path.join(globalRoot, "deploy", "SKILL.md") })],
      skillGlobalRootAbs: globalRoot,
    }).run(call("read_skill", { name: "deploy" }));
    expect(res.ok).toBe(true);
    expect(res.output).toContain("全局部署流程。");
  });

  it("全局技能根缺席时报「不可用」，而不是把全局技能当不存在", async () => {
    const root = project();
    const res = await runner(root, {
      skills: [skill({ name: "deploy", origin: "global", path: path.join(root, "deploy", "SKILL.md") })],
    }).run(call("read_skill", { name: "deploy" }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("全局技能目录在本会话不可用");
  });

  it("会话开始后技能文件被删：点名「可能被删除」，不装作从来不存在", async () => {
    const root = project();
    // 表里有、盘上没有 —— 目录块刚说过有这个技能。
    const res = await runner(root, { skills: [skill()] }).run(call("read_skill", { name: "run-verify" }));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("技能文件不存在");
    expect(res.reason).toContain("可能被删除");
  });

  it("超限的技能文件拒绝（与 read_file 同一把尺子），话术点名「技能文件」", async () => {
    const root = project();
    write(root, ".ox/skills/big/SKILL.md", "x".repeat(600 * 1024));
    const res = await runner(root, { skills: [skill({ name: "big", path: ".ox/skills/big/SKILL.md" })] }).run(
      call("read_skill", { name: "big" }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/技能文件过大/);
  });

  it("技能文件变成目录（形态检查）：按「不是文件」拒绝", async () => {
    const root = project();
    write(root, ".ox/skills/odd/SKILL.md/inner.txt", "这使 SKILL.md 成为目录");
    const res = await runner(root, { skills: [skill({ name: "odd", path: ".ox/skills/odd/SKILL.md" })] }).run(
      call("read_skill", { name: "odd" }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("不是文件");
  });
});

/**
 * MCP 工具（M7）。
 *
 * 用注入的 executor 把"外部进程"缩成一个函数：这里要钉的是平台侧的四件事 ——
 * 沙箱档位、审批三档、失败话术、输出脱敏/截断。真正的 stdio 进程由
 * `mcp-client.test.ts` 用 fixture server 验证。
 */
describe("ToolRunner · MCP 工具（M7）", () => {
  interface FakeExec extends McpToolExecutor {
    calls: Array<{ server: string; tool: string; args: Record<string, unknown> }>;
    disposed: number;
  }

  function exec(overrides: Partial<McpToolExecutor> = {}): FakeExec {
    const calls: FakeExec["calls"] = [];
    return {
      calls,
      disposed: 0,
      async call(server, tool, args) {
        calls.push({ server, tool, args });
        return overrides.call
          ? await overrides.call(server, tool, args)
          : { ok: true, output: `${server}/${tool}` };
      },
      commandOf(server) {
        return overrides.commandOf ? overrides.commandOf(server) : server === "demo" ? "node" : undefined;
      },
      dispose() {
        this.disposed += 1;
        overrides.dispose?.();
      },
    };
  }

  const mcpCall = (tool = "echo", args: Record<string, unknown> = { text: "hi" }): ToolCall =>
    call(`mcp__demo__${tool}` as ToolCall["name"], args);

  it("read-only 档下直接拒绝，executor 一次都不被调用", async () => {
    const e = exec();
    const r = runner(project(), { mode: "read-only", mcp: e });
    const res = await r.run(mcpCall());
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("read-only");
    expect(e.calls).toEqual([]);
  });

  it("untrusted：审批请求带 mcp 身份与外部进程说明；批准后执行并回传参数", async () => {
    const root = project();
    const requests: ChatApprovalRequest[] = [];
    const e = exec();
    const r = runner(root, {
      mode: "workspace-write",
      approvalPolicy: "untrusted",
      mcp: e,
      requestApproval: async (req) => {
        requests.push(req);
        return { granted: true, scope: "once" };
      },
    });
    const res = await r.run(mcpCall("echo", { text: "你好" }));
    expect(res.ok).toBe(true);
    expect(res.output).toBe("demo/echo");
    expect(requests[0]).toMatchObject({
      tool: "mcp",
      command: "node",
      mcp: { server: "demo", tool: "echo" },
    });
    expect(requests[0]?.reason).toContain("外部进程");
    expect(e.calls).toEqual([{ server: "demo", tool: "echo", args: { text: "你好" } }]);
  });

  it("拒绝理由原样回灌，且不执行", async () => {
    const e = exec();
    const r = runner(project(), {
      approvalPolicy: "untrusted",
      mcp: e,
      requestApproval: async () => ({ granted: false, reason: "这个 server 先别用" }),
    });
    const res = await r.run(mcpCall());
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("这个 server 先别用");
    expect(e.calls).toEqual([]);
  });

  it("「本会话不再问」按 server 的启动命令记账：第二个工具不再打扰", async () => {
    const e = exec();
    let asked = 0;
    const r = runner(project(), {
      approvalPolicy: "untrusted",
      mcp: e,
      requestApproval: async () => {
        asked += 1;
        return { granted: true, scope: "session" };
      },
    });
    expect((await r.run(mcpCall("echo"))).ok).toBe(true);
    expect((await r.run(mcpCall("other"))).ok).toBe(true);
    expect(asked).toBe(1);
  });

  it("on-request 按 approvalCommands 的 basename 命中 MCP server 命令", async () => {
    const e = exec();
    const asked: string[] = [];
    const r = runner(project(), {
      approvalPolicy: "on-request",
      approvalCommands: ["node"],
      mcp: e,
      requestApproval: async (req) => {
        asked.push(req.command ?? "");
        return { granted: true };
      },
    });
    expect((await r.run(mcpCall())).ok).toBe(true);
    expect(asked).toEqual(["node"]);
  });

  it("没有审批通道时 fail-closed", async () => {
    const e = exec();
    const r = runner(project(), { approvalPolicy: "untrusted", mcp: e });
    const res = await r.run(mcpCall());
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("没有审批通道");
    expect(e.calls).toEqual([]);
  });

  it("输出过 redact + truncate：密钥被替换，超长保留尾部并标注原文长度", async () => {
    const root = project();
    const secret = exec({ async call() { return { ok: true, output: "key=sk-abcdefghijklmnopqrstuvwxyz" }; } });
    const redacted = await runner(root, { approvalPolicy: "never", mcp: secret }).run(mcpCall());
    expect(redacted.ok).toBe(true);
    expect(redacted.output).toContain("sk-[REDACTED]");
    expect(redacted.output).not.toContain("abcdefghijklmnopqrstuvwxyz");

    const big = exec({ async call() { return { ok: true, output: "头".repeat(9_000) + "尾结论" }; } });
    const cut = await runner(root, { approvalPolicy: "never", mcp: big }).run(mcpCall());
    expect(cut.ok).toBe(true);
    expect(cut.truncatedFrom).toBe(9_003);
    expect(cut.output).toContain("尾结论");
    expect(cut.output).toContain("已截断");
  });

  it("工具失败把 server 的说明当理由（同样脱敏），不把异常抛给会话", async () => {
    const failing = exec({ async call() { return { ok: false, output: "", reason: "boom token=sk-abcdefghijklmnopqrstuvwxyz" }; } });
    const res = await runner(project(), { approvalPolicy: "never", mcp: failing }).run(mcpCall());
    expect(res.ok).toBe(false);
    expect(res.output).toBe("");
    expect(res.reason).toContain("boom");
    expect(res.reason).not.toContain("abcdefghijklmnopqrstuvwxyz");

    const throwing = exec({ async call() { throw new Error("pipe closed"); } });
    const thrown = await runner(project(), { approvalPolicy: "never", mcp: throwing }).run(mcpCall());
    expect(thrown.ok).toBe(false);
    expect(thrown.reason).toContain("pipe closed");
  });

  it("没有 executor / server 不在清单 / 名字形状不对，各给一条明确理由", async () => {
    const root = project();
    const noExec = await runner(root).run(mcpCall());
    expect(noExec.reason).toContain("没有 MCP 连接器");

    const unknownServer = await runner(root, { mcp: exec(), approvalPolicy: "never" }).run(
      call("mcp__ghost__echo" as ToolCall["name"], {}),
    );
    expect(unknownServer.reason).toContain("不在本会话的清单里");

    const malformed = await runner(root, { mcp: exec(), approvalPolicy: "never" }).run(
      call("mcp____echo" as ToolCall["name"], {}),
    );
    expect(malformed.reason).toContain("MCP 工具名不合法");
  });

  it("会话已中止时不执行（signal 在调用前已落下）", async () => {
    const e = exec();
    const controller = new AbortController();
    controller.abort();
    const res = await runner(project(), { approvalPolicy: "never", mcp: e }).run(mcpCall(), {
      signal: controller.signal,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("已中止");
    expect(e.calls).toEqual([]);
  });

  it("dispose 把收尾转交给 executor（MCP 子进程的唯一持有者）", () => {
    const e = exec();
    const r = runner(project(), { mcp: e });
    r.dispose();
    expect(e.disposed).toBe(1);
  });
});
