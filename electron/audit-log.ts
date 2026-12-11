import fs from "node:fs";
import path from "node:path";
import type { DeliveryReceipt } from "../shared/delivery-receipt";
import type { PlanSnapshot } from "../shared/plan-history";
import type { FailureClass, Stage } from "../shared/types";

export type AuditPhase =
  | "run-start"
  | "run-end"
  | "batch-guard"
  | "batch-changes"
  | "agent-change"
  | "settings"
  /** 流水线阶段推进（board:recovery 用它恢复"上次跑到哪"）。 */
  | "stage"
  /** 一次 execute 的交付凭据收官（整份 DeliveryReceipt，已脱敏）。 */
  | "receipt"
  /**
   * 定时任务的一次触发尝试（M5b）：`accepted`（已派发）/ `busy`（撞单飞闸跳过）
   * / `failed`（派不出去）。落盘动机与 `batch-guard` 相同：调度器是内存里的环，
   * 而"这条自动化最近跑过没有、为什么没跑"必须能在重启后回答。
   */
  | "automation"
  /**
   * 一次规划的收官快照（形态 B，2026-10-25）：需求摘要 + PRD 目标 + 任务标题清单。
   *
   * 为什么落审计而不是新文件：审计 JSONL 已经是本仓库"跨 run 唯一可信的账本"，
   * 再开一份存储等于造第二个真源，而两份真源必然漂。为什么要落盘：规划此前是
   * **覆盖式**的（`prdJson` 一写，上次"为什么这么拆"就没了），于是隔天重规划
   * 只能在不知情的情况下把商量好的取舍推翻一遍。字段（`plan`）的判据在
   * `shared/plan-history.ts`，这一层只负责落。
   */
  | "plan";

export interface AuditRecord {
  /** ISO timestamp, stamped by the writer. */
  ts: string;
  phase: AuditPhase;
  runId?: string;
  taskId?: string;
  agentId?: string;
  zone?: string;
  ok?: boolean;
  durationMs?: number;
  /** Coarse classification, so the UI can group failures without reading logs. */
  errorClass?: string;
  /** How many files changed (batch-guard phases). */
  changed?: number;
  /** Kept short on purpose: the first N paths plus the real total. */
  paths?: string[];
  pathsTotal?: number;
  /**
   * 批次改动文件清单（`batch-changes` phase）：每批一条、冲突与否都落 ——
   * 这是「这轮到底改了哪些文件」唯一的持久事实（`batch-guard` phase 只记
   * 越权路径，clean 批连记录都没有）。写入方自截（上限见 context.ts），
   * 超限写 `filesTotal`。op 取值同 FileJournal：`create` / `modify` / `delete`。
   */
  files?: Array<{ path: string; op: string; bytes?: number }>;
  filesTotal?: number;
  /**
   * 本批备份的存档 id（`batch-changes` phase，B1 第二半）。批次结算时
   * 备份转入 `<backupRoot>/archive/` 保留（容量策略：最近 8 批），
   * 逐行 diff 与单文件回滚都从这个 id 取数。缺席的三种情况：未配置
   * 快照存储、存档失败已回退回收、纯新建批（没有 before 内容可存）——
   * 界面对没有 id 的批次不提供 diff/回滚入口，而不是放必然失败的按钮。
   */
  archiveId?: string;
  /**
   * 越权种类（`batch-guard` phase），与 `conflict` 协议事件同词：
   * `unauthorized-write`（写到了声明 zone 之外）/ `shared-drift`（共享文件漂移）。
   *
   * 结构化落盘的动机：越权此前只走 IPC 与协议事件流，**没有任何持久事实**，
   * 于是"共享工作区这套互斥到底拦下过什么、代价多大"永远回答不了 ——
   * 而这正是 zone 路线相对 worktree 路线要拿出去对比的东西。
   */
  conflictKind?: string;
  /**
   * 仲裁处置（`revert` / `quarantine` / `fail-batch` / `pass`；未配对时 `none`）。
   * 与 `conflict` 事件的 remedy 同词、同一份配对规则（`pairConflict`）。
   */
  remedy?: string;
  detail?: string;
  /**
   * Board-recovery facts (facts/derived split): fields below exist so the
   * board can rebuild its view from the audit trail alone after a restart.
   * They are optional and only written by the hosts that know the project
   * context — older records simply lack them, and the derive layer treats
   * missing attribution as "unattributed history".
   */
  projectId?: string;
  /** Task title from the plan, recorded at run-start (run-end doesn't know it). */
  title?: string;
  /** Pipeline stage, recorded whenever the engine announces a transition. */
  stage?: Stage;
  /** The final delivery receipt of a run, redacted before it hits disk. */
  receipt?: DeliveryReceipt;
  /**
   * 定时任务（`automation` phase）：哪一条、叫什么、触发到哪个项目、结果如何。
   * 名字单独落是因为它可改可删 —— 只留 id 的话，删掉之后历史里全是看不懂的
   * `auto-<uuid>`。
   */
  automationId?: string;
  automationName?: string;
  /** 触发结果，与调度器的三态同词：`accepted` / `busy` / `failed`。 */
  automationOutcome?: string;
  /**
   * 规划快照（`plan` phase，形态 B）。形状与判据归 `shared/plan-history.ts`，
   * 这一层只当载荷透传 —— 审计不该长出第二份"什么算一次规划"的定义。
   */
  plan?: PlanSnapshot;
}

export interface AuditLogOptions {
  dir: string;
  /** Roll to a new file once the current one exceeds this; default 2 MiB. */
  maxFileBytes?: number;
  /** Paths recorded per record; default 20. */
  maxPaths?: number;
  /**
   * How many rolled files to keep (oldest are deleted once exceeded); default 20.
   *
   * The log used to roll by size but never drop anything, so a long-running
   * project accumulated JSONL forever — a slow disk leak with no upper bound.
   * Retention is deliberately generous: roughly 40 MiB of history at the
   * defaults, enough for "which agent changed what" over many runs.
   */
  maxFiles?: number;
  now?: () => Date;
}

/**
 * Append-only JSONL audit trail.
 *
 * Why a separate file rather than the board log: the board keeps only the last
 * few hundred lines in memory and is wiped on reload, while "which agent
 * changed which files in run X" has to survive restarts. One JSON object per
 * line keeps it greppable and cheap to append — no read-modify-write.
 */
export class AuditLog {
  private readonly dir: string;
  private readonly maxFileBytes: number;
  private readonly maxPaths: number;
  private readonly maxFiles: number;
  private readonly now: () => Date;
  /** Cached size of the current file, so append() does not stat every time. */
  private size = 0;
  private current: string;
  /**
   * Single-slot memo for `read()`, keyed on a fingerprint of what is actually
   * on disk (file list + current file's size/mtime), not on an in-memory
   * counter. See `readFingerprint()` for why the disk is the source of truth.
   *
   * The memoised array is **frozen** before it is stored and returned: it is
   * shared with every caller that hits the memo, so a single `push`/`sort` by
   * one consumer would silently mutate the cache and hand corrupted data to
   * everyone else — and nothing would go red (2026-10-08 探针取证：污染真实
   * 发生，第二次 read 拿到被 push 过的数组且 memo 命中同引用）。
   */
  private readMemo: {
    fingerprint: string;
    limit: number | undefined;
    phase: AuditPhase | undefined;
    out: readonly AuditRecord[];
  } | null = null;

  constructor(opts: AuditLogOptions) {
    this.dir = path.resolve(opts.dir);
    this.maxFileBytes = opts.maxFileBytes ?? 2 * 1024 * 1024;
    this.maxPaths = opts.maxPaths ?? 20;
    this.maxFiles = opts.maxFiles ?? 20;
    this.now = opts.now ?? (() => new Date());
    fs.mkdirSync(this.dir, { recursive: true });
    this.current = this.pickFile();
    this.enforceRetention();
  }

  /** The file currently being appended to. */
  currentFile(): string {
    return this.current;
  }

  /** All audit files, oldest first. */
  files(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => f.startsWith("audit-") && f.endsWith(".jsonl"))
        .sort()
        .map((f) => path.join(this.dir, f));
    } catch {
      return [];
    }
  }

  append(record: Omit<AuditRecord, "ts"> & { ts?: string }): AuditRecord {
    const stamped: AuditRecord = {
      ts: record.ts ?? this.now().toISOString(),
      ...record,
      ...(record.paths
        ? {
            paths: record.paths.slice(0, this.maxPaths),
            pathsTotal: record.pathsTotal ?? record.paths.length,
          }
        : {}),
    };
    const line = `${JSON.stringify(stamped)}\n`;
    try {
      if (this.size + line.length > this.maxFileBytes) this.rotate();
      fs.appendFileSync(this.current, line, "utf8");
      this.size += Buffer.byteLength(line, "utf8");
    } catch {
      // Auditing must never take the pipeline down.
    }
    return stamped;
  }

  /**
   * Cheap identity of the trail's current on-disk state: the file list plus the
   * active file's size and mtime.
   *
   * Why the disk and not an in-memory counter: two `AuditLog` instances can
   * point at one directory (the desktop singleton plus any second construction
   * — tests, headless), and an external writer would leave an internal counter
   * untouched and serve a stale trail. Staleness here is worse than slowness:
   * the board would keep showing a履历 that no longer exists on disk.
   *
   * Cost is one `readdir` + one `stat` (both already on the hot path of
   * `read()`) versus re-reading and re-parsing up to 40 MiB of JSONL.
   */
  private readFingerprint(): string {
    const files = this.files();
    let tail: string;
    try {
      const st = fs.statSync(this.current);
      // mtimeMs catches an external append; size catches one with a coarser
      // timestamp resolution. Either alone would leave a window.
      tail = `${st.size}:${st.mtimeMs}`;
    } catch {
      tail = "missing";
    }
    return `${files.length}|${files[files.length - 1] ?? ""}|${tail}`;
  }

  /**
   * Reads records back, newest last. `limit` caps how many are returned.
   *
   * Returns a **frozen** array (`readonly AuditRecord[]`): the value is shared
   * with the memo and with every other caller of the same query, so it must be
   * treated as read-only. The type stops new callers at compile time, the
   * freeze stops them at runtime — a mutation attempt either throws (strict
   * mode) or is silently ignored, and never reaches the cache.
   */
  read(opts: { limit?: number; phase?: AuditPhase } = {}): readonly AuditRecord[] {
    // Why the memo exists: `read()` is O(entire trail) — it reads every
    // retained file and JSON.parses every line, then discards most of it via
    // `slice`. At the documented retention ceiling (20 files x 2 MiB) that
    // measured 221 ms per call, and the repair path called it once per failed
    // task via `priorAttempts` (2.5 s for 12 tasks, 6.3 s for 30 — all of it
    // re-parsing identical bytes).
    //
    // A returned array is shared with the memo, so callers must treat it as
    // read-only. Every caller in this repo does (`taskTrail`, `deriveBoardView`,
    // the IPC read paths) — none of them mutates.
    const fingerprint = this.readFingerprint();
    const memo = this.readMemo;
    if (memo && memo.fingerprint === fingerprint && memo.limit === opts.limit && memo.phase === opts.phase) {
      return memo.out;
    }
    const out: AuditRecord[] = [];
    for (const file of this.files()) {
      let content: string;
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of content.split("\n")) {
        if (line.trim() === "") continue;
        try {
          const parsed = JSON.parse(line) as AuditRecord;
          if (opts.phase && parsed.phase !== opts.phase) continue;
          out.push(parsed);
        } catch {
          // a truncated tail line is skipped, not fatal
        }
      }
    }
    const result: readonly AuditRecord[] = Object.freeze(
      opts.limit !== undefined ? out.slice(-opts.limit) : out,
    );
    this.readMemo = { fingerprint, limit: opts.limit, phase: opts.phase, out: result };
    return result;
  }

  /**
   * Copies the whole history (oldest first) verbatim into `filePath` — the file
   * the user picked in a save dialog — and returns that path.
   *
   * Verbatim on purpose: the export is evidence. Re-serializing through JSON
   * would normalise away exactly the oddities someone greps the raw JSONL for,
   * so lines are concatenated as they sit on disk. A file that cannot be read
   * is skipped (same tolerance as `read()`); a target that cannot be written
   * throws — a silently empty "export" is worse than a loud failure.
   */
  exportTo(filePath: string): string {
    let out = "";
    for (const file of this.files()) {
      try {
        out += fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, out, "utf8");
    return filePath;
  }

  private pickFile(): string {
    const existing = this.files();
    if (existing.length === 0) return this.newFile(0);
    const last = existing[existing.length - 1]!;
    try {
      const size = fs.statSync(last).size;
      if (size < this.maxFileBytes) {
        this.size = size;
        return last;
      }
      return this.newFile(this.index(last) + 1);
    } catch {
      return this.newFile(0);
    }
  }

  private rotate(): void {
    this.current = this.newFile(this.index(this.current) + 1);
    this.enforceRetention();
  }

  /**
   * Deletes the oldest files so the directory never holds more than `maxFiles`
   * JSONL files *in total, including the active one*.
   *
   * Counting the active file matters: with `maxFiles: 1` the log must still
   * hold exactly one file, and a naive "keep the newest N, plus current" would
   * settle at N+1 forever.
   *
   * `this.current` is never deleted, so the active file survives even when the
   * swept-away order would otherwise include it. Best-effort: a failure to
   * delete must not break appending.
   */
  private enforceRetention(): void {
    try {
      const surplus = this.files().filter((f) => f !== this.current);
      const removable = surplus.length - Math.max(1, this.maxFiles - 1);
      for (const file of surplus.slice(0, Math.max(0, removable))) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // keep going: one stubborn file must not stop the sweep
        }
      }
    } catch {
      // auditing must never take the pipeline down
    }
  }

  private index(file: string): number {
    const m = /-(\d+)\.jsonl$/.exec(path.basename(file));
    return m ? Number(m[1]) : 0;
  }

  private newFile(index: number): string {
    const day = this.now().toISOString().slice(0, 10);
    this.size = 0;
    return path.join(this.dir, `audit-${day}-${String(index).padStart(3, "0")}.jsonl`);
  }
}

/**
 * Coarse failure classification derived from the run's log digest.
 *
 * Heuristic on purpose — the adapters produce prose, not error codes — and the
 * class is used for grouping in the UI, never for a decision.
 */
export function classifyFailure(logDigest: string): FailureClass {
  const t = logDigest.toLowerCase();
  if (/401|403|unauthorized|invalid api key|认证失败/.test(t)) return "auth";
  if (/429|rate limit|限流|冷却|cooling|too many requests/.test(t)) return "rate-limit";
  if (/timeout|timed out|deadline|超时|看门狗|空闲/.test(t)) return "timeout";
  if (/files-protocol|schema validation|协议自纠偏|找不到 json/.test(t)) return "protocol";
  if (/zone 越权|越权/.test(t)) return "conflict";
  if (/enospc|eacces|eperm|emfile|内存不足|磁盘/.test(t)) return "resource";
  // 循环检测的中止标记（scheduler collectToTerminal 写入）：放在 no-agent 之前，
  // 因为预算闸的 miss digest 也可能同时出现在同一份批量摘要里。
  if (/\[loop\]|连续 \d+ 条相同输出/.test(t)) return "loop";
  if (/no agent available|未注册|不在池中/.test(t)) return "no-agent";
  return "unknown";
}
