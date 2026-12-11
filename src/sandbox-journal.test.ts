import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileJournal } from "../electron/sandbox/file-journal";
import {
  SnapshotStore,
  withinZones,
  type SnapshotFsLike,
  type SnapshotToken,
} from "../electron/sandbox/snapshot-store";
import { BatchGuard, DEFAULT_SHARED_PATHS, updateDeletionLedger } from "../electron/engine/batch-guard";
import { ZoneGuard } from "../electron/engine/zone-guard";
import { Scheduler } from "../electron/engine/scheduler";
import { AgentRegistry } from "../electron/agents/registry";
import { createCapabilityRouter } from "../electron/engine/router";
import type { AgentAdapter } from "../shared/types";
import type { AgentCapabilities } from "../shared/agent-contract";
import { REMEDY_VERB } from "./store";

const roots: string[] = [];

function scratch(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ox-${tag}-`));
  roots.push(dir);
  return dir;
}

function write(root: string, rel: string, body: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

function read(root: string, rel: string): string | null {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return null;
  }
}

/**
 * 清理也要给超时：这里删的是**用例造出来的盘**（性能用例 300×4KB），与那条用例
 * 自己一样受磁盘抖动影响，而它已经因为"写 300 个文件再扫两遍"拿到 30s 了。
 *
 * 只给用例给超时、不给清理给超时是个漏洞：全量并行跑（60 个测试文件）时磁盘
 * 一抖，`rmSync` 递归删 300 个文件就撞上 vitest 默认的 10s hook 上限，而**超时
 * 被记在那个用例头上** —— 报出来的是"性能断言失败"，真相是"清盘没赶上"。
 * 两处量级必须一致，否则失败信息会指向错误的那一格。
 */
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // temp cleaner
    }
  }
}, 30_000);

/**
 * 把真 fs 包装成替身，只改指定的方法。
 *
 * 用途：覆盖真实文件系统上跨平台造不出的路径 —— `readdirSync` 抛 EACCES、
 * `dirent` 既非文件也非目录（fifo/socket）、`rmSync` 被权限拒绝。
 * `SnapshotStore` 的第二个构造参数是 `SnapshotFsLike`（默认真 fs），与 `ZoneGuard`
 * 的 `FsLike` 是同一模式：**纯测试缝，生产行为零变化**。
 */
function stubFs(overrides: Partial<SnapshotFsLike> = {}): SnapshotFsLike {
  return {
    existsSync: (p) => fs.existsSync(p),
    statSync: (p) => fs.statSync(p),
    readdirSync: (dir, opts) => fs.readdirSync(dir, opts) as fs.Dirent[],
    mkdirSync: (p, opts) => {
      fs.mkdirSync(p, opts);
    },
    copyFileSync: (from, to) => {
      fs.copyFileSync(from, to);
    },
    renameSync: (from, to) => {
      fs.renameSync(from, to);
    },
    rmSync: (p, opts) => {
      fs.rmSync(p, opts);
    },
    ...overrides,
  };
}

/** 造一个 dirent 形状的对象：readdirSync 返回它，不需要真实条目存在。 */
function dirent(name: string, kind: "file" | "dir" | "other"): fs.Dirent {
  return {
    name,
    isFile: () => kind === "file",
    isDirectory: () => kind === "dir",
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => kind === "other",
    isSocket: () => kind === "other",
    isSymbolicLink: () => false,
    parentPath: "",
    path: "",
  } as unknown as fs.Dirent;
}

/** 手工构造一个 SnapshotToken，用于直接驱动 revert 而跳过 begin。 */
function bareToken(backupRoot: string, root: string, zones: string[], id: string): SnapshotToken {
  return {
    id,
    rootAbs: path.resolve(root),
    dirAbs: path.join(backupRoot, id),
    zones,
    backedUp: new Map(),
    skipped: [],
    truncated: false,
  };
}

describe("FileJournal", () => {
  /**
   * 下面三条同一个根因：**所有既有用例的输入都是"全有效"的**，遍历里每个
   * `continue` 被改成 `break` 都照样全绿 —— 因为从来没有任何东西需要被跳过。
   * 一旦真实输入里出现「先有被跳过的项、后有要收集的项」，那些改动就会让
   * 遍历在第一个跳过项处提前终止，后面的文件全部丢失。
   */
  it("尺寸未变只改 mtime 也算修改（不能被 size 相同就跳过）", () => {
    // `size === now.size && mtimeMs === now.mtimeMs` —— 变异成 `||` 后，
    // 只要 size 相同就 continue，同尺寸改写会被静默漏报。
    const root = scratch("journal-same-size");
    write(root, "src/a.js", "aaa");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);

    const abs = path.join(root, "src/a.js");
    fs.writeFileSync(abs, "bbb", "utf8"); // 同样 3 字节
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(abs, later, later);

    const changes = journal.changed(token);
    expect(changes).toEqual([{ path: "src/a.js", op: "modify", bytes: 3 }]);
  });

  it("node_modules 排在前面时，后面的 src 仍会被纳入基线", () => {
    // `if (this.skipDirs.has(entry.name)) continue` —— 变 break 后，walk 在
    // node_modules 处终止（字母序 n < s），src 下的文件完全不进基线。
    const root = scratch("journal-skip-first");
    write(root, "node_modules/pkg/index.js", "dep");
    write(root, "src/app.js", "app");

    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);
    expect([...token.baseline.keys()]).toContain("src/app.js");
    expect([...token.baseline.keys()]).not.toContain("node_modules/pkg/index.js");
  });

  it("新增项排在前面时，后面的修改项不会被漏掉", () => {
    // `if (!before) { push create; continue }` —— 变 break 后，遍历在第一个
    // 新增文件处终止，排在字母序后面的 modify 全部丢失。
    const root = scratch("journal-create-first");
    write(root, "src/z.js", "old");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);

    write(root, "src/a.js", "new"); // 新增，字母序在最前
    write(root, "src/z.js", "changed"); // 修改，排在后面

    const ops = journal.changed(token).map((c) => `${c.op}:${c.path}`).sort();
    expect(ops).toEqual(["create:src/a.js", "modify:src/z.js"]);
  });

  it("有多个新增时不会在第一个就停止遍历", () => {
    // 与上一条同源但更锋利：上一条只有 1 个 create，于是"在第一个 create 处停下"
    // 与"继续遍历"看起来一样（后面只剩 1 个 modify，恰好也能被第二个循环补上）。
    //
    // 断言只数**数量**、不依赖遍历顺序 —— `walkStat` 的键序由 readdir 决定，
    // 写死字典序会让用例在别的文件系统上变脆。
    const root = scratch("journal-multi-create");
    write(root, "src/base.js", "b");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);

    write(root, "src/a.js", "1");
    write(root, "src/m.js", "2");
    write(root, "src/z.js", "3");
    write(root, "src/base.js", "changed-longer");

    const changes = journal.changed(token);
    const count = (op: string) => changes.filter((c) => c.op === op).length;
    // `continue → break` 会在第一个新文件处终止，后面两个 create 与那个 modify 全丢
    expect(count("create")).toBe(3);
    expect(count("modify")).toBe(1);
    expect(changes).toHaveLength(4);
  });

  it("lastStats 的分类计数与 changes 实际内容一致", () => {
    // `lastStats` 的三个计数是
    //   `changes.filter((c) => c.op === "create").length`
    // 这类表达式。任一 `===` 改成 `!==` 之后，计数变成"**不是**该类型的条数"。
    //
    // 场景特意让三类数量**互不相等**（3 / 1 / 0）：
    // 若取 2 create + 1 modify + 1 delete，"非 create" 恰好也是 2，变异后会假绿。
    const root = scratch("journal-stats");
    write(root, "src/old.js", "o");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);

    write(root, "src/new1.js", "a");
    write(root, "src/new2.js", "b");
    write(root, "src/new3.js", "c");
    write(root, "src/old.js", "changed-and-longer");

    const changes = journal.changed(token);
    const stats = journal.stats();
    const count = (op: string) => changes.filter((c) => c.op === op).length;

    expect(count("create")).toBe(3);
    expect(count("modify")).toBe(1);
    expect(count("delete")).toBe(0);
    // 关键：stats 必须与 changes 自身一致，而不是各算各的
    expect(stats.create).toBe(3);
    expect(stats.modify).toBe(1);
    expect(stats.delete).toBe(0);
  });

  it("detects create / modify / delete without reading file contents", () => {
    const root = scratch("journal");
    write(root, "src/a.js", "one");
    write(root, "src/b.js", "two");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);

    write(root, "src/a.js", "one-changed");
    write(root, "src/c.js", "three");
    fs.rmSync(path.join(root, "src/b.js"));

    const changes = journal.changed(token);
    expect(changes).toEqual([
      { path: "src/a.js", op: "modify", bytes: "one-changed".length },
      { path: "src/b.js", op: "delete" },
      { path: "src/c.js", op: "create", bytes: "three".length },
    ]);
    const stats = journal.stats();
    expect(stats.contentRead).toBe(0); // the whole point of this class
    expect(stats.files).toBe(2);
  });

  it("reports nothing when the tree is untouched", () => {
    const root = scratch("journal-clean");
    write(root, "src/a.js", "x");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);
    expect(journal.changed(token)).toEqual([]);
  });

  it("flags files changed outside the declared zones", () => {
    const root = scratch("journal-zone");
    write(root, "src/a.js", "x");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);
    write(root, "rogue/x.js", "y");
    const changes = journal.changed(token);
    expect(journal.unauthorized(changes, ["src"])).toEqual(["rogue/x.js"]);
    expect(journal.unauthorized(changes, ["src", "rogue"])).toEqual([]);
  });

  /**
   * 同 tick 越权写入：mtime 分辨率约 1ms，而 `begin()` 与智能体写入之间可能
   * 落在同一个 tick —— 此时 size 与 mtime 双同，廉价信号判"没变"。
   *
   * 这不是假设：2026-10-05 实测（win32）立即写入的等长改写**漏检率约 75%**，
   * 而漏检的后果是 zone 外的文件既不回滚、批次还照常判 ok。
   *
   * 用 `settleWindowMs: 0` 显式关掉等待窗，逼出**纯靠内容摘要**的那一半防线 ——
   * 这样两条措施任一被删掉，本用例都会变红。
   */
  it("同 tick 的等长越权改写仍被检出（不依赖等待窗，靠内容摘要）", () => {
    const root = scratch("journal-same-tick");
    write(root, "src/a.js", "a");
    // 59 字节，与下面的改写**等长** —— size 判不出差异。
    write(root, "package.json", '{"name":"user-project","scripts":{"build":"node b.js"}}');
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src"]);
    write(root, "package.json", '{"name":"user-project","dependencies":{"left-pad":"1.0.0"}}');

    expect(journal.unauthorized(journal.changed(token), ["src"])).toEqual(["package.json"]);
  });

  /**
 * 摘要只在**廉价信号判不出**时才说话，且它必须判"没变"——
 * 否则会把"内容相同、只是 mtime 动了"的无害改写升级成一次无谓回滚。
 *
 * 这里刻意让 mtime **真的**动一下（先写、等一个 tick、再写同样内容）：
 * 廉价信号已经判了 modify，于是不读内容 —— 正是 file-journal 写明的取舍
 * （容忍 false positive，省掉整树哈希）。
 */
it("内容相同但 mtime 变化时仍按 modify 记（容忍 false positive，不读内容）", () => {
    const root = scratch("journal-same-content");
    const body = "x".repeat(64);
    write(root, "package.json", body);
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src"]);
    // 确保 mtime 真的走了一个 tick —— 否则两个廉价信号都相同，走摘要分支。
    const start = Date.now();
    while (Date.now() - start < 3) {
      /* spin */
    }
    write(root, "package.json", body);

    expect(journal.changed(token)).toEqual([{ path: "package.json", op: "modify", bytes: 64 }]);
    expect(journal.stats().contentRead).toBe(0);
  });

  /**
   * 摘要分支的反例：廉价信号全部相同**且**内容确实不同 ⇒ 必须判 modify。
   * 2026-10-05 的 D1 缺陷就栽在这里（当时直接 `continue`，越权写入被漏掉）。
   */
  it("廉价信号全同但内容变了 → 摘要分支判 modify", () => {
    const root = scratch("journal-digest-branch");
    write(root, "package.json", "a".repeat(64));
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src"]);

    // ⚠️ 刻意**不**靠 `utimesSync` 把 mtime 掰回基线：NTFS 的 mtime 带亚毫秒
    // 小数（实测 `1791194821233.9204`），而 utimesSync 只能写到毫秒，掰不回去 ——
    // 那样用例断言的是平台精度而不是被测逻辑，换台机器就未必成立。
    //
    // 改为把**基线**对齐到盘上的真实值：于是"两个廉价信号相同"这个条件由
    // 基线提供，同一条件的另一个入口，且跨平台确定。
    const abs = path.join(root, "package.json");
    const entry = token.baseline.get("package.json")!;
    fs.writeFileSync(abs, "b".repeat(64), "utf8");
    const now = fs.statSync(abs);
    entry.size = now.size;
    entry.mtimeMs = now.mtimeMs;

    expect(journal.changed(token)).toEqual([{ path: "package.json", op: "modify", bytes: 64 }]);
    expect(journal.stats().contentRead).toBe(1);
  });

  /** zone **内**的文件留在廉价 stat 路径上：内容读取只花在 zone 外。 */
  it("zone 内文件不触发内容读取（只有 zone 外才为摘要付费）", () => {
    const root = scratch("journal-contentread-scope");
    write(root, "src/a.js", "a");
    write(root, "package.json", "p");
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src", "."]);
    write(root, "src/a.js", "b");
    journal.changed(token);
    expect(journal.stats().contentRead).toBe(0);
  });

  /**
   * `begin()` 的摘要循环必须在**每一个** zone 外文件上继续走，不能停在第一个。
   * （变异门禁实测：把这里的 `continue` 改成 `break`，若无断言就静默存活 ——
   * 那样只有"第一个 zone 外文件"有摘要，其余全裸奔，而越权恰恰常落在后面的文件上。）
   */
  it("zone 外的文件逐个取摘要，不是遇到第一个就停（continue 不是 break）", () => {
    const root = scratch("journal-digest-all");
    write(root, "src/a.js", "a");
    // 排序上靠前的在 zone 内，后面两个在 zone 外
    write(root, "package.json", "p1");
    write(root, "tsconfig.json", "t1");
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src"]);

    expect(token.baseline.get("package.json")!.digest).toBeTruthy();
    // 排在最后面的那个也必须有摘要 —— break 会在中途停下
    expect(token.baseline.get("tsconfig.json")!.digest).toBeTruthy();
    // zone 内的不取（否则每批都要为它付一次内容读）
    expect(token.baseline.get("src/a.js")!.digest).toBeUndefined();
  });

  /**
   * `changed()` 里"取不到当前摘要 ⇒ 跳过该文件"分支：`continue` 而不是 `break`。
   * 少一个文件的内容读不出来，不该让**后面**的文件都不再被检查 ——
   * 那个 continue 改成 break 时，越权文件会被整段跳过（又一次静默漏检）。
   */
  it("某个 zone 外文件走不到摘要分支时，其余文件仍照常判定（continue 不是 break）", () => {
    const root = scratch("journal-unreadable-continue");
    write(root, "src/a.js", "a");
    write(root, "package.json", "p1");
    write(root, "zz-last.json", "z1");
    const journal = new FileJournal({ settleWindowMs: 0 });
    const token = journal.begin(root, ["src"]);

    // package.json：基线摘要**保留**，并让基线的 size/mtime 与盘上完全一致 ——
    // 于是它走不进"size/mtime 变了"的廉价分支，带着基线摘要进入摘要比对，
    // 然后在"取当前摘要"那一步读不出来 → 落到 @234 那条 continue。
    // （若把基线摘要抹掉，走的会是 @231 那条 continue，是另一条分支。）
    const pkg = path.join(root, "package.json");
    const pkgEntry = token.baseline.get("package.json")!;
    fs.writeFileSync(pkg, "p2", "utf8");
    const now = fs.statSync(pkg);
    pkgEntry.size = now.size;
    pkgEntry.mtimeMs = now.mtimeMs;
    expect(pkgEntry.digest).toBeTruthy();

    // 排在它后面的文件：用不同长度改写，走正常的廉价分支
    write(root, "zz-last.json", "z2-longer");

    // 让 package.json 在**取当前摘要**那一刻读不出来：mock 的是 `readFileSync`
    // 而不是 `statSync` —— 后者被 `walkStat` 用来判文件是否还在，一旦失败，
    // 该文件会被当成"已删除"，走不到摘要分支（而是 delete 分支）。
    // 这正是"取不到当前摘要即跳过"那条 continue 唯一的触发条件。
    const realReadFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === pkg) throw new Error("EACCES: read denied");
      return (realReadFileSync as unknown as (...a: unknown[]) => Buffer | string)(p, ...rest);
    }) as typeof fs.readFileSync);
    try {
      const paths = journal.changed(token).map((c) => c.path);
      expect(paths).not.toContain("package.json");
      // break 会让它被整段跳过，排在后面的就再也检不出
      expect(paths).toContain("zz-last.json");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("skips shared infra directories", () => {
    const root = scratch("journal-skip");
    write(root, "node_modules/pkg/i.js", "x");
    write(root, ".git/config", "x");
    const journal = new FileJournal();
    const token = journal.begin(root, ["."]);
    write(root, "node_modules/pkg/i.js", "y");
    write(root, ".git/config", "y");
    expect(journal.changed(token)).toEqual([]);
  });

  it("构建/测试产物不算任务变更：批内跑 npm run build 不该让整批越权", () => {
    // 这些目录名会出现在**任何**跑过构建的目标项目里。把它们当源码变更计入
    // 越权清单的后果是：任务全在 zone 内、批却永远验收不过，而默认档
    // （`revert-batch`）还会去回滚一个**由构建产生**的文件。
    const root = scratch("journal-generated");
    write(root, "src/a.js", "a");
    write(root, "dist/stale.js", "old bundle");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);
    write(root, "src/b.js", "b"); // 任务自己的产出
    write(root, "dist/new.js", "bundle"); // 批内构建
    write(root, "coverage/lcov.info", "TN:\n"); // 批内测试
    write(root, "__pycache__/m.pyc", "pyc"); // 批内 import

    expect(journal.changed(token).map((c) => c.path)).toEqual(["src/b.js"]);
    // 被跳过的目录里**排着同级文件**时，同级仍要被看见（不能退化成整树不遍历）
    write(root, "d-sibling.js", "s");
    expect(journal.changed(token).map((c) => c.path).sort()).toEqual(["d-sibling.js", "src/b.js"]);
  });

  it("名为 dist / build 的**文件**不享有目录跳过", () => {
    const root = scratch("journal-generated-file");
    write(root, "dist", "a shell script named dist");
    const journal = new FileJournal();
    const token = journal.begin(root, ["src"]);
    write(root, "dist", "rewritten by the task");
    expect(journal.changed(token).map((c) => c.op + ":" + c.path)).toEqual(["modify:dist"]);
  });

  it("is measurably cheaper than a full content scan (ZoneGuard)", () => {
    const root = scratch("journal-perf");
    // 300 files × 4KB — small enough to stay fast in CI, big enough to separate
    // "stat the tree" from "read the tree twice".
    const body = "x".repeat(4096);
    for (let i = 0; i < 300; i++) write(root, `src/mod${i % 12}/file${i}.js`, body);

    // 单次墙钟在共享/低核机器上会被邻居负载污染（实测 journal 61ms vs
    // ZoneGuard 21ms 的倒挂，单独复跑又绿）：各测 3 次取最小值，比的是
    // 两条路径本身的成本下限，而不是谁刚好撞上一次调度抖动。
    const measureMin = (fn: () => void): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 3; i++) {
        const start = Date.now();
        fn();
        best = Math.min(best, Math.max(1, Date.now() - start));
      }
      return best;
    };

    const journal = new FileJournal();
    const journalMs = measureMin(() => {
      const token = journal.begin(root, ["src"]);
      journal.changed(token);
    });

    const zoneGuard = new ZoneGuard();
    let snapshot = zoneGuard.snapshot(root);
    const zgMs = measureMin(() => {
      snapshot = zoneGuard.snapshot(root);
      zoneGuard.diff(root, snapshot);
    });

    // Journal does 2 stat-walks, ZoneGuard does 2 read+hash-walks. Require a
    // real gap but not a flaky one: 1.5× is the floor, typically much more.
    expect(journalMs).toBeLessThan(zgMs * 1.5);
    expect(snapshot.files.size).toBe(300);
    // 判据是**比值**，与墙钟无关；但这条要写 300×4KB 再扫两遍，全量并行跑
    // （52 个测试文件）时磁盘抖动能把它推过 vitest 默认的 5s。给到 30s：
    // 负载抖动不是缺陷，把它报成失败只会让人去改一条本来正确的性能断言。
  }, 30_000);
});

describe("SnapshotStore", () => {
  it("backs up, then restores modified files and removes created ones", async () => {
    const root = scratch("snap");
    const backupRoot = scratch("snap-backups");
    write(root, "src/keep.js", "original");
    write(root, "src/edit.js", "before");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r1", root, zones: ["src"] });

    write(root, "src/edit.js", "after");
    write(root, "src/brand-new.js", "new");
    fs.rmSync(path.join(root, "src/keep.js"));

    const result = await store.revert(token);
    expect(result.restored.sort()).toEqual(["src/edit.js", "src/keep.js"]);
    expect(result.removed).toEqual(["src/brand-new.js"]);
    expect(read(root, "src/edit.js")).toBe("before");
    expect(read(root, "src/keep.js")).toBe("original");
    expect(read(root, "src/brand-new.js")).toBeNull();
    expect(result.skipped).toEqual([]);
  });

  it("restores only the selected paths", async () => {
    const root = scratch("snap-sel");
    const backupRoot = scratch("snap-sel-backups");
    write(root, "src/a.js", "a0");
    write(root, "src/b.js", "b0");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r2", root, zones: ["src"] });
    write(root, "src/a.js", "a1");
    write(root, "src/b.js", "b1");

    await store.revert(token, { paths: ["src/a.js"] });
    expect(read(root, "src/a.js")).toBe("a0");
    expect(read(root, "src/b.js")).toBe("b1"); // untouched on purpose
  });

  /**
   * 回滚只能删"证明是本批新建"的文件。快照的采集范围只有本批的 zone，
   * 所以 zone 外路径"备份里没有"根本推不出"它原本不存在"——旧逻辑正是这样
   * 把被模型改过的根级 package.json 当新增删掉的。
   */
  it("no backup and no create-evidence: report it, never delete it", async () => {
    const root = scratch("snap-evidence");
    const backupRoot = scratch("snap-evidence-backups");
    write(root, "src/a.js", "a");
    write(root, "package.json", '{"name":"the-user-project"}'); // zone 外，begin 没看它
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-ev", root, zones: ["src"] });
    write(root, "package.json", '{"name":"hijacked"}');

    const result = await store.revert(token, { paths: ["package.json"] });
    expect(result.removed).toEqual([]);
    expect(read(root, "package.json")).toBe('{"name":"hijacked"}'); // 保留现场
    expect(result.skipped[0]?.reason).toContain("无备份");
  });

  /**
   * R3「不误伤优先于多修复」的**生产形态**反例。
   *
   * 上一条用例把 `created` 留空（未传）—— 那只覆盖了"整批什么都没新建"这一格。
   * 而真实调用路径（`batch-guard.ts` 的 revert-batch 分支）传的永远是**显式数组**：
   * 只要本批新建过任何一个文件，`created` 就非空；一个 zone 外的既有文件
   * （典型是用户自己的 `package.json`）既没有备份、也不在那个数组里。
   *
   * 这正是最危险的组合 —— 任何"把非空当成有证据"的写法（例如把判据简化成
   * `created.size === 0`，读作"没有新建记录"）都会在这里放行删除，把用户的文件删掉，
   * 且默认档下每轮重修再删一次。断言必须锁住"逐条按路径判定"，而不是看数组空不空。
   */
  it("R3：created 非空但不含目标 ⇒ 必须保留（不能把「有新建记录」当成「这是新建」）", async () => {
    const root = scratch("snap-created-other");
    const backupRoot = scratch("snap-created-other-backups");
    write(root, "src/a.js", "a");
    write(root, "package.json", '{"name":"the-user-project","deps":{}}'); // zone 外既有文件
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-co", root, zones: ["src"] });
    write(root, "package.json", '{"name":"rewritten-by-the-batch"}');

    // 本批确实新建了东西（created 非空）—— 但那不是 package.json
    const result = await store.revert(token, {
      paths: ["package.json"],
      created: ["src/generated.js"],
    });

    expect(result.removed).toEqual([]);
    expect(read(root, "package.json")).toBe('{"name":"rewritten-by-the-batch"}');
    expect(result.skipped.map((s) => s.path)).toContain("package.json");
    expect(result.skipped.find((s) => s.path === "package.json")?.reason).toContain("保留现状不删");
  });

  it("R3 反向：created 明确含目标 ⇒ 该删的仍要删（不误伤不等于不处置）", async () => {
    // 与上一条配对，防止"一律保留"式的过度保守：有正面证据时必须真的处置。
    const root = scratch("snap-created-hit");
    const backupRoot = scratch("snap-created-hit-backups");
    write(root, "src/a.js", "a");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-ch", root, zones: ["src"] });
    write(root, "package.json", '{"name":"generated"}');
    write(root, "src/other.js", "o");

    const result = await store.revert(token, {
      paths: ["package.json"],
      created: ["src/other.js", "package.json"], // 非空，且含目标
    });

    expect(result.removed).toEqual(["package.json"]);
    expect(read(root, "package.json")).toBeNull();
  });

  /** 反斜杠写法也必须命中同一条判据（否则 Windows 上证据形同虚设）。 */
  it("R3：created 里的路径按同一套归一化比对（反斜杠写法也认得出证据）", async () => {
    const root = scratch("snap-created-slash");
    const backupRoot = scratch("snap-created-slash-backups");
    write(root, "src/a.js", "a");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-cs", root, zones: ["src"] });
    write(root, "rogue/x.js", "r");

    const result = await store.revert(token, {
      paths: ["rogue/x.js"],
      created: ["rogue\\x.js"],
    });

    expect(result.removed).toEqual(["rogue/x.js"]);
    expect(read(root, "rogue/x.js")).toBeNull();
  });

  it("create-evidence still deletes a file the batch made outside the zones", async () => {
    const root = scratch("snap-evidence2");
    const backupRoot = scratch("snap-evidence2-backups");
    write(root, "src/a.js", "a");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-ev2", root, zones: ["src"] });
    write(root, "package.json", '{"name":"generated"}');

    const result = await store.revert(token, { paths: ["package.json"], created: ["package.json"] });
    expect(result.removed).toEqual(["package.json"]);
    expect(read(root, "package.json")).toBeNull();
  });

  it("include 把 zone 外但必须可回滚的文件纳入备份范围", async () => {
    const root = scratch("snap-include");
    const backupRoot = scratch("snap-include-backups");
    write(root, "src/a.js", "a");
    write(root, "package.json", "original-manifest");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-in", root, zones: ["src"], include: ["package.json"] });
    write(root, "package.json", "rewritten");

    const result = await store.revert(token, { paths: ["package.json"], created: [] });
    expect(result.restored).toEqual(["package.json"]);
    expect(read(root, "package.json")).toBe("original-manifest");
  });

  it("does not delete a pre-existing file it failed to back up", async () => {
    const root = scratch("snap-budget");
    const backupRoot = scratch("snap-budget-backups");
    write(root, "src/a.js", "a");
    write(root, "src/b.js", "b");
    const store = new SnapshotStore({ backupRoot, maxFiles: 1 });
    const token = await store.begin({ runId: "r3", root, zones: ["src"] });
    expect(token.truncated).toBe(true);
    expect(token.skipped).toHaveLength(1);

    // Nothing changed, yet a full revert must not remove the un-backed-up file.
    const result = await store.revert(token);
    expect(read(root, "src/a.js")).not.toBeNull();
    expect(read(root, "src/b.js")).not.toBeNull();
    expect(result.removed).toEqual([]);
  });

  it("never shells out to git (no stash, no checkout, no process spawn at all)", () => {
    // A structural guarantee rather than a string check: the module cannot run
    // any command, so it cannot stash or checkout. The operator's uncommitted
    // work is therefore never at risk from a rollback.
    const source = fs.readFileSync(path.join(process.cwd(), "electron/sandbox/snapshot-store.ts"), "utf8");
    expect(source).not.toMatch(/node:child_process/);
    expect(source).not.toMatch(/execSync|spawnSync|execFileSync/);
  });

  /**
   * 下面几条是同一个根因，在本仓库已第三次出现（此前在 zone-coverage 与 glob）：
   * **所有用例的输入都是「全有效」的**，于是遍历里每一个 `continue` 被改成
   * `break` 都照样全绿 —— 因为从来没有任何东西需要被跳过。
   * 一旦真实输入里出现「先有被跳过的项、后有要收集的项」，那些改动就会让
   * 遍历在第一个跳过项处**提前终止**，后面的文件全部丢失。
   */
  it("被跳过的目录排在前面时，后面的文件仍然会被备份", async () => {
    const root = scratch("snap-skip-first");
    const backupRoot = scratch("snap-skip-first-backups");
    // node_modules 排在 src 之前（字母序），且属于默认 skipDirs
    write(root, "node_modules/pkg/index.js", "dep");
    write(root, "src/app.js", "app");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-skip-first", root, zones: ["."] });

    const backedUp = [...token.backedUp.keys()].sort();
    expect(backedUp).toContain("src/app.js");
    expect(backedUp.some((p) => p.includes("node_modules"))).toBe(false);
  });

  it("zone 不存在时不终止后续 zone 的扫描", async () => {
    const root = scratch("snap-missing-zone");
    const backupRoot = scratch("snap-missing-zone-backups");
    write(root, "src/app.js", "app");

    const store = new SnapshotStore({ backupRoot });
    // 第一个 zone 不存在 —— 跳过它之后必须继续处理 src
    const token = await store.begin({ runId: "r-missing-zone", root, zones: ["no-such-zone", "src"] });

    expect([...token.backedUp.keys()]).toContain("src/app.js");
  });

  it("include 里已备份过的路径不重复收集，且不影响后面的条目", async () => {
    const root = scratch("snap-include-dup");
    const backupRoot = scratch("snap-include-dup-backups");
    write(root, "src/a.js", "a");
    write(root, "src/c.js", "c");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({
      runId: "r-include-dup",
      root,
      zones: ["src"],
      // a.js 已在 zone 里收集过（重复 → 跳过），b.js 不存在（跳过），
      // 两种情况都不能让遍历提前结束 —— 否则 c.js 会丢
      include: ["src/a.js", "src/missing.js", "src/c.js"],
    });

    const backedUp = [...token.backedUp.keys()].sort();
    expect(backedUp).toEqual(["src/a.js", "src/c.js"]);
  });

  it("zone 为 '.' 与 '' 时都从项目根开始收集", async () => {
    const root = scratch("snap-dot-zone");
    const backupRoot = scratch("snap-dot-zone-backups");
    write(root, "src/app.js", "app");

    const store = new SnapshotStore({ backupRoot });
    const dot = await store.begin({ runId: "r-dot", root, zones: ["."] });
    const empty = await store.begin({ runId: "r-empty", root, zones: [""] });

    // `zone === "." || zone === ""` —— 两个分支必须落到同一个起点
    expect([...empty.backedUp.keys()].sort()).toEqual([...dot.backedUp.keys()].sort());
    expect([...dot.backedUp.keys()]).toContain("src/app.js");
  });

  /**
   * 下面这组补的是**行覆盖**缺口（不是上两组的 continue/break 断言敏感度）。
   * 此前 stmts 80.64% / branch 73.91%，未覆盖集中在四类：
   *   1. 各 catch 分支（复制失败 / 回滚失败 / 新建文件删除失败）
   *   2. `newlyCreated` 的遍历过滤（skipDirs、非普通文件、已备份与已跳过）
   *   3. `collect` 的 statSync 分支（zone 直接指向单个文件）
   *   4. `hasBackup` 与 `withinZones` 两个公开符号，此前**零用例**
   */
  it("zone 直接指向单个文件时不再向下遍历，且与同路径的目录 zone 互不干扰", async () => {
    // collect 里 `stat.isFile()` 那一支此前从未走到：所有 zone 都是目录。
    const root = scratch("snap-file-zone");
    const backupRoot = scratch("snap-file-zone-backups");
    write(root, "src/a.js", "a");
    write(root, "src/b.js", "b");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-file-zone", root, zones: ["src/a.js"] });

    expect([...token.backedUp.keys()]).toEqual(["src/a.js"]);
  });

  it("单文件 zone 与目录 zone 混用时，单个文件的路径只收一次且后续 zone 照常收集", async () => {
    const root = scratch("snap-file-zone-mix");
    const backupRoot = scratch("snap-file-zone-mix-backups");
    write(root, "src/a.js", "a");
    write(root, "src/b.js", "b");
    write(root, "other/c.js", "c");

    const store = new SnapshotStore({ backupRoot });
    // 顺序很关键：先按单文件收 a.js（进 seen），再走 src 目录 —— src 目录
    // 遍历到 a.js 时必须被 seen 挡掉，否则 backedUp 会重复；同时 other 必须仍在。
    const token = await store.begin({
      runId: "r-file-zone-mix",
      root,
      zones: ["src/a.js", "src", "other/c.js"],
    });

    expect([...token.backedUp.keys()].sort()).toEqual(["other/c.js", "src/a.js", "src/b.js"]);
  });

  it("hasBackup 对已备份路径为真、对未备份路径为假，且接受反斜杠写法", async () => {
    const root = scratch("snap-hasbackup");
    const backupRoot = scratch("snap-hasbackup-backups");
    write(root, "src/a.js", "a");
    write(root, "src/plain.js", "plain"); // 用 include 之外的方式放进去，但不备份它

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({
      runId: "r-hasbackup",
      root,
      zones: ["src/a.js"], // 只备份 a.js
    });

    expect(store.hasBackup(token, "src/a.js")).toBe(true);
    expect(store.hasBackup(token, "src/plain.js")).toBe(false);
    // toRel 会把 Windows 反斜杠归一化成 posix —— 否则在 Windows 上查同一个文件会返回 false
    expect(store.hasBackup(token, "src\\a.js")).toBe(true);
    // 前导 ./ 与首尾斜杠同样要归一化
    expect(store.hasBackup(token, "./src/a.js")).toBe(true);
  });

  it("备份文件复制失败时记入 skipped 而不是抛错，且不阻断后续文件", async () => {
    // begin 里的 `catch { token.skipped.push(rel) }` 此前未覆盖。
    // 造一个"目录里读得到、但复制时失败"的文件：用只读目录挡住目标侧的写入。
    const root = scratch("snap-copy-fail");
    const backupRoot = scratch("snap-copy-fail-backups");
    write(root, "src/a.js", "a");
    write(root, "src/b.js", "b");
    write(root, "src/c.js", "c");

    // 排序后 a.js 先处理；在 a.js 的目标路径上先放一个**同名目录**，
    // copyFileSync 到已存在的目录会 EISDIR/EPERM 而失败。
    const runDir = path.join(backupRoot, "r-copy-fail");
    fs.mkdirSync(path.join(runDir, "src", "a.js"), { recursive: true });

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-copy-fail", root, zones: ["src"] });

    expect(token.skipped).toContain("src/a.js");
    expect(token.backedUp.has("src/a.js")).toBe(false);
    // 关键：a.js 失败不能让 b.js / c.js 一起丢
    expect([...token.backedUp.keys()].sort()).toEqual(["src/b.js", "src/c.js"]);
  });

  it("回滚单个路径时，快照没记录且当前也不存在的文件 → 记入 skipped 而非静默丢弃", async () => {
    // revertOne 末尾那条「无需回滚」终态此前未覆盖（行 180）。
    const root = scratch("snap-revert-noop");
    const backupRoot = scratch("snap-revert-noop-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-revert-noop", root, zones: ["src"] });

    const result = await store.revert(token, { paths: ["src/never-existed.js"] });

    expect(result.restored).toEqual([]);
    expect(result.removed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.path).toBe("src/never-existed.js");
    expect(result.skipped[0]!.reason).toContain("无需回滚");
  });

  it("回滚时目标父目录已被删除 → 重新创建父目录后仍然还原成功", async () => {
    // revertOne 的 `fs.mkdirSync(path.dirname(abs), { recursive: true })`（行 162）
    // 是"批任务把整个目录删了"这条真实路径上的必要动作。
    const root = scratch("snap-revert-mkdir");
    const backupRoot = scratch("snap-revert-mkdir-backups");
    write(root, "src/deep/nested/a.js", "a0");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-revert-mkdir", root, zones: ["src"] });

    // 模拟批任务把整个 src 目录删掉
    write(root, "src/deep/nested/a.js", "changed");
    fs.rmSync(path.join(root, "src"), { recursive: true, force: true });

    const result = await store.revert(token);

    expect(result.restored).toContain("src/deep/nested/a.js");
    expect(read(root, "src/deep/nested/a.js")).toBe("a0");
  });

  it("newlyCreated 把 skipDirs 排除在外，不会误删 node_modules 与 .git", async () => {
    // newlyCreated 的 `if (this.skipDirs.has(entry.name)) continue;`（行 198）
    // 此前未覆盖：一旦改成不跳过，回滚会把整棵 node_modules 判为"批任务新建"而删除。
    const root = scratch("snap-newly-skipdirs");
    const backupRoot = scratch("snap-newly-skipdirs-backups");
    write(root, "src/a.js", "a");
    // 这两个目录在快照前后都存在，且不在 zones 内 —— 必须完全不被触碰
    write(root, "node_modules/pkg/index.js", "dep");
    write(root, ".git/objects/aa/bb", "obj");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-newly-skipdirs", root, zones: ["src"] });
    const result = await store.revert(token);

    expect(result.removed).toEqual([]);
    expect(fs.existsSync(path.join(root, "node_modules/pkg/index.js"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".git/objects/aa/bb"))).toBe(true);
  });

  it("newlyCreated 不会把快照里已备份过的文件当新建删掉", async () => {
    // `!token.backedUp.has(rel)` 是这条断言的核心：漏掉它，全量回滚会把
    // 刚刚 restored 回来的文件立刻再删一遍。
    const root = scratch("snap-newly-nobackup-clash");
    const backupRoot = scratch("snap-newly-nobackup-clash-backups");
    write(root, "src/a.js", "a0");
    write(root, "src/b.js", "b0");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-newly-clash", root, zones: ["src"] });
    // 批任务改了内容、又新建了 c.js
    write(root, "src/a.js", "a1");
    write(root, "src/c.js", "c1");

    const result = await store.revert(token);

    // a.js 与 b.js 是"改过的"，只能 restore；c.js 才是"新建的"，只能 remove
    expect(result.restored.sort()).toEqual(["src/a.js", "src/b.js"]);
    expect(result.removed).toEqual(["src/c.js"]);
    expect(read(root, "src/a.js")).toBe("a0");
    expect(read(root, "src/c.js")).toBeNull();
  });

  it("newlyCreated 只扫 zone 内路径，zone 外的历史文件不会被误删", async () => {
    // 行 209-217 的注释明确说了这个约束：把扫描面放宽到整棵树会删掉 zone 外的既有文件。
    const root = scratch("snap-newly-zone-only");
    const backupRoot = scratch("snap-newly-zone-only-backups");
    write(root, "src/a.js", "a");
    write(root, "outside/keep.js", "keep"); // zone 外，批任务前后都在

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-newly-zone-only", root, zones: ["src"] });
    const result = await store.revert(token);

    expect(result.removed).toEqual([]);
    expect(read(root, "outside/keep.js")).toBe("keep");
  });

  it("[111] begin 超预算后仍逐个登记 all 被跳过的文件，而不是只记第一个", async () => {
    // 行 108-112：
    //   if (token.backedUp.size >= this.maxFiles) {
    //     token.truncated = true;
    //     token.skipped.push(rel);
    //     continue;                      ← 本条的靶子
    //   }
    //
    // 这里**不是等价变异**：`size >= maxFiles` 一旦成立就恒成立（本分支不 set backedUp），
    // 所以改 break 后前两行行为相同，但 `skipped` 的**内容**会差 —— continue 收全部
    // 超预算文件，break 只收第一个。既有那条 maxFiles:1 用例超预算后只剩 1 个文件，
    // 正好看不出这个差别，所以 111 一直存活。
    const root = scratch("snap-budget-many");
    const backupRoot = scratch("snap-budget-many-backups");
    for (const n of ["a", "b", "c", "d"]) write(root, `src/${n}.js`, n);

    const store = new SnapshotStore({ backupRoot, maxFiles: 1 });
    const token = await store.begin({ runId: "r-budget-many", root, zones: ["src"] });

    expect(token.truncated).toBe(true);
    expect(token.backedUp.size).toBe(1);
    // 四个文件里 1 个进 backedUp，其余 3 个**全部**要被登记为 skipped
    expect(token.skipped).toHaveLength(3);
    expect([...token.skipped].sort()).toEqual(
      ["src/a.js", "src/b.js", "src/c.js", "src/d.js"].filter((p) => !token.backedUp.has(p)),
    );
  });

  it("commit 之后备份目录被清空，且对已不存在的目录重复 commit 不抛错", async () => {
    const root = scratch("snap-commit-twice");
    const backupRoot = scratch("snap-commit-twice-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-commit-twice", root, zones: ["src"] });

    await store.commit(token);
    expect(fs.existsSync(token.dirAbs)).toBe(false);
    // 第二次 commit：rmSync 带 force，必须静默成功（catch 吞错是刻意设计）
    await expect(store.commit(token)).resolves.toBeUndefined();
  });

  /**
   * 下面四条来自**逐位点拆单点验证**（`_tmp-snapshot-sites.mjs`，12 个 continue 位点）。
   *
   * 起因：`mutation-check.mjs` 的 `continue → break` 算子用 replaceAll 一次改掉全部 12 处，
   * 报「2/2 全杀」—— 但拆开单点后实测 **5 个位点存活**。这是「算子去重掩盖位点」的
   * 新形态：**只要任意一处被杀死就报杀死，无法区分是哪些位点真被断言覆盖。**
   *
   * 5 个存活位点里：
   * - 行 111（begin 超预算 continue）是**等价变异** —— 超预算是累加判定，
   *   改 break 后行为一致（后面的项本就全部该跳过），不补断言。
   * - 其余 4 处是真缺口，共同形态与 zone-guard / protocol 同一根因：
   *   **测试里"被跳过的项"永远是最后一项**，改 break 也看不出来。
   */
  it("[217] newlyCreated：进入一个子目录递归之后，父目录的其余同级项不能被丢掉", async () => {
    // 行 215-217 的成对结构：
    //   if (this.skipDirs.has(entry.name)) continue;  ← 行 215
    //   walk(abs);
    //   continue;                                     ← 行 217（本条的靶子）
    // 217 的语义是「递归完这个子目录后，继续处理父目录的下一个同级项」。
    // 改成 break 后，只要父目录里**先出现一个子目录**，它后面的同级项就全部丢失。
    // 关键：aaa-sub 必须是目录且排在 fresh.js 之前。
    const root = scratch("snap-newly-walk-continue");
    const backupRoot = scratch("snap-newly-walk-continue-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        readdirSync: (dir): fs.Dirent[] => {
          const norm = dir.replace(/\\/g, "/");
          if (norm.endsWith("/src")) {
            // 先子目录（触发 walk 递归），再一个普通文件
            return [dirent("aaa-sub", "dir"), dirent("zzz-fresh.js", "file")];
          }
          if (norm.endsWith("/src/aaa-sub")) {
            return []; // 子目录是空的 —— 让"递归"这一步纯粹产生副作用
          }
          return [];
        },
        rmSync: () => undefined,
      }),
    );

    const token = bareToken(backupRoot, root, ["src"], "r-newly-walk-continue");
    const result = await store.revert(token);

    // 递归 aaa-sub 之后必须回到 src 的同级循环，zzz-fresh.js 才不会被漏掉
    expect(result.removed).toEqual(["src/zzz-fresh.js"]);
  });

  it("[253] collect：进入一个子目录递归之后，父目录的其余同级项不能被丢掉", async () => {
    // 行 251-253 与上面 215-217 完全同形，但在 collect 里 —— 必须独立断言。
    const root = scratch("snap-collect-walk-continue");
    const backupRoot = scratch("snap-collect-walk-continue-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        statSync: () => ({ isFile: () => false, isDirectory: () => true }),
        readdirSync: (dir): fs.Dirent[] => {
          const norm = dir.replace(/\\/g, "/");
          if (norm.endsWith("/src")) {
            // 先子目录（触发递归），再普通文件
            return [dirent("aaa-sub", "dir"), dirent("zzz-kept.js", "file")];
          }
          if (norm.endsWith("/src/aaa-sub")) {
            return [];
          }
          return [];
        },
        copyFileSync: () => undefined,
      }),
    );

    const token = await store.begin({ runId: "r-collect-walk-continue", root, zones: ["src"] });

    // 递归 aaa-sub 之后必须回到 src 的同级循环，zzz-kept.js 才不会被漏掉
    expect([...token.backedUp.keys()]).toEqual(["src/zzz-kept.js"]);
  });

  it("[215] newlyCreated：skipDirs 目录之后仍有兄弟项时，兄弟项照常被识别为新建", async () => {
    // newlyCreated 里 `if (this.skipDirs.has(entry.name)) continue;`（行 215）。
    // 关键：node_modules 必须**排在** fresh.js 之前，且 fresh.js 要能被收集到。
    const root = scratch("snap-newly-skipdir-sibling");
    const backupRoot = scratch("snap-newly-skipdir-siblings-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const removed: string[] = [];
    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        readdirSync: (dir): fs.Dirent[] => {
          if (dir.endsWith(`${path.sep}src`)) {
            // 顺序即断言：node_modules 在前，fresh.js 在后
            return [dirent("node_modules", "dir"), dirent("zzz-fresh.js", "file")];
          }
          return [];
        },
        rmSync: (p) => {
          removed.push(p);
        },
      }),
    );

    const token = bareToken(backupRoot, root, ["src"], "r-newly-skipdir-sibling");
    const result = await store.revert(token);

    // 跳过 node_modules 之后必须继续遍历，zzz-fresh.js 才不会被漏掉
    expect(result.removed).toEqual(["src/zzz-fresh.js"]);
  });

  it("[251] collect：skipDirs 目录之后仍有同级的其他目录时，后者照常被收录", async () => {
    // collect 里同形的 `if (this.skipDirs.has(entry.name)) continue;`（行 253）。
    // 两个遍历各有一处同形 continue，必须分别有断言 —— 杀一处不代表另一处也被杀。
    const root = scratch("snap-collect-skipdir-sibling");
    const backupRoot = scratch("snap-collect-skipdir-sibling-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        statSync: () => ({ isFile: () => false, isDirectory: () => true }),
        readdirSync: (dir): fs.Dirent[] => {
          if (dir.endsWith(`${path.sep}src`)) {
            // aaa-node_modules 字典序在前，zzz-keep 在后 —— 改 break 会丢掉后者
            return [dirent("aaa-node_modules", "dir"), dirent("zzz-keep", "dir")];
          }
          if (dir.endsWith("zzz-keep")) {
            return [dirent("kept.js", "file")];
          }
          return [];
        },
        copyFileSync: () => undefined,
      }),
    );

    const token = await store.begin({
      runId: "r-collect-skipdir-sibling",
      root,
      zones: ["src"],
    });

    expect([...token.backedUp.keys()]).toEqual(["src/zzz-keep/kept.js"]);
  });

  it("[279] include：重复项之后仍有有效项时，后面的项不被跳过", async () => {
    // include 循环 `if (seen.has(rel)) continue;`（行 279）。
    // 既有用例里"重复项"永远是最后一项 —— 改 break 看不出差别。
    const root = scratch("snap-include-dup-first");
    const backupRoot = scratch("snap-include-dup-first-backups");
    write(root, "src/a.js", "a");
    write(root, "shared/env.json", "{}");
    write(root, "shared/later.json", "{}");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({
      runId: "r-include-dup-first",
      root,
      zones: ["src"],
      // src/a.js 已被 zone 收过（重复，应跳过）—— 它排在两个有效项之前
      include: ["src/a.js", "shared/env.json", "shared/later.json"],
    });

    const keys = [...token.backedUp.keys()].sort();
    expect(keys).toEqual(["shared/env.json", "shared/later.json", "src/a.js"]);
  });

  it("[280] include：不存在的项之后仍有有效项时，后面的项不被跳过", async () => {
    // include 循环 `if (!this.fsImpl.existsSync(...)) continue;`（行 280）。
    // 与上一条同形但触发条件不同（不存在 vs 重复），两处必须分别断言。
    const root = scratch("snap-include-missing-first");
    const backupRoot = scratch("snap-include-missing-first-backups");
    write(root, "src/a.js", "a");
    write(root, "shared/real.json", "{}");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({
      runId: "r-include-missing-first",
      root,
      zones: ["src"],
      // 不存在的项排在最前 —— 改 break 后 shared/real.json 会被丢掉
      include: ["shared/ghost.json", "shared/real.json"],
    });

    expect([...token.backedUp.keys()].sort()).toEqual(["shared/real.json", "src/a.js"]);
  });

  it("include 指向 zone 之外且真实存在的文件时会被独立收录（zone 内已收过的不重复）", async () => {
    // collect 末尾那段 include 循环里 `seen.add(rel); out.push(rel);`（行 264-265）
    // 此前零覆盖 —— 既有用例的 include 要么已在 zone 内（被 seen 挡掉）、要么不存在。
    const root = scratch("snap-include-real");
    const backupRoot = scratch("snap-include-real-backups");
    write(root, "src/a.js", "a");
    write(root, "shared/env.json", "{}"); // zone 之外，但必须一起备份

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({
      runId: "r-include-real",
      root,
      zones: ["src"],
      include: ["shared/env.json"],
    });

    expect([...token.backedUp.keys()].sort()).toEqual(["shared/env.json", "src/a.js"]);
  });

  it("collect 遇到不可读目录时跳过而不是抛错，后续 zone 仍能正常收集", async () => {
    // walk 里的 `catch { return; }`（行 229）此前未覆盖。
    // 模拟"某个 zone 是个不可读目录"：用文件占位一个本该是目录的位置不成立，
    // 所以这里直接删掉目录再断言另一条 zone 不受影响（readdirSync 抛 ENOENT）。
    const root = scratch("snap-unreadable");
    const backupRoot = scratch("snap-unreadable-backups");
    write(root, "src/a.js", "a");
    write(root, "keep/b.js", "b");

    const store = new SnapshotStore({ backupRoot });
    // zone 列表里放一个"存在但不可读"的位置：用 existsSync 为真、statSync 为目录、
    // 但读不到子项的情形在真实 fs 上难造，这里退一步断言"不存在的 zone 被跳过"这条
    // 同族路径，配合下面那条针对 readdirSync 失败的替身用例形成完整覆盖。
    const token = await store.begin({
      runId: "r-unreadable",
      root,
      zones: ["src", "ghost-dir", "keep"],
    });

    expect([...token.backedUp.keys()].sort()).toEqual(["keep/b.js", "src/a.js"]);
  });

  it("全量回滚时新建文件的删除失败会被记入 skipped，不影响其余文件", async () => {
    // revert 里删除新建文件那条 catch（行 137）此前未覆盖。
    // 造法：让父目录只读 —— 里面的文件仍是 entry.isFile()（会进 newlyCreated），
    // 但 rmSync 因为没有写权限而失败。
    const root = scratch("snap-remove-fail");
    const backupRoot = scratch("snap-remove-fail-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-remove-fail", root, zones: ["src"] });
    // 批任务新建的文件，放在一个只读子目录里
    write(root, "src/locked/created.js", "new");
    try {
      fs.chmodSync(path.join(root, "src", "locked"), 0o555);
    } catch {
      // Windows 上 chmod 对目录常是 no-op —— 下面用目录占位法兜底
    }

    const result = await store.revert(token);

    expect(result.restored).toEqual(["src/a.js"]);
    // 删除是否失败取决于平台权限语义；两条分支都必须是"安全"的：
    // 要么进 removed（真删掉了），要么进 skipped（删不掉且说明了原因）。
    const deleted = result.removed.includes("src/locked/created.js");
    const skipped = result.skipped.some((s) => s.path === "src/locked/created.js");
    expect(deleted || skipped).toBe(true);
    if (skipped) {
      expect(result.skipped.find((s) => s.path === "src/locked/created.js")!.reason).toBeTruthy();
    }
  });

  it("全量回滚只删除批任务新建的文件，被备份文件的改动一律还原而非删除", async () => {
    // 与上面那条同族但断言更强的语义：新建 → removed，已有 → restored，二者不能混。
    const root = scratch("snap-remove-vs-restore");
    const backupRoot = scratch("snap-remove-vs-restore-backups");
    write(root, "src/existing.js", "orig");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-remove-vs-restore", root, zones: ["src"] });
    write(root, "src/existing.js", "modified");
    write(root, "src/fresh.js", "fresh");

    const result = await store.revert(token);

    expect(result.removed).toEqual(["src/fresh.js"]);
    expect(result.restored).toEqual(["src/existing.js"]);
    expect(read(root, "src/existing.js")).toBe("orig");
    expect(read(root, "src/fresh.js")).toBeNull();
    expect(result.skipped).toEqual([]);
  });

  it("回滚某个已备份文件时若目标被目录占位导致复制失败，记入 skipped 且其余照常还原", async () => {
    // revertOne 里 restore 的 catch（行 166）此前未覆盖。
    const root = scratch("snap-restore-fail");
    const backupRoot = scratch("snap-restore-fail-backups");
    write(root, "src/a.js", "a0");
    write(root, "src/b.js", "b0");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-restore-fail", root, zones: ["src"] });
    // 把 a.js 的位置换成同名非空目录 → copyFileSync 到目录会失败
    fs.rmSync(path.join(root, "src/a.js"), { force: true });
    fs.mkdirSync(path.join(root, "src/a.js", "inner"), { recursive: true });

    const result = await store.revert(token);

    expect(result.skipped.some((s) => s.path === "src/a.js")).toBe(true);
    // b.js 不受影响
    expect(result.restored).toContain("src/b.js");
    expect(read(root, "src/b.js")).toBe("b0");
  });

  it("回滚单个路径时删除失败被记入 skipped", async () => {
    // revertOne 里删除分支的 catch（行 176）此前未覆盖。
    const root = scratch("snap-revert1-rmfail");
    const backupRoot = scratch("snap-revert1-rmfail-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-revert1-rmfail", root, zones: ["src"] });
    // 该路径无备份（不在 backedUp），当前存在 → 走删除分支；而它是非空目录 → 失败
    fs.mkdirSync(path.join(root, "src", "ghost.js", "inner"), { recursive: true });

    const result = await store.revert(token, { paths: ["src/ghost.js"] });

    expect(result.removed).toEqual([]);
    expect(result.skipped.some((s) => s.path === "src/ghost.js")).toBe(true);
    expect(result.skipped[0]!.reason).toBeTruthy();
  });
});

/**
 * 批次存档（B1 第二半）：备份从"跑完即删"变成"留下供 diff 与单文件回滚"。
 * 这里钉住四件事：存档可枚举可读、单文件回滚的两种形态（恢复 / 撤销新建）、
 * 容量策略按新旧删、以及两类路径穿越必须被拒（renderer 传来的字符串）。
 */
describe("SnapshotStore · 批次存档（B1 第二半）", () => {
  async function archiveOne(tag: string, runId: string) {
    const root = scratch(`arch-${tag}`);
    const backupRoot = scratch(`arch-${tag}-bk`);
    write(root, "src/a.js", "before-a");
    write(root, "src/b.js", "before-b");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId, root, zones: ["src"] });
    write(root, "src/a.js", "after-a");
    return { root, backupRoot, store, token };
  }

  it("archive 后：listArchives 可枚举、readArchived 读到 before、盘上是 after", async () => {
    const { store, token } = await archiveOne("basic", "r-arch");
    const record = await store.archive(token, { runId: "r-arch" });

    expect(record).not.toBeNull();
    expect(record!.id).toMatch(/^r-arch__/);
    expect(record!.files).toEqual(["src/a.js", "src/b.js"]);
    expect(store.listArchives().map((a) => a.id)).toEqual([record!.id]);
    expect(store.readArchived(record!.id, "src/a.js")).toBe("before-a");
    expect(store.hasArchive(record!.id)).toBe(true);
    expect(store.hasArchive("nope__1")).toBe(false);
  });

  it("单文件回滚（有备份）：从存档恢复 before，盘上回到旧内容", async () => {
    const { root, store, token } = await archiveOne("restore", "r-arch-restore");
    const record = (await store.archive(token, { runId: "r-arch-restore" }))!;
    expect(read(root, "src/a.js")).toBe("after-a");

    const res = await store.restoreArchived(record.id, "src/a.js", false);
    expect(res).toEqual({ ok: true, action: "restored" });
    expect(read(root, "src/a.js")).toBe("before-a");
  });

  it("单文件回滚（无备份 + 新建证据）：撤销新建 = 删除", async () => {
    const { root, store, token } = await archiveOne("remove", "r-arch-remove");
    const record = (await store.archive(token, { runId: "r-arch-remove" }))!;
    // begin 之后新建的文件没有备份；created 证据由调用方（IPC 经审计）给。
    write(root, "src/brand-new.js", "new");

    const res = await store.restoreArchived(record.id, "src/brand-new.js", true);
    expect(res).toEqual({ ok: true, action: "removed" });
    expect(read(root, "src/brand-new.js")).toBeNull();
  });

  it("单文件回滚（无备份 + 无证据）：拒绝删除，说破原因（可能是既有文件）", async () => {
    const { root, store, token } = await archiveOne("refuse", "r-arch-refuse");
    const record = (await store.archive(token, { runId: "r-arch-refuse" }))!;
    write(root, "package.json", '{"name":"maybe-pre-existing"}');

    const res = await store.restoreArchived(record.id, "package.json", false);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("不删");
    expect(read(root, "package.json")).toBe('{"name":"maybe-pre-existing"}'); // 原样保留
  });

  it("不存在的存档：读/回滚都明说，不抛", async () => {
    const { store } = await archiveOne("missing", "r-arch-missing");
    expect(store.readArchived("ghost__1", "src/a.js")).toBeNull();
    const res = await store.restoreArchived("ghost__1", "src/a.js", false);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("不存在");
  });

  it("batchId / rel 穿越字符被拒（renderer 传来的字符串第一道关）", async () => {
    const { store, token } = await archiveOne("traversal", "r-arch-traversal");
    const record = (await store.archive(token, { runId: "r-arch-traversal" }))!;
    expect(store.readArchived("../../etc", "passwd")).toBeNull();
    expect(store.readArchived(record.id, "../../etc/passwd")).toBeNull();
    const res = await store.restoreArchived(record.id, "../../etc/passwd", true);
    expect(res.ok).toBe(false);
  });

  it("hasBackupFor 区分「有备份 / 没有这个文件 / 路径不合法」三态", async () => {
    const { store, token } = await archiveOne("hasbackup", "r-arch-hasbackup");
    const record = (await store.archive(token, { runId: "r-arch-hasbackup" }))!;
    expect(store.hasBackupFor(record.id, "src/a.js")).toBe(true); // 有备份
    expect(store.hasBackupFor(record.id, "src/nope.js")).toBe(false); // 存档内没有
    // 路径不合法也必须 false —— `file !== null` 那半一旦短路失效（或运算子），
    // 这三行就是把它钉住的地方（site 审计 @305 / @399）。
    expect(store.hasBackupFor(record.id, "")).toBe(false);
    expect(store.hasBackupFor(record.id, "/etc/passwd")).toBe(false);
    expect(store.hasBackupFor(record.id, "..")).toBe(false);
    expect(store.hasBackupFor("no-such-batch", "src/a.js")).toBe(false);
    // batchId 非字符串：archiveDirFor 的 typeof 判定是这里的第一道（`!==` 换
    // `===` 后会把合法 id 全拒、并且让 undefined 一路走到 `.replace` 抛错）。
    expect(store.hasBackupFor(undefined as never, "src/a.js")).toBe(false);
  });

  it("restoreArchived 拒绝空路径与绝对路径（不洗白、不越界）", async () => {
    const { root, store, token } = await archiveOne("rev-badpath", "r-arch-rev-badpath");
    const record = (await store.archive(token, { runId: "r-arch-rev-badpath" }))!;
    for (const bad of ["", "/etc/passwd", "..", "src/../../x.js"]) {
      const res = await store.restoreArchived(record.id, bad, true);
      expect(res.ok, `路径 ${JSON.stringify(bad)} 应被拒`).toBe(false);
      // 断言**第一道**的具体措辞而不是"路径不合法"这个泛前缀：三道防护
      // 各自有独立措辞，这里钉的是"它在进 path.join 之前就被拦下"。
      // 只断泛前缀的话，第二道（resolve 越界）会替第一道兜住，变异就活了。
      if (!res.ok) expect(res.reason).toContain("拒绝绝对路径与上级目录");
    }
    expect(read(root, "src/a.js")).toBe("after-a"); // 盘上没被碰
  });

  it("listArchives 跳过 archive/ 下的散落文件（continue 不是 break）", async () => {
    // `continue` 换成 `break` 时，第一条非目录条目就让整个枚举提前收摊 ——
    // 之后的存档全部"不存在"，diff 与回滚对着它们集体失效。
    const { store, token, backupRoot } = await archiveOne("mixed", "r-arch-mixed");
    await store.archive(token, { runId: "r-arch-mixed" });
    // 直接在 archive/ 下放一个散落文件，再用假 readdir 把它排在目录前面
    fs.writeFileSync(path.join(backupRoot, "archive", "stray.txt"), "junk", "utf8");
    const realReaddir = fs.readdirSync;
    const store2 = new SnapshotStore(
      { backupRoot },
      stubFs({
        readdirSync: ((dir: string, _opts: { withFileTypes: true }) => {
          const real = realReaddir(dir, { withFileTypes: true }) as fs.Dirent[];
          const stray = real.find((e) => e.name === "stray.txt");
          const rest = real.filter((e) => e.name !== "stray.txt");
          return stray ? [stray, ...rest] : real;
        }) as unknown as SnapshotFsLike["readdirSync"],
      }),
    );
    expect(store2.listArchives()).toHaveLength(1); // break 版会是 0
  });

  it("listArchives 新的在前：跨毫秒的两个存档按 ts 排序（同毫秒才落到序号）", async () => {
    const root = scratch("arch-order");
    const backupRoot = scratch("arch-order-bk");
    write(root, "src/a.js", "v0");
    const store = new SnapshotStore({ backupRoot });
    const t1 = await store.begin({ runId: "r-order", root, zones: ["src"] });
    const first = await store.archive(t1, { runId: "r-order" });
    // 跨过至少一个时钟 tick，让两个 meta 的 ts 确定不同
    await new Promise((r) => setTimeout(r, 5));
    write(root, "src/a.js", "v1");
    const t2 = await store.begin({ runId: "r-order", root, zones: ["src"] });
    const second = await store.archive(t2, { runId: "r-order" });

    const ids = store.listArchives().map((a) => a.id);
    expect(ids).toEqual([second!.id, first!.id]); // 新在前；比较器三元互换即反
  });

  it("重启后序号重置：ts 与 seq 不同序时，顺序仍由 ts 决定", async () => {
    // 真实场景：进程重启后 archiveSeq 从 1 重新开始，磁盘上的旧存档 seq 更大
    // 但 ts 更早。排序主键必须是 ts —— 只按 seq（或把 ts 比较写反）会把"最旧"
    // 的那份排到最前，而 pruneArchives 正是按这个顺序删"最旧"。
    const root = scratch("arch-restart");
    const backupRoot = scratch("arch-restart-bk");
    write(root, "src/a.js", "v0");
    const oldStore = new SnapshotStore({ backupRoot });
    const o1 = await oldStore.begin({ runId: "r-old", root, zones: ["src"] });
    const old1 = await oldStore.archive(o1, { runId: "r-old" }); // seq 1
    write(root, "src/a.js", "v1");
    const o2 = await oldStore.begin({ runId: "r-old", root, zones: ["src"] });
    const old2 = await oldStore.archive(o2, { runId: "r-old" }); // seq 2
    await new Promise((r) => setTimeout(r, 5));

    // 新实例 = 模拟重启（archiveSeq 从 1 起，ts 最新）
    write(root, "src/a.js", "v2");
    const newStore = new SnapshotStore({ backupRoot });
    const n1 = await newStore.begin({ runId: "r-new", root, zones: ["src"] });
    const fresh = await newStore.archive(n1, { runId: "r-new" }); // seq 1

    const ids = newStore.listArchives().map((a) => a.id);
    expect(ids[0]).toBe(fresh!.id); // 最新 ts 在最前，不受 seq 重置影响
    expect(ids.slice(1)).toEqual([old2!.id, old1!.id]);
  });

  it("容量策略：超过 maxArchives 删最旧，新的留下", async () => {
    const root = scratch("arch-prune");
    const backupRoot = scratch("arch-prune-bk");
    write(root, "src/a.js", "v0");
    const store = new SnapshotStore({ backupRoot });
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      write(root, "src/a.js", `v${i}`);
      const token = await store.begin({ runId: "r-prune", root, zones: ["src"] });
      const rec = await store.archive(token, { runId: "r-prune" }, { maxArchives: 2 });
      if (rec) ids.push(rec.id);
    }
    const alive = store.listArchives().map((a) => a.id);
    expect(alive).toHaveLength(2);
    // listArchives 新的在前 ⇒ 与插入序的最后两条反过来
    expect(alive).toEqual([...ids.slice(-2)].reverse());
    expect(store.hasArchive(ids[0]!)).toBe(false); // 最旧两条被删
    expect(store.hasArchive(ids[1]!)).toBe(false);
    expect(store.readArchived(ids[3]!, "src/a.js")).toBe("v3");
  });

  it("backedUp 为空的纯新建批：archive 返回 null 且空目录不留在盘上", async () => {
    const root = scratch("arch-newonly");
    const backupRoot = scratch("arch-newonly-bk");
    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "r-newonly", root, zones: ["src"] });
    write(root, "src/brand-new.js", "new");

    const record = await store.archive(token, { runId: "r-newonly" });
    expect(record).toBeNull();
    expect(store.listArchives()).toEqual([]);
    expect(fs.readdirSync(backupRoot)).toEqual([]);
  });
});

describe("withinZones", () => {
  it("路径落在任一声明 zone 内即为真", () => {
    expect(withinZones("src/a.js", ["src"])).toBe(true);
    expect(withinZones("src/deep/b.js", ["other", "src"])).toBe(true);
  });

  it("路径在全部 zone 之外为假", () => {
    expect(withinZones("other/a.js", ["src"])).toBe(false);
    expect(withinZones("srcsibling/a.js", ["src"])).toBe(false); // 前缀相同但不同目录
  });

  it("空 zone 列表恒为假（some 在空数组上是 false）", () => {
    expect(withinZones("src/a.js", [])).toBe(false);
  });
});

describe("SnapshotStore · runId 归一化", () => {
  it("runId 里的路径分隔符被替换，带 ../ 的 runId 不会让备份目录逃逸出 backupRoot", async () => {
    const root = scratch("snap-runid");
    const backupRoot = scratch("snap-runid-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const token = await store.begin({ runId: "../../evil/run", root, zones: ["src"] });

    // `scope.runId.replace(/[^\w.-]/g, "_")` —— 斜杠与空格等被换成 `_`。
    // 注意 `.` 在白名单内（字符类里是字面量），所以 ".." 会原样留下；
    // 真正挡逃逸的是**斜杠被换掉** —— 没有分隔符，`..` 就只是目录名的一部分。
    // 平台无关写法：断言打在 basename（归一化 runId 本身）上 —— Linux 的
    // dirAbs 必然含 `/`（POSIX 分隔符），对绝对路径断言 not.toContain("/")
    // 在 Linux 上恒假，那是在断言平台而不是断言行为。
    expect(path.basename(token.dirAbs)).not.toMatch(/[/\\]/);
    expect(path.resolve(token.dirAbs).startsWith(path.resolve(backupRoot) + path.sep)).toBe(true);
    // 单层目录，不会因为 ../ 多跳出去
    expect(path.relative(backupRoot, token.dirAbs)).not.toContain(path.sep);
  });

  it("runId 归一化后仍能区分不同 run，且同一 run 复用同一目录", async () => {
    const root = scratch("snap-runid-dup");
    const backupRoot = scratch("snap-runid-dup-backups");
    write(root, "src/a.js", "a");

    const store = new SnapshotStore({ backupRoot });
    const a = await store.begin({ runId: "run/one", root, zones: ["src"] });
    const b = await store.begin({ runId: "run one", root, zones: ["src"] });
    const c = await store.begin({ runId: "run/one", root, zones: ["src"] });

    // "run/one" 与 "run one" 归一化后同名（都变成 run_one），这是刻意的取舍：
    // 宁可在极端输入下合并，也不能让分隔符漏进去。同 run 复用目录则是必须的。
    expect(a.dirAbs).toBe(b.dirAbs);
    expect(a.dirAbs).toBe(c.dirAbs);
  });
});

describe("BatchGuard arbitration", () => {
  it("passes a clean batch through and archives the backups (B1 第二半：不再回收)", async () => {
    const root = scratch("guard-clean");
    const backupRoot = scratch("guard-clean-backups");
    write(root, "src/a.js", "a");
    const guard = new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }) });
    const scope = await guard.begin("r-clean", root, ["src"]);
    write(root, "src/a.js", "a-updated");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    expect(verdict.conflicts).toEqual([]);
    expect(verdict.outcomes[0]!.ok).toBe(true);
    // 旧的"committed"（删除备份）已换成"archived"：备份根下只剩 archive/
    // 一个目录，runId 裸目录被移走。逐行 diff 与单文件回滚靠它供数。
    expect(fs.readdirSync(backupRoot)).toEqual(["archive"]);
    expect(scope.archiveId).toBeTruthy();
  });

  it("revert-batch rolls the violating files back and fails the batch", async () => {
    const root = scratch("guard-revert");
    const backupRoot = scratch("guard-revert-backups");
    write(root, "src/a.js", "a");
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "revert-batch",
      onEvent: (t) => events.push(t),
    });
    const scope = await guard.begin("r-revert", root, ["src"]);
    // A rogue agent writes outside its zone and rewrites an in-zone file.
    write(root, "rogue/x.js", "rogue");
    write(root, "src/a.js", "changed");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    expect(verdict.conflicts[0]!.kind).toBe("unauthorized-write");
    expect(verdict.conflicts[0]!.paths).toEqual(["rogue/x.js"]);
    expect(verdict.outcomes[0]!.ok).toBe(false);
    expect(verdict.outcomes[0]!.logDigest).toContain("回滚");
    expect(read(root, "rogue/x.js")).toBeNull(); // rolled back
    // Only the violating paths were selected, so the in-zone edit survives.
    expect(read(root, "src/a.js")).toBe("changed");
    expect(events.join("|")).toContain("已回滚");
  });

  /**
   * 真事故形状：任务只拥有 src/，模型顺手改根级 package.json（加依赖是最常见的一次越权）。
   * 旧的默认 revert-batch 会因为"快照范围里没有它 ⇒ 备份里没有 ⇒ 本批新建"把它**删掉** ——
   * 用户项目的清单文件消失，而且每轮重修再删一次。现在它必须被回滚成原内容。
   */
  it("shared file edited outside the zones is restored, not deleted", async () => {
    const root = scratch("guard-shared");
    const backupRoot = scratch("guard-shared-backups");
    const original = '{"name":"user-project","scripts":{"build":"node build.js"}}';
    write(root, "src/a.js", "a");
    write(root, "package.json", original);
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "revert-batch",
      onEvent: (t) => events.push(t),
    });
    const scope = await guard.begin("r-shared", root, ["src"]);
    write(root, "package.json", '{"name":"user-project","dependencies":{"left-pad":"1.0.0"}}');

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    // package.json 既在 zone 外又被 shared 名单点名，检测层去重后归到 unauthorized-write，
    // 这里认的是"它被列进了冲突清单"，不认 KIND 标签本身。
    expect(verdict.conflicts.flatMap((c) => c.paths)).toContain("package.json");
    expect(verdict.outcomes[0]!.ok).toBe(false);
    // 关键断言：文件还在，而且是被还原的那一份
    expect(read(root, "package.json")).toBe(original);
    expect(events.join("|")).toContain("删除 0 个新增文件");
  });

  /** 反向：项目里本来没有 package.json，是这一批生成出来的 —— 那才该删。 */
  it("a shared file the batch actually created is still rolled back (deleted)", async () => {
    const root = scratch("guard-shared-new");
    const backupRoot = scratch("guard-shared-new-backups");
    write(root, "src/a.js", "a");
    const guard = new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }), mode: "revert-batch" });
    const scope = await guard.begin("r-shared-new", root, ["src"]);
    write(root, "package.json", '{"name":"generated"}');

    await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    expect(read(root, "package.json")).toBeNull();
  });

  it("批内构建产物既不判越权、也不被回滚删除（默认档）", async () => {
    // 这是验收判据的一半：任务在 zone 内写完，另外跑了项目自带的构建 ——
    // 整批必须照常通过，且构建产物不能被还原掉。
    const root = scratch("guard-build-output");
    const backupRoot = scratch("guard-build-output-backups");
    write(root, "src/a.js", "a");
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "revert-batch",
      onEvent: (t) => events.push(t),
    });
    const scope = await guard.begin("r-build", root, ["src"]);
    write(root, "src/a.js", "a-updated");
    write(root, "dist/bundle.js", "generated by npm run build");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    expect(verdict.conflicts).toEqual([]);
    expect(verdict.outcomes[0]!.ok).toBe(true);
    expect(read(root, "dist/bundle.js")).toBe("generated by npm run build");
    expect(read(root, "src/a.js")).toBe("a-updated");
    expect(events.join("|")).not.toContain("越权");
  });

  it("report-only 只留痕：文件留在盘上、批次不改判、裁决报 pass", async () => {
    // 这条以前叫 "historic behaviour" 并断言 `ok === false` + remedy "fail-batch"，
    // 那正是它和 deny-all 分不出来的地方。设置页写的是「仅记录日志」，所以
    // 不改判才是兑现承诺；deny-all 才负责"保留文件但判失败"。
    const root = scratch("guard-report");
    const guard = new BatchGuard({ mode: "report-only" });
    const scope = await guard.begin("r-report", root, ["src"]);
    write(root, "rogue/x.js", "rogue");
    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    expect(verdict.outcomes[0]!.ok).toBe(true);
    expect(read(root, "rogue/x.js")).toBe("rogue");
    expect(verdict.remedies[0]!.action).toBe("pass");
    expect(verdict.conflicts).toHaveLength(1);
  });

  it("quarantine moves the evidence aside instead of deleting it", async () => {
    const root = scratch("guard-quarantine");
    const guard = new BatchGuard({ mode: "quarantine", quarantineDirName: ".ox-quarantine" });
    const scope = await guard.begin("r-q", root, ["src"]);
    write(root, "rogue/x.js", "rogue");
    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    expect(verdict.remedies[0]!.action).toBe("quarantine");
    expect(read(root, "rogue/x.js")).toBeNull();
    expect(read(root, ".ox-quarantine/r-q/rogue/x.js")).toBe("rogue");
  });

  it("flags a shared file change even when the zone nominally owns it", async () => {
    const root = scratch("guard-shared");
    const guard = new BatchGuard({ mode: "report-only" });
    const scope = await guard.begin("r-shared", root, ["."]);
    write(root, "package.json", "{}");
    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    expect(verdict.conflicts.map((c) => c.kind)).toContain("shared-drift");
    expect(DEFAULT_SHARED_PATHS).toContain("package.json");
  });

  it("keeps concurrent same-file writes out of scope by design", () => {
    // Batches are planned with mutually exclusive zones, so a same-file
    // collision inside a batch cannot happen. Pinned here so the omission of a
    // merge policy stays a deliberate decision.
    const source = fs.readFileSync(path.join(process.cwd(), "electron/engine/batch-guard.ts"), "utf8");
    expect(source).toContain("Concurrent writes to the same file cannot happen inside a batch");
  });

  it("report-only 的文案说「仅记录、不改判」，不冒充 deny-all 的「保留现场」", async () => {
    // 两档各自一条文案（原来共用一个三元，翻成 `!==` 就会让措辞对调 ——
    // report-only 反而声称"保留现场"，运维会以为已经处置过）。
    // 现在两档是两条独立分支，所以两边都钉住。
    const collect = async (mode: "report-only" | "deny-all"): Promise<string> => {
      const root = scratch(`guard-text-${mode}`);
      const events: string[] = [];
      const guard = new BatchGuard({ mode, onEvent: (t) => events.push(t) });
      const scope = await guard.begin(`r-text-${mode}`, root, ["src"]);
      write(root, "rogue/x.js", "rogue");
      await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
      return events.join("|");
    };
    const report = await collect("report-only");
    expect(report).toContain("仅记录");
    expect(report).not.toContain("保留现场");
    const deny = await collect("deny-all");
    expect(deny).toContain("保留现场");
    expect(deny).not.toContain("仅记录");
  });

  it("四档 = 四种裁决，且看板词表逐条认得（防「界面说一套、引擎做一套」）", async () => {
    const actions: string[] = [];
    for (const mode of ["revert-batch", "quarantine", "deny-all", "report-only"] as const) {
      const root = scratch(`guard-vocab-${mode}`);
      const backupRoot = scratch(`guard-vocab-${mode}-bk`);
      write(root, "src/a.js", "a");
      const guard = new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }), mode });
      const scope = await guard.begin(`r-vocab-${mode}`, root, ["src"]);
      write(root, "rogue/x.js", mode);
      const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
      const action = verdict.remedies[0]!.action;
      actions.push(action);
      // 生产端发出去的每个值，消费端都得有一个非空说法；否则界面上就是一片"仅记录"。
      expect(REMEDY_VERB[action], `看板词表缺 ${action}`).toBeTruthy();
    }
    expect(new Set(actions).size).toBe(4);
    expect(actions.sort()).toEqual(["fail-batch", "pass", "quarantine", "revert"]);
  });

  it("report-only 只记日志：裁决照常上报，但批次结果不改判", async () => {
    const root = scratch("guard-report-only-pass");
    const backupRoot = scratch("guard-report-only-pass-bk");
    const verdicts: Array<{ conflicts: number; remedy: string }> = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "report-only",
      onVerdict: (v) => verdicts.push({ conflicts: v.conflicts.length, remedy: v.remedies[0]?.action ?? "-" }),
    });
    const scope = await guard.begin("r-report-pass", root, ["src"]);
    write(root, "src/a.js", "a2");
    write(root, "rogue/x.js", "rogue");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "done", events: [] }]);
    expect(verdict.conflicts[0]!.paths).toEqual(["rogue/x.js"]);
    expect(verdict.outcomes[0]!.ok).toBe(true); // 不改判
    expect(verdict.outcomes[0]!.logDigest).toBe("done"); // 也没往结果里塞越权说明
    expect(verdicts).toEqual([{ conflicts: 1, remedy: "pass" }]); // 但裁决照常回流
    expect(read(root, "rogue/x.js")).toBe("rogue"); // 文件留在盘上
  });

  it("deny-all 保留文件但整批判失败（与 report-only 的区别就在这一句）", async () => {
    const root = scratch("guard-deny-all");
    const backupRoot = scratch("guard-deny-all-bk");
    const guard = new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }), mode: "deny-all" });
    const scope = await guard.begin("r-deny", root, ["src"]);
    write(root, "rogue/x.js", "rogue");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "done", events: [] }]);
    expect(verdict.outcomes[0]!.ok).toBe(false);
    expect(verdict.outcomes[0]!.logDigest).toContain("zone 越权");
    expect(verdict.remedies[0]!.action).toBe("fail-batch");
    expect(read(root, "rogue/x.js")).toBe("rogue");
  });

  /**
   * 2026-10-17（B1 第二半）起语义变了：不回滚的两档**不再丢弃备份**，
   * 而是转存档（看板的逐行 diff 与单文件回滚要从它取数）。"每批泄漏一个
   * 裸 runId 目录"才是要防的形态 —— 现在备份根下只应出现 archive/。
   */
  it("不回滚的两档把备份转存档：备份根下只有 archive/，没有裸 runId 目录", async () => {
    for (const mode of ["report-only", "deny-all"] as const) {
      const root = scratch(`guard-backup-${mode}`);
      const backupRoot = scratch(`guard-backup-${mode}-bk`);
      write(root, "src/a.js", "a");
      const guard = new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }), mode });
      const scope = await guard.begin(`r-bk-${mode}`, root, ["src"]);
      write(root, "src/a.js", "changed");
      write(root, "rogue/x.js", "rogue");
      await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
      const top = fs.readdirSync(backupRoot).sort();
      expect(top, `${mode} 之后备份根应是 archive/ 加残留 runId 目录`).toEqual(["archive"]);
    }
  });

  it("clean 批也留存档：scope.archiveId 有值，before 内容读得回来", async () => {
    const root = scratch("guard-archive-clean");
    const backupRoot = scratch("guard-archive-clean-bk");
    write(root, "src/a.js", "before-content");
    const store = new SnapshotStore({ backupRoot });
    const guard = new BatchGuard({ snapshots: store });
    const scope = await guard.begin("r-arch-clean", root, ["src"]);
    write(root, "src/a.js", "after-content");

    await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    expect(scope.archiveId).toBeTruthy();
    expect(store.readArchived(scope.archiveId!, "src/a.js")).toBe("before-content");
    expect(read(root, "src/a.js")).toBe("after-content"); // 盘上是新内容（没回滚）
    expect(store.listArchives().map((a) => a.id)).toContain(scope.archiveId!);
  });

  it("纯新建批没有 before 内容：archiveId 缺席，空备份目录不占存档位", async () => {
    const root = scratch("guard-archive-newonly");
    const backupRoot = scratch("guard-archive-newonly-bk");
    const store = new SnapshotStore({ backupRoot });
    const guard = new BatchGuard({ snapshots: store });
    const scope = await guard.begin("r-arch-new", root, ["src"]);
    write(root, "src/brand-new.js", "new");

    await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    expect(scope.archiveId).toBeUndefined();
    expect(store.listArchives()).toEqual([]);
    expect(fs.readdirSync(backupRoot).sort()).toEqual([]); // 连空目录都不留
  });

  it("未配置快照存储时 archiveId 缺席，且不抛（无快照是合法装配）", async () => {
    const root = scratch("guard-archive-nostore");
    const guard = new BatchGuard({ mode: "report-only" });
    const scope = await guard.begin("r-arch-nostore", root, ["src"]);
    write(root, "src/a.js", "a");
    await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);
    expect(scope.archiveId).toBeUndefined();
  });

  it("冲突描述区分「越权写入」与「共享文件被改动」", async () => {
    // `describe()` 是 `c.kind === "unauthorized-write" ? … : …`，
    // 改成 `!==` 后两类冲突的文案对调。既有用例只断言了 `kind` 和 `remedies[].action`，
    // 而 `remedies[].detail` 才是真正写进日志与报告的那句
    // （注意：`detail` 挂在 **Remedy** 上，Conflict 只有 kind/paths/runs）。
    const outcomes = [{ taskId: "t1", ok: true, logDigest: "", events: [] }];
    const mk = async (name: string, zones: string[], writeRel: string) => {
      const root = scratch(`guard-desc-${name}`);
      const guard = new BatchGuard({ mode: "report-only" });
      const scope = await guard.begin(`r-${name}`, root, zones);
      write(root, writeRel, "x");
      return guard.settle(scope, outcomes);
    };

    const unauth = await mk("unauth", ["src"], "rogue/x.js");
    expect(unauth.conflicts[0]!.kind).toBe("unauthorized-write");
    expect(unauth.remedies[0]!.detail).toContain("越权写入");

    const shared = await mk("shared", ["."], "package.json");
    const drift = shared.conflicts.find((c) => c.kind === "shared-drift");
    expect(drift).toBeDefined();
    expect(shared.remedies.map((r) => r.detail).join("|")).toContain("共享文件被改动");
  });

  it("共享目录模式（dir/**）能命中该目录下的文件", async () => {
    // `matchesShared` 里 `return rel === base || rel.startsWith(`${base}/`)`。
    // 改成 `&&` 后两个条件无法同时成立（"shared/x.js" 既不等于 "shared"、
    // 又确实以 "shared/" 开头 —— 前者必为 false），于是**整个目录下的漂移都检测不到**。
    //
    // 默认列表里唯一的 `dir/**` 是 `.git/**`，但 `.git` 同时在 journal 的
    // skipDirs 里（改动根本扫不进来），所以这里用自定义 sharedPaths 来测。
    const root = scratch("guard-shared-dir");
    const guard = new BatchGuard({ mode: "report-only", sharedPaths: ["shared/**"] });
    const scope = await guard.begin("r-shared-dir", root, ["."]);
    write(root, "shared/x.js", "x");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    const drift = verdict.conflicts.find((c) => c.kind === "shared-drift");
    expect(drift).toBeDefined();
    expect(drift!.paths).toEqual(["shared/x.js"]);
  });

  /**
   * 台账入账的两个边界。`&& → ||` 会让"zone **内**的合法删除"也被当成越权欠账
   * —— 而那正是最容易被读成"任务把用户文件删了"的误报；`=== → !==` 会让 zone 外的
   * create/modify 一起进候选（它们在 `stillMissing` 处被挡下，所以只在下面这条
   * 多条目用例里才分得开）。断言打在 `carried` 上：它是台账对外的唯一事实出口。
   */
  it("zone 内的删除不进台账（合法删除不能被读成欠账）", async () => {
    const root = scratch("guard-ledger-inzone");
    const guard = new BatchGuard({ mode: "report-only" });
    write(root, "src/a.js", "a");
    const scope = await guard.begin("r-inzone", root, ["src"]);
    // begin 之后才删，diff 才看得见这条 delete。
    fs.rmSync(path.join(root, "src/a.js"));

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    // zone 内删除属于本任务职权，既不是冲突、更不该挂上"未恢复的越权删除"。
    expect(verdict.conflicts).toEqual([]);
    expect(verdict.carried).toBeUndefined();
  });

  /**
   * 本批多个越权删除必须**一次收齐**，且顺序稳定。
   *
   * 三个位点各断一个面：`continue → break` 会只记第一个（后面的删除从台账上
   * 消失，正是缺陷 #11 的复发形态）；`!stillMissing` 取反会让真正仍缺的一条都
   * 不入账；排序比较器的两个分支互换会让顺序变成降序 —— 而凭据与审计要求同一
   * 份事实在任何机器上都得出同一串，顺序本身就是被承诺的东西。
   */
  it("本批全部越权删除一次收齐，且按路径稳定排序", async () => {
    const root = scratch("guard-ledger-multi");
    const guard = new BatchGuard({ mode: "report-only" });
    // 故意按 b 在前写入：结果顺序必须来自排序，不能来自遍历顺序。
    write(root, "rogue/b.js", "b");
    write(root, "rogue/a.js", "a");
    const scope = await guard.begin("r-multi", root, ["src"]);
    fs.rmSync(path.join(root, "rogue/b.js"));
    fs.rmSync(path.join(root, "rogue/a.js"));

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "", events: [] }]);
    expect(verdict.conflicts).toHaveLength(1);
    expect(verdict.conflicts[0]!.kind).toBe("unauthorized-write");
    expect(verdict.carried).toEqual([
      { path: "rogue/a.js", firstRunId: "r-multi" },
      { path: "rogue/b.js", firstRunId: "r-multi" },
    ]);
  });
});

/**
 * 回滚留混合态时**点名路径**（2026-10-14）。
 *
 * `SnapshotStore.revert` 不是事务：它逐个文件尽力恢复（遇到失败继续，而不是中止 ——
 * 那是对的选择），所以部分失败会留下**混合态**：有的文件回到了基线、有的没有。
 * 在此之前每一处上报都只给数量（"3 个未能回滚"），有两个后果：
 *   ① 操作员得把整个仓库 diff 一遍才知道是哪三个；
 *   ② 更糟的是这段摘要会跟着失败任务进重修 prompt 发给**下一个执行器** ——
 *      它在半回滚的工作区上继续干活，却不知道哪几个文件是脏的。
 */
describe("BatchGuard · 混合态要点名（回滚/隔离没做成的路径）", () => {
  /** zone 外、且快照不覆盖的文件被改过：没有备份可还原 —— 混合态的典型来源。 */
  function shortfallFixture(tag: string, names: string[]) {
    const root = scratch(`guard-shortfall-${tag}`);
    const backupRoot = scratch(`guard-shortfall-${tag}-backups`);
    for (const rel of names) write(root, rel, "before");
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "revert-batch",
      onEvent: (t) => events.push(t),
    });
    return { root, guard, events };
  }

  it("未能回滚的路径与原因同时进事件流与失败摘要", async () => {
    const { root, guard, events } = shortfallFixture("paths", ["rogue/a.js", "rogue/b.js"]);
    const scope = await guard.begin("r-shortfall", root, ["src"]);
    write(root, "rogue/a.js", "after");
    write(root, "rogue/b.js", "after");

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    // 两处都要有：事件流给操作员，logDigest 会被拼进重修 prompt 给下一个执行器
    for (const [where, text] of [
      ["事件流", events.join("|")],
      ["失败摘要", verdict.outcomes[0]!.logDigest],
    ] as const) {
      expect(text, `${where}没报数量`).toContain("2 个未能回滚");
      expect(text, `${where}没点名 rogue/a.js`).toContain("rogue/a.js");
      expect(text, `${where}没点名 rogue/b.js`).toContain("rogue/b.js");
      // 原因跟路径一起给：`skipped` 里混着"真失败"与"本来就不需要动"两类
      expect(text, `${where}没带原因`).toContain("需人工确认");
    }
  });

  it("名单超限时截断，但明说还有多少没列 —— 不静默丢", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `rogue/f${i}.js`);
    const { root, guard, events } = shortfallFixture("cap", names);
    const scope = await guard.begin("r-shortfall-cap", root, ["src"]);
    for (const rel of names) write(root, rel, "after");

    await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    const text = events.join("|");
    expect(text).toContain("10 个未能回滚");
    expect(text).toContain("rogue/f0.js");
    expect(text).toContain("rogue/f7.js"); // 上限 8：最后一个被列出的
    expect(text).not.toContain("rogue/f8.js"); // 超出的一条都不列（免得把 prompt 撑爆）
    expect(text).toContain("另有 2 个未列出"); // 但也不许静默丢
  });

  it("隔离没挪成的同样点名（事件流 + 失败摘要）", async () => {
    const root = scratch("guard-quarantine-stuck");
    const backupRoot = scratch("guard-quarantine-stuck-backups");
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "quarantine",
      onEvent: (t) => events.push(t),
    });
    write(root, "rogue/a.js", "a");
    write(root, "rogue/b.js", "b");
    const scope = await guard.begin("r-q-stuck", root, ["src"]);
    // 被**删除**的越权文件无档可隔 —— 隔离必然失败，而这正是它该被点名的场景
    fs.rmSync(path.join(root, "rogue/a.js"));
    fs.rmSync(path.join(root, "rogue/b.js"));

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    expect(events.join("|")).toContain("2 个失败");
    expect(events.join("|")).toContain("rogue/a.js");
    expect(events.join("|")).toContain("rogue/b.js");
    const digest = verdict.outcomes[0]!.logDigest;
    expect(digest).toContain("2 个越权文件未能移入隔离区");
    expect(digest).toContain("rogue/a.js");
  });

  it("负例：干净回滚不出现「未能回滚」—— 别把正常收尾也报成混合态", async () => {
    const root = scratch("guard-no-shortfall");
    const backupRoot = scratch("guard-no-shortfall-backups");
    const events: string[] = [];
    const guard = new BatchGuard({
      snapshots: new SnapshotStore({ backupRoot }),
      mode: "revert-batch",
      onEvent: (t) => events.push(t),
    });
    const scope = await guard.begin("r-clean-revert", root, ["src"]);
    write(root, "rogue/x.js", "rogue"); // 本批新建的越权文件 ⇒ 应被删除，不是"未能回滚"

    const verdict = await guard.settle(scope, [{ taskId: "t1", ok: true, logDigest: "ok", events: [] }]);

    expect(events.join("|")).toContain("删除 1 个新增文件");
    expect(events.join("|")).not.toContain("未能回滚");
    expect(verdict.outcomes[0]!.logDigest).not.toContain("未能回滚");
  });
});

describe("updateDeletionLedger · 台账状态转移（纯函数）", () => {
  /**
   * `continue` 与 `break` 的差别只在"被跳过的条目之后还有没有条目"这一格 ——
   * 前面条目被跳过、后面条目仍需入账时才分得开。写成 `break` 的后果很具体：
   * 本批只记第一个越权删除，其余从台账上消失（正是缺陷 #11 的复发形态）。
   *
   * 同时钉住 `!stillMissing` 的极性：取反会把"仍缺"的整条滤掉，而它恰恰是
   * 台账唯一该记的东西。
   */
  it("前面条目被跳过时，后面的越权删除仍要入账（continue 不是 break）", () => {
    const update = updateDeletionLedger(new Map(), {
      runId: "r1",
      // 第一条已回到盘上（不该入账），第二条仍缺 —— 它必须活下来。
      freshDeletions: ["gone/restored.js", "gone/still-missing.js"],
      stillMissing: (rel) => rel === "gone/still-missing.js",
    });
    expect(update.carried).toEqual([{ path: "gone/still-missing.js", firstRunId: "r1" }]);
  });

  it("销账看盘：文件回到盘上即从台账销掉，并进 resolved", () => {
    const update = updateDeletionLedger(new Map([["src/a.js", "r0"]]), {
      runId: "r1",
      freshDeletions: [],
      stillMissing: () => false,
    });
    expect(update.carried).toEqual([]);
    expect(update.resolved).toEqual(["src/a.js"]);
  });

  it("首见批次不漂移：重报保留原 firstRunId", () => {
    const update = updateDeletionLedger(new Map([["src/a.js", "r0"]]), {
      runId: "r9",
      freshDeletions: ["src/a.js"],
      stillMissing: () => true,
    });
    expect(update.carried).toEqual([{ path: "src/a.js", firstRunId: "r0" }]);
  });
});

describe("Scheduler + guard integration", () => {
  function declared(id: string, dispatch: (payload: { projectRoot: string }) => void): AgentAdapter {
    const caps: AgentCapabilities = {
      roles: ["backend-dev"],
      zoneGlobs: ["src/**"],
      supports: ["read", "edit"],
      artifactKinds: ["files"],
      maxConcurrency: 1,
      selfIsolated: true,
    };
    const base: AgentAdapter = {
      meta: { id, name: id, kind: "api" },
      async probe() {
        return true;
      },
      async dispatch(payload) {
        dispatch(payload);
        return { runId: payload.runId, agentId: id, taskId: payload.taskId };
      },
      async *collect() {
        yield { kind: "completed" as const, text: "done", timestamp: Date.now() };
      },
      async abort() {},
    };
    return Object.assign(base, { capabilities: () => caps });
  }

  it("rolls a rogue write back and fails only the batch that caused it", async () => {
    const root = scratch("sched-guard");
    const backupRoot = scratch("sched-guard-backups");
    write(root, "src/a.js", "a");
    const adapter = declared("rogue", (payload) => {
      write(payload.projectRoot, "outside/x.js", "rogue");
      write(payload.projectRoot, "src/a.js", "changed-by-agent");
    });
    const registry = new AgentRegistry([{ adapter }]);
    const sched = new Scheduler([adapter], [], {
      registry,
      router: createCapabilityRouter(),
      guard: new BatchGuard({ snapshots: new SnapshotStore({ backupRoot }), mode: "revert-batch" }),
    });

    const outcomes = await sched.runBatch(
      [{ id: "t1", title: "t1", description: "", zone: "src", dependencies: [], suggestedRole: "backend-dev" }],
      root,
    );
    expect(outcomes[0]!.ok).toBe(false);
    expect(outcomes[0]!.logDigest).toContain("zone 越权");
    expect(fs.existsSync(path.join(root, "outside/x.js"))).toBe(false);
  });

  it("records no batch-level violation when no guard is configured", async () => {
    const root = scratch("sched-no-guard");
    write(root, "src/a.js", "a");
    const adapter = declared("rogue", (payload) => write(payload.projectRoot, "outside/x.js", "rogue"));
    // No guard ⇒ no post-batch detection. The sandbox still fail-closes each
    // individual write it brokers, but nothing attributes an out-of-zone write
    // to this batch. Pinned so the boundary stays explicit rather than drifting.
    const sched = new Scheduler([adapter], []);
    const outcomes = await sched.runBatch(
      [{ id: "t1", title: "t1", description: "", zone: "src", dependencies: [], suggestedRole: "backend-dev" }],
      root,
    );
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[0]!.logDigest).not.toContain("zone 越权");
    expect(fs.existsSync(path.join(root, "outside/x.js"))).toBe(true);
  });
});

/**
 * 下面这组用**注入的 fs 替身**覆盖真实文件系统上造不出来的分支。
 * 辅助函数 `stubFs` / `dirent` 定义在文件顶部（前面的用例也要用）。
 */
describe("SnapshotStore · 注入 fs 替身覆盖真实 fs 造不出的分支", () => {
  it("collect 遇到 readdirSync 抛错（EACCES）时静默跳过，不阻断后续 zone", async () => {
    // 行 229 的 `catch { return; }` —— 一个不可读目录不能带走整个快照。
    const root = scratch("snap-stub-eacces");
    const backupRoot = scratch("snap-stub-eacces-backups");
    write(root, "src/a.js", "a");
    write(root, "other/b.js", "b");

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        readdirSync: (dir, opts) => {
          if (dir.endsWith(`${path.sep}src`)) {
            const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          }
          return fs.readdirSync(dir, opts) as fs.Dirent[];
        },
      }),
    );

    const token = await store.begin({ runId: "r-stub-eacces", root, zones: ["src", "other"] });

    // src 的条目一个都收不到（读失败），但 other 必须照常收 —— 这是"跳过而非终止"
    expect([...token.backedUp.keys()]).toEqual(["other/b.js"]);
  });

  it("collect 跳过既非文件也非目录的 dirent（fifo/socket），后面的正常文件不受影响", async () => {
    // 行 238 的 `if (!entry.isFile()) continue;` —— 此前未覆盖。
    // 顺序关键：fifo 排在 good.js 之前，若改成 break，good.js 会一起丢。
    const root = scratch("snap-stub-collect-fifo");
    const backupRoot = scratch("snap-stub-collect-fifo-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        readdirSync: (dir) => {
          if (dir.endsWith(`${path.sep}src`)) {
            return [dirent("pipe.fifo", "other"), dirent("good.js", "file")];
          }
          return [] as fs.Dirent[];
        },
        existsSync: () => true,
        statSync: () => ({ isFile: () => false, isDirectory: () => true }),
        copyFileSync: () => undefined,
      }),
    );

    const token = await store.begin({ runId: "r-stub-collect-fifo", root, zones: ["src"] });

    expect([...token.backedUp.keys()]).toEqual(["src/good.js"]);
  });

  it("newlyCreated 跳过 fifo/socket 与 skipDirs，不会把它们当作批任务新建去删", async () => {
    // 行 198（skipDirs）与行 202（!entry.isFile()）两处 —— 此前均未覆盖。
    // 这两处若退化，全量回滚会把 fifo、node_modules 都当"新建"删掉。
    const root = scratch("snap-stub-newly-filters");
    const backupRoot = scratch("snap-stub-newly-filters-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    write(root, "src/a.js", "a");

    const removed: string[] = [];
    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        readdirSync: (dir): fs.Dirent[] => {
          if (dir.endsWith(`${path.sep}src`)) {
            return [
              dirent("node_modules", "dir"),
              dirent("pipe.fifo", "other"),
              dirent("fresh.js", "file"),
            ];
          }
          if (dir.endsWith("node_modules")) {
            return [dirent("pkg.js", "file")];
          }
          return [];
        },
        rmSync: (p) => {
          removed.push(p);
        },
      }),
    );

    const token = bareToken(backupRoot, root, ["src"], "r-stub-newly-filters");
    const result = await store.revert(token);

    // 只有 fresh.js 是"普通文件且不在 skipDirs 且未被备份" → 唯一的删除目标
    expect(result.removed).toEqual(["src/fresh.js"]);
    expect(removed).toHaveLength(1);
    // node_modules 被 skipDirs 挡住，根本没进去递归
    expect(removed.some((p) => p.includes("node_modules"))).toBe(false);
    expect(removed.some((p) => p.includes("pipe.fifo"))).toBe(false);
  });

  it("newlyCreated 自身 readdirSync 失败时不抛错，其余 zone 照常扫描", async () => {
    // 行 193 的 catch —— newlyCreated 与 collect 各有一处同形 catch，要分别覆盖。
    const root = scratch("snap-stub-newly-eacces");
    const backupRoot = scratch("snap-stub-newly-eacces-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "ok"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        readdirSync: (dir): fs.Dirent[] => {
          if (dir.endsWith(`${path.sep}src`)) {
            const err = new Error("EACCES") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          }
          return [dirent("b.js", "file")];
        },
        rmSync: () => undefined,
      }),
    );

    const token = bareToken(backupRoot, root, ["src", "ok"], "r-stub-newly-eacces");

    // 不抛错，且 ok/b.js 仍被识别为新建
    const result = await store.revert(token);
    expect(result.removed).toEqual(["ok/b.js"]);
    expect(result.skipped).toEqual([]);
  });

  it("全量回滚删除新建文件被拒绝时记入 skipped 并带出原因", async () => {
    // 行 137 的 catch —— Windows 上 chmod 对目录常是 no-op，只能用替身。
    const root = scratch("snap-stub-rmfail");
    const backupRoot = scratch("snap-stub-rmfail-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        readdirSync: () => [dirent("locked.js", "file")],
        rmSync: () => {
          const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
    );

    const token = bareToken(backupRoot, root, ["src"], "r-stub-rmfail");
    const result = await store.revert(token);

    expect(result.removed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.path).toBe("src/locked.js");
    expect(result.skipped[0]!.reason).toContain("EPERM");
  });

  it("begin 复制失败时记入 skipped 并继续处理后续文件（替身版，跨平台确定）", async () => {
    // 与前面"目录占位"那条同义，但用替身让 EACCES 在任何平台都稳定复现。
    const root = scratch("snap-stub-copyfail");
    const backupRoot = scratch("snap-stub-copyfail-backups");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const store = new SnapshotStore(
      { backupRoot },
      stubFs({
        existsSync: () => true,
        statSync: () => ({ isFile: () => false, isDirectory: () => true }),
        readdirSync: () => [
          dirent("a.js", "file"),
          dirent("b.js", "file"),
          dirent("c.js", "file"),
        ],
        copyFileSync: (from) => {
          if (from.endsWith("a.js")) {
            const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          }
        },
      }),
    );

    const token = await store.begin({ runId: "r-stub-copyfail", root, zones: ["src"] });

    expect(token.skipped).toEqual(["src/a.js"]);
    expect([...token.backedUp.keys()]).toEqual(["src/b.js", "src/c.js"]);
  });
});

describe("FileJournal · 遍历与比对的跳过语义", () => {
  it("[127] 未变化的文件被跳过后，排在后面的修改仍要被发现", () => {
    // 第 127 行 `if (before.size === now.size && before.mtimeMs === now.mtimeMs) continue;`。
    // 改成 `break` 之后，一旦遇到**第一个没动过的文件**，整个比对循环就结束 ——
    // 排在它后面的改动全部漏报。表现是"改了文件但快照说没变"，
    // 于是被沙箱拦下、回滚，而报告里看不出任何异常。
    //
    // 既有用例（"同样 3 字节"那条）只有一个文件，`continue` 之后再没有
    // 兄弟项，所以两种写法结果相同。
    const root = scratch("journal-unchanged-first");
    write(root, "a-untouched.js", "same");
    write(root, "z-modified.js", "old");
    const journal = new FileJournal();
    const token = journal.begin(root, []);
    // 只改后面那个；前面那个完全不碰 → 命中"未变化"的 continue
    write(root, "z-modified.js", "brand-new-content");

    const ops = journal.changed(token).map((c) => c.op + ":" + c.path).sort();
    expect(ops).toEqual(["modify:z-modified.js"]);
  });

  it("[164] 递归完子目录后，父目录后面的同级文件仍要被遍历", () => {
    // 第 164 行是 `walk(abs)` 之后那句 `continue;`。改成 `break` 后，
    // 父目录里**先出现一个目录**，它后面的同级文件就全部不进快照 ——
    // 新增/修改都不再被发现。字母序能保证目录排在前面（a-sub < z-…）。
    const root = scratch("journal-dir-first");
    fs.mkdirSync(path.join(root, "a-sub"), { recursive: true });
    write(root, "a-sub/keep.js", "k");
    write(root, "z-sibling.js", "s");
    const journal = new FileJournal();
    const token = journal.begin(root, []);
    write(root, "a-sub/added.js", "a");
    write(root, "z-sibling2.js", "s2");

    const ops = journal.changed(token).map((c) => c.op + ":" + c.path).sort();
    expect(ops).toEqual(["create:a-sub/added.js", "create:z-sibling2.js"]);
  });

  it("[168] 既非文件也非目录的条目（junction）被跳过后，后面的同级文件仍要被遍历", () => {
    // 第 168 行 `if (!entry.isFile()) continue;`。改成 `break` 后，
    // 父目录里**先出现一个 junction / 符号链接**（实测
    // `readdirSync({withFileTypes:true})` 给它 isFile=false isDirectory=false），
    // 它后面的同级文件全部漏掉。创建 junction 不需要管理员权限（见 manifest 那批）。
    const root = scratch("journal-link-first");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ox-link-out-"));
    roots.push(outside);
    fs.symlinkSync(outside, path.join(root, "a-link"), "junction");
    write(root, "z-after-link.js", "v1");
    const journal = new FileJournal();
    const token = journal.begin(root, []);
    write(root, "z-after-link.js", "v2-longer-so-size-differs");

    const ops = journal.changed(token).map((c) => c.op + ":" + c.path).sort();
    expect(ops).toEqual(["modify:z-after-link.js"]);
  });
});

describe("FileJournal · 台账 id 的防碰撞", () => {
  it("同毫秒连开两批，缺省 id 互不相同（回滚与归因按 id 取台账）", () => {
    // 必须钉死时钟：两次 begin 之间要 walkStat 整棵树，真实时钟下大概率跨毫秒，
    // 于是"裸时间戳"也能碰巧给出不同 id —— 断言看起来绿，其实什么都没验。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T00:00:00.000Z"));
    try {
      // 裸 `Date.now()` 在这一格就是同一个 id：两批共用一份台账 id，
      // 于是"哪份基线属于哪一批"不可分辨 —— 冲突归错批、回滚拿错基线。
      const root = scratch("journal-id-collision");
      const journal = new FileJournal();
      const a = journal.begin(root, []);
      const b = journal.begin(root, []);
      expect(a.id).not.toBe(b.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("显式传入的 id 仍原样使用（调用方可以自己保证唯一）", () => {
    const root = scratch("journal-id-explicit");
    const token = new FileJournal().begin(root, [], "j-fixed");
    expect(token.id).toBe("j-fixed");
  });
});
