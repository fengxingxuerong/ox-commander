import type {
  AgentAdapter,
  AgentEvent,
  FailureClass,
  RunHandle,
  Task,
  TaskPayload,
} from "../../shared/types";
import type { AgentDescriptor, AgentAction } from "../../shared/agent-contract";
import { CONTRACT_MARKER, STANDARD_CONTRACT_RULES, buildOperatorNoteBlock } from "../../shared/prompts";
import { formatConventionsBlock } from "../../shared/project-conventions";
import { composeBackground, formatPlanMemoBlock, MAX_BACKGROUND_CHARS } from "../../shared/plan-memo";
import { zonesOverlap } from "../../shared/glob";
import { readPlanMemo, readProjectConventions } from "./conventions";
import { wrapLegacyDescriptor, type AgentRegistry } from "../agents/registry";
import type { CapabilityRouter, RoutingDecision } from "./router";
import type { CircuitBreaker } from "../sandbox/circuit-breaker";
import type { BatchGuard } from "./batch-guard";
import { createLoopDetector, LoopDetector, type LoopDetectionOptions } from "../sandbox/loop-detector";
import { classifyFailure } from "../audit-log";
import { CancelledError, isCancelled } from "./orchestrator";
import type { VariantBackend, VariantCapture, VariantWindow } from "./variant-store";

export interface DispatchOutcome {
  taskId: string;
  ok: boolean;
  logDigest: string;
  events: AgentEvent[];
  /** Which agent actually ran it (absent when nothing was available). */
  agentId?: string;
  durationMs?: number;
  /** Coarse failure class, for grouping in the UI and the audit trail. */
  errorClass?: FailureClass;
}

/**
 * 变体裁决的评级读数（B4）：对某个变体**回放后的现场**跑一遍门禁后的结论。
 *
 * `passed/total` 是排序主键（通过门数多者优）；同分时 `firstFailIndex` 更晚
 * （= 跑到更深的门才败）者优，全过（null）最晚；再同 → 变体序小者优。
 * 评级失败用 `passed = -1` 表示：永远排最后，但不改变"派发本身成败"的事实
 * —— 裁决只排序，`outcome.ok` 仍取赢家派发的真实结局。
 */
export interface VariantRateResult {
  passed: number;
  total: number;
  /** 首个未过门的序号（0-based）；全过 = null。 */
  firstFailIndex: number | null;
  /** 人读摘要（进 logDigest）。 */
  summary: string;
}

export type VariantRater = (
  task: Task,
  variantIndex: number,
  agentId: string | undefined,
  projectRoot: string,
) => Promise<VariantRateResult>;

/**
 * 变体排序（确定性）：通过门数多者优 → 首败更晚者优（全过最晚）→ 变体序小者优。
 * 评级失败（passed = -1）自然排最后；全员同分时退回变体序 —— 总有一个赢家。
 */
export function compareVariantRank(
  a: { rate: VariantRateResult; variantIndex: number },
  b: { rate: VariantRateResult; variantIndex: number },
): number {
  if (a.rate.passed !== b.rate.passed) return b.rate.passed - a.rate.passed;
  const fa = a.rate.firstFailIndex ?? a.rate.total;
  const fb = b.rate.firstFailIndex ?? b.rate.total;
  if (fa !== fb) return fb - fa;
  return a.variantIndex - b.variantIndex;
}

/** 裁决计划里的一个变体槽位（派发 → 捕获 → 复位 的现场记录）。 */
interface VariantSlot {
  win: VariantWindow;
  capture?: VariantCapture;
  outcome?: DispatchOutcome;
}

/** 一个任务的变体裁决计划（批末按任务序逐项裁决）。 */
interface VariantTaskPlan {
  task: Task;
  slots: VariantSlot[];
}

export const DEFAULT_MAX_PARALLEL_RUNS = 4;

/**
 * 并发准入：满载的声明 agent 在本批不再接单，改派给第一个还能接的
 * （legacy 恒可接；声明的看余量）。全满 → 无人。
 *
 * 它是**模块级导出函数而不是私有方法**，原因是这个判定的输入在端到端路径上
 * 构造不出来：registry.candidates 已经在评分层把满载 agent 过滤掉了，于是
 * router 永远不会把一个满载的声明 agent 递到这里（实测：池里只要有 legacy，
 * router 就先选 legacy）。也就是说"满载改派"这条二次防线在真实链路上不可达，
 * 拿不到"它守住了"的证据。把入参显式化之后，测试才能直接喂"上游失效"的组合
 * （wanted 已满 + available 里有 legacy / 未注册者）。
 *
 * 2026-09-26 实弹演习实测：maxConcurrency=1 的 loomy 同批接下 t1/t2 两单 ——
 * load 评分是软惩罚（-10/单位），压不过优先级/专属区的分差。
 */
export function admitConcurrency(
  wanted: AgentAdapter | undefined,
  inflight: ReadonlyMap<string, number>,
  available: AgentAdapter[],
  registry?: AgentRegistry,
): AgentAdapter | undefined {
  if (!wanted) return undefined;
  const wantedDesc = registry?.get(wanted.meta.id);
  if (!wantedDesc || wantedDesc.inferredLegacy) return wanted;
  if ((inflight.get(wanted.meta.id) ?? 0) < wantedDesc.capabilities.maxConcurrency) return wanted;
  return available.find((a) => {
    if (a.meta.id === wanted.meta.id) return false;
    const d = registry?.get(a.meta.id);
    if (!d || d.inferredLegacy) return true;
    return (inflight.get(a.meta.id) ?? 0) < d.capabilities.maxConcurrency;
  });
}

/**
 * 批号与 runId 的防碰撞后缀。`Date.now()` 只有毫秒粒度，裸时间戳派生的 id 会同毫秒相撞。
 *
 * 两者的作用域不一样，所以补的东西也不一样：
 *   · 批号会被当快照**目录名**用（`BatchGuard.begin` → `snapshots/<runId>`），目录是
 *     跨进程共享的，因此必须带 pid —— 只加进程内序数不够，两个进程都从 1 开始；
 *   · runId 只活在**本进程**的适配器里（每个进程一套适配器实例），序数就够。
 * 序数这一修法与 `electron/store.ts` 的项目 id 同源。
 */
let dispatchSeq = 0;

/**
 * Optional multi-agent extensions. Omitted ⇒ behaviour identical to the
 * pre-router Scheduler (round-robin over probe-passing adapters).
 */
export interface SchedulerOptions {
  router?: CapabilityRouter;
  registry?: AgentRegistry;
  /** Three-state breaker: an agent that keeps failing is skipped, not retried. */
  breaker?: CircuitBreaker;
  /**
   * Post-batch adjudicator: stat-only change detection + rollback +
   * arbitration. When present, a write outside the declared zones is detected,
   * rolled back (per `mode`) and attributed instead of going unnoticed.
   */
  guard?: BatchGuard;
  /**
   * Ceiling on concurrently running agents across the whole platform. The pool
   * may be wide, but the provider quota is not — a batch of 10 tasks on a
   * 3-key pool would otherwise stampede into 429s. Defaults to 4.
   */
  maxParallelRuns?: number;
  /** Fired right before a run is dispatched (audit / UI). */
  onRunStart?: (agentId: string, task: Task) => void;
  /** Fired for every terminal outcome, including "no agent available". */
  onRunComplete?: (outcome: DispatchOutcome, task: Task) => void;
  /**
   * 任务活性心跳（竞品调研 2026-10-03，学 Orca 的 agent state heartbeats）：
   * 派发起点与每条 agent 事件各触发一次。UI 据此区分"长任务在正常推进"
   * 与"静默过久（可能挂死）"—— 这两件事在此前的事件流里**长得一模一样**：
   * 都是 status=running 之后一片安静。
   */
  onTaskActivity?: (taskId: string, at: number) => void;
  /** Sink for routing decisions, e.g. forwarded to the board log. */
  onRouting?: (decision: RoutingDecision, task: Task) => void;
  /**
   * 跨动作状态机的观察面（竞品调研 §5.1）：每条 agent 日志喂给它，批次内
   * 出现过依赖安装/发布/推送痕迹后，验证命令面据此升级审查。可选 —— 不传
   * 则调度器行为与从前完全一致。
   */
  actionGate?: { observe(text: string): void };
  /**
   * 任务级冗余赛马（竞品调研 §5.3，学 Vibe Kanban，默认 1 = 关闭）。
   *
   * >1 时每个任务并行派给 min(raceRedundancy, 可用执行器数) 个**不同**执行器，
   * 第一个到达终态成功者赢得该任务，其余立即 abort。产物正确性不靠赛马本身
   * —— 批次后的统一硬门禁照旧把关；赛马是拿 token 换时间（等慢执行器的
   * 批次里，快者先交付）。输家静默：不进审计、不记 breaker、不进任务账，
   * 全组归因由赢家的 logDigest 承载（成员、各自结局与时长）。
   */
  raceRedundancy?: number;
  /**
   * 变体竞争（B4，2026-10-19）：>1 时该任务**顺序**派 N 个执行器（首选 +
   * 池中候选补齐，无第二候选时退回同一执行器），每个变体在独立窗口里就地跑：
   * 开窗备份（zone 内）→ 派发 → 捕获前向镜像 → 复位；批内全部任务落定后
   * 按 `rateVariant` 的回放评级裁决，赢家回放、其余整体丢弃，然后才进
   * BatchGuard 的批次仲裁。
   *
   * 与 `raceRedundancy` 的区别：赛马是并行抢时间、无写入隔离（同 zone 并发
   * 写是它的已知缺陷）；变体是顺序 + 存档隔离，拿时间换"同一起点上比较"
   * 与"输家可完整回退"。两者同时配置时本开关优先。默认 1 = 关闭。
   */
  variantCount?: number;
  /** 变体窗口的后端（platform 装配时与 BatchGuard 共用同一 SnapshotStore 实例）。 */
  variantStore?: VariantBackend;
  /** 回放评级回调；缺省（或 variantCount = 1）时变体路径整体关闭。 */
  rateVariant?: VariantRater;
  /**
   * 429 感知派发节流：一次 rate-limit 失败后，下一个排队任务延迟派发
   * （指数退避，封顶 rateLimitMaxBackoffMs），避免在配额墙上继续撞。
   */
  rateLimitBackoffMs?: number;
  /** 节流上限（默认 5 分钟）。 */
  rateLimitMaxBackoffMs?: number;
  /**
   * 取消探针（2026-10-13 活测修复）：节流等待分片检查它，叫停就抛 CancelledError。
   * 引擎在构造时用 `setShouldStop` 把自己的 cancelled 标志接进来。
   */
  shouldStop?: () => boolean;
  /** 节流可观测性：实际等待了多久、连续第几次限流。 */
  onThrottle?: (waitMs: number, streak: number) => void;
  /**
   * 循环输出检测（2026-10-11 竞品刷新，闭环 2026-10-02 遗留的 loop detection 软挂起项）。
   *
   * 每**一次派发**一个 `LoopDetector`：agent 的日志流里连续出现同一条长行
   * （默认 8 条、每条 ≥16 字符，逐字相同）即判定卡死空转——中止本 run、
   * digest 写明 `[loop]` 与那行内容，任务进修复轮。它抓的是心跳抓不到的
   * 那一半：idle 只管"不出声"，这里管"在出声但原地打转"。
   *
   * `false` 显式关闭；缺省 = 默认参数开启（threshold 8 / minLineLength 16）。
   * `createAgentLayer` 装配即生效；直接 `new Scheduler` 的旧测试没有传它，
   * 也吃同一默认——只是既有夹具的日志流都很短，碰不到阈值。
   */
  loopDetection?: LoopDetectionOptions | false;
  /**
   * per-agent 预算闸的可观测出口（2026-10-11 竞品刷新，学 paperclip 的
   * per-agent budget + throttling）：某 agent 的累计上报用量到达其 manifest
   * `limits.maxTokens` 后被跳过时触发。宿主可把它写进事件流/看板，让
   * "为什么没人接单"从猜测变成一条可读的记录。
   */
  onBudgetGate?: (agentId: string, used: number, cap: number) => void;
}

/**
 * Zone-isolating concurrent dispatcher: runs one batch of zone-disjoint tasks
 * across the available agent pool concurrently, collects each run to its
 * terminal event, and returns structured outcomes. When several agents are
 * available, tasks are distributed round-robin so the batch genuinely runs as
 * multi-agent parallel work.
 *
 * Unauthorized writes are handled once, after the batch settles, by `opts.guard`
 * (see `SchedulerOptions.guard`). An earlier third constructor argument took a
 * `ZoneGuard` and failed the whole batch on any out-of-zone change; it was
 * removed because no production assembly ever passed one — `platform.ts` is the
 * only wiring point and always passed `undefined`, so that branch could not run
 * while its tests kept passing (dead path kept alive by coverage).
 *
 * With `opts.router` + `opts.registry` the round-robin assignment is replaced
 * by capability routing (agent capability declaration → task role/zone/tags).
 * The legacy path stays reachable at any time: a pool in which no agent
 * declares capabilities routes exactly like before.
 */
export class Scheduler {
  private probeCache = new Map<string, Promise<boolean>>();
  /** Platform-wide concurrency gate (see `SchedulerOptions.maxParallelRuns`). */
  private running = 0;
  /**
   * 正在跑的 run → 它的句柄。`cancel()` 要能把它们真的掐掉，只设标志位的话
   * 外部 CLI 智能体会继续跑满自己的 runDeadline（默认 600s）并改文件。
   */
  private readonly liveRuns = new Map<string, RunHandle>();
  private slotWaiters: Array<() => void> = [];
  /** 429 节流：此前派发必须等到的时间戳（epoch ms）。 */
  private throttleUntil = 0;
  /** 连续 rate-limit 次数（成功一次即清零）。 */
  private rateLimitStreak = 0;
  private shouldStop: () => boolean = () => false;
  /**
   * 引擎的中止闸（2026-10-13 执行期 liveness）。`shouldStop` 只覆盖"下一次检查点"，
   * 而这个 signal 覆盖"已经在飞的那一跳"——两者互补，缺一不可：
   *
   * - `shouldStop` 是**轮询**：只在 acquireSlot / awaitThrottle / 分片睡眠里被问到，
   *   已经派发出去的 run 不会再回头问。
   * - `abortSignal` 是**中断**：随载荷一起交给适配器，run 从诞生那刻起就挂在闸上。
   *
   * 少了它，`cancel()` 里那一次性的 `abortInFlight()` 就成了唯一的收口手段，
   * "取消之后才排到的任务"和"派发返回后才取消"的任务都吃不到那一枪。
   */
  private abortSignal?: AbortSignal;

  /** 引擎接线用：把"本次 run 是否已被取消"接进节流等待（orchestrator 构造时调用）。 */
  setShouldStop(fn: () => boolean): void {
    this.shouldStop = fn;
  }

  /** 引擎接线用：把中止闸挂进来，随每次派发的载荷下发给适配器。 */
  setAbortSignal(signal: AbortSignal): void {
    this.abortSignal = signal;
  }
  /**
   * per-agent 用量账本（本调度器生命周期 = 一个 run）：key 是 agentId，
   * 值是事件流里累计的**上报** token 数。预算闸（admitBudget）的数据面。
   * CLI/HTTP 桥不报 usage 就没有账——与 run 级预算同一口径的诚实边界。
   */
  private readonly usageByAgent = new Map<string, number>();
  /** 本批 planPool 里因预算闸被跳过的 agent，按任务归档；miss digest 要说清"为什么没人"。 */
  private budgetSkippedByTask = new Map<string, Set<string>>();

  constructor(
    private adapters: AgentAdapter[],
    private preferredAgents: string[] = [],
    private opts: SchedulerOptions = {},
  ) {}

  private maxParallel(): number {
    const n = this.opts.maxParallelRuns ?? DEFAULT_MAX_PARALLEL_RUNS;
    return n <= 0 ? Number.POSITIVE_INFINITY : n;
  }

  private async acquireSlot(): Promise<void> {
    if (this.running < this.maxParallel()) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
  }

  /** FIFO hand-off: the slot transfers to the next waiter, so `running` cannot drift. */
  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.running -= 1;
  }

  /** Runs currently holding a slot; surfaced by the agents panel. */
  activeRuns(): number {
    return this.running;
  }

  /**
   * 请求中止所有在跑的 run（`OrchestratorEngine.cancel()` 的下游）。
   *
   * 逐个适配器单独处理：一个 abort 抛错不该让其余的继续跑。返回值是**成功请求
   * 中止的数量**，且本方法永不 reject —— 调用方是同步的 cancel，接不住异常。
   */
  async abortInFlight(): Promise<number> {
    let aborted = 0;
    for (const handle of [...this.liveRuns.values()]) {
      const adapter = this.findAdapter(handle.agentId);
      if (!adapter) continue;
      try {
        await adapter.abort(handle);
        aborted += 1;
      } catch {
        // abort 失败没有能收着它的地方：适配器自己不收口的话，run 会按自己的
        // 时限跑完。这里不报错是为了让其余在跑的 run 仍被中止。
      }
    }
    return aborted;
  }

  private probeCached(adapter: AgentAdapter): Promise<boolean> {
    let cached = this.probeCache.get(adapter.meta.id);
    if (!cached) {
      cached = adapter.probe().catch(() => false);
      this.probeCache.set(adapter.meta.id, cached);
    }
    return cached;
  }

  /** Drops cached probe results (all agents, or one) — call after register/unregister. */
  forgetProbe(agentId?: string): void {
    if (agentId === undefined) this.probeCache.clear();
    else this.probeCache.delete(agentId);
  }

  /** Live pool: the registry when present (so dynamic registration works), else the constructor list. */
  private pool(): AgentAdapter[] {
    return this.opts.registry ? this.opts.registry.activeAdapters() : this.adapters;
  }

  /**
   * 429 节流闸：拿到并发槽位后、真正派发前等待。持槽等待是有意的——
   * 节流的目的就是让后续排队任务一起延后，别在配额墙上继续撞。
   */
  private async awaitThrottle(): Promise<void> {
    const wait = this.throttleUntil - Date.now();
    if (wait > 0) {
      this.opts.onThrottle?.(wait, this.rateLimitStreak);
      // 分片等 + 每片检查取消（2026-10-13 活测修复）：节流指数退避封顶 5min，
      // 整段睡眠时一次 /cancel 要等满封顶才落地（实测 cancel 7 分钟没生效；
      // 规划期已修 brainCall，这里是执行期的同一处病）。
      let remaining = wait;
      while (remaining > 0) {
        if (this.shouldStop()) throw new CancelledError();
        const slice = Math.min(remaining, 1_000);
        await new Promise((r) => setTimeout(r, slice));
        remaining -= slice;
      }
    }
  }

  /** 根据刚结束的一次运行更新节流状态：rate-limit 指数退避，干净结果清零。 */
  private noteRateLimit(errorClass?: string): void {
    if (errorClass === "rate-limit") {
      this.rateLimitStreak += 1;
      const base = this.opts.rateLimitBackoffMs ?? 30_000;
      const cap = this.opts.rateLimitMaxBackoffMs ?? 300_000;
      this.throttleUntil = Date.now() + Math.min(base * 2 ** (this.rateLimitStreak - 1), cap);
    } else {
      this.rateLimitStreak = 0;
      this.throttleUntil = 0;
    }
  }

  private findAdapter(agentId: string): AgentAdapter | undefined {
    return this.pool().find((a) => a.meta.id === agentId);
  }

  /** Registered adapters ordered by settings preference; stable sort keeps registry order for the rest. */
  private candidates(): AgentAdapter[] {
    const rank = new Map(this.preferredAgents.map((id, i) => [id, i]));
    return [...this.pool()].sort(
      (x, y) =>
        (rank.get(x.meta.id) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(y.meta.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  /** All probing-true candidates, preference order first. */
  private async availableAgents(): Promise<AgentAdapter[]> {
    const candidates = this.candidates();
    const probes = await Promise.all(candidates.map((a) => this.probeCached(a)));
    return candidates.filter((_, i) => probes[i]);
  }

  /**
   * Probe-passing descriptors whose declared capabilities can serve the task.
   * Availability order (preference first) is preserved; the registry only
   * removes candidates it can prove unsuitable.
   */
  private descriptorsFor(task: Task, available: AgentAdapter[], requiredTags?: AgentAction[]): AgentDescriptor[] {
    const pool = available.map((a) => this.opts.registry?.get(a.meta.id) ?? wrapLegacyDescriptor(a));
    if (!this.opts.registry) return pool;
    const allowed = new Set(
      this.opts.registry.candidates({ task, requiredTags }).map((d) => d.manifest.id),
    );
    return pool.filter((d) => allowed.has(d.manifest.id));
  }

  /**
   * Assigns one adapter per task, in batch order. Legacy behaviour (no router,
   * or an all-v1 pool) is unchanged: `available[index % n]`.
   */
  private async planPool(
    tasks: Task[],
    preferredAgentId?: string,
    taskFailures?: (taskId: string) => ReadonlyMap<string, number> | undefined,
  ): Promise<Array<AgentAdapter | undefined>> {
    this.budgetSkippedByTask = new Map();
    if (preferredAgentId) {
      const exact = this.findAdapter(preferredAgentId);
      if (!exact) return tasks.map(() => undefined);
      const ok = await this.probeCached(exact);
      if (!ok) return tasks.map(() => undefined);
      // 点名路径也要过并发闸：点名是显式意图，但 maxConcurrency 是能力声明，
      // 连续点名的第 N 个任务不能把它打穿。满载时不静默改派别人（那违背点名
      // 语义），如实报 no-agent，交给修复轮在 agent 空闲后重试。
      const planned = new Map<string, number>();
      return tasks.map(() => {
        const d = this.opts.registry?.get(exact.meta.id);
        if (d && !d.inferredLegacy) {
          if ((planned.get(exact.meta.id) ?? 0) >= d.capabilities.maxConcurrency) return undefined;
        }
        planned.set(exact.meta.id, (planned.get(exact.meta.id) ?? 0) + 1);
        return exact;
      });
    }
    const available = await this.availableAgents();
    if (available.length === 0) return tasks.map(() => undefined);
    const router = this.opts.router;
    if (!router) {
      return tasks.map(
        (task, i) => this.admitBudget(this.admitBreaker(available[i % available.length]!, available), task.id, available),
      );
    }

    const inflight = new Map<string, number>();
    return tasks.map((task, i) => {
      const candidates = this.descriptorsFor(task, available);
      const decision = router.assign({
        task,
        index: i,
        candidates,
        inflight,
        preferredAgents: this.preferredAgents,
        taskFailures: taskFailures?.(task.id),
      });
      this.opts.onRouting?.(decision, task);
      // Never route worse than the legacy pool: an unassignable task falls back
      // to round-robin rather than failing with "no agent available".
      const wanted =
        (decision.agentId ? available.find((a) => a.meta.id === decision.agentId) : undefined) ??
        available[i % available.length];
      const picked = this.admitConcurrency(
        this.admitBreaker(this.admitBudget(wanted, task.id, available), available),
        inflight,
        available,
      );
      if (picked) inflight.set(picked.meta.id, (inflight.get(picked.meta.id) ?? 0) + 1);
      return picked;
    });
  }

  /**
   * Circuit-breaker admission: an agent whose circuit is open is skipped, and a
   * half-open circuit admits exactly one probe. When the chosen agent is
   * blocked, the first admissible alternative in the pool takes the task.
   */
  private admitBreaker(
    wanted: AgentAdapter | undefined,
    available: AgentAdapter[],
  ): AgentAdapter | undefined {
    const breaker = this.opts.breaker;
    if (!wanted) return undefined;
    if (!breaker) return wanted;
    if (breaker.allow(wanted.meta.id)) return wanted;
    return available.find((a) => a.meta.id !== wanted.meta.id && breaker.allow(a.meta.id));
  }

  /**
   * 预算闸（2026-10-11 竞品刷新，学 paperclip 的 per-agent budget + throttling）：
   * manifest `limits.maxTokens` 声明单个执行器一个 run 里可烧的**上报**用量
   * 上限，累计上报到达后本 run 不再接新单。节流的是**派单**，不是杀 run——
   * 在途的自然跑完，单次调用可穿透（与 run 级 `maxTokensPerRun` 同为软上限）。
   *
   * 排在 `admitBreaker` 之后链式兜底：熔断选出的替代者若也已超预算，
   * 在此再让一次位；替代候选同时要求熔断可接（不把 open 的 agent 捡回来）。
   * 点名路径不经过本闸——与熔断同语义：显式意图优先于能力闸。
   * 跳过动作通过 `onBudgetGate` 可观测，并记入 miss digest 的归因。
   */
  private admitBudget(
    wanted: AgentAdapter | undefined,
    taskId: string,
    available: AgentAdapter[],
  ): AgentAdapter | undefined {
    if (!wanted) return undefined;
    const capOf = (id: string): number | undefined => this.opts.registry?.get(id)?.limits.maxTokens;
    const underCap = (id: string): boolean => {
      const cap = capOf(id);
      return cap === undefined || (this.usageByAgent.get(id) ?? 0) < cap;
    };
    if (underCap(wanted.meta.id)) return wanted;
    this.opts.onBudgetGate?.(
      wanted.meta.id,
      this.usageByAgent.get(wanted.meta.id) ?? 0,
      capOf(wanted.meta.id)!,
    );
    let skips = this.budgetSkippedByTask.get(taskId);
    if (!skips) {
      skips = new Set();
      this.budgetSkippedByTask.set(taskId, skips);
    }
    skips.add(wanted.meta.id);
    const breaker = this.opts.breaker;
    return available.find(
      (a) =>
        a.meta.id !== wanted.meta.id && underCap(a.meta.id) && (!breaker || breaker.allow(a.meta.id)),
    );
  }

  /**
   * Concurrency admission: a declared agent at capacity takes no more tasks in
   * this batch. The router already filters saturated candidates, but this gate
   * carries real weight on two paths that bypass scoring entirely — the
   * round-robin fallback (`?? available[i % n]`, which would otherwise hand a
   * "no one available" decision straight back to the saturated agent) and any
   * future caller that picks without routing. It is the scheduler-side twin of
   * the registry's hard filter, not a redundant re-check.
   *
   * 2026-09-26 实弹演习实测：maxConcurrency=1 的 loomy 同批接下 t1/t2 两单 ——
   * load 评分是软惩罚（-10/单位），压不过优先级/专属区的分差。
   */
  private admitConcurrency(
    wanted: AgentAdapter | undefined,
    inflight: ReadonlyMap<string, number>,
    available: AgentAdapter[],
  ): AgentAdapter | undefined {
    return admitConcurrency(wanted, inflight, available, this.opts.registry);
  }

  async runBatch(
    tasks: Task[],
    projectRoot: string,
    opts?: {
      preferredAgentId?: string;
      repairOf?: Map<string, { round: number; errorLogDigest: string }>;
      /**
       * 本任务此前的失败账（agentId → 次数），喂给路由做同任务换线
       * （见 `RouteContext.taskFailures`）。宿主从 run 履历算，调度器自己
       * 看不到跨批历史。缺省 = 无账可查，路由行为与从前一致。
       */
      taskFailures?: (taskId: string) => ReadonlyMap<string, number> | undefined;
    },
  ): Promise<DispatchOutcome[]> {
    const zones = tasks.map((t) => t.zone);
    // 互斥的是**重叠**，不是同名。原判定只做字符串全等，于是 `src` 与 `src/util`
    // 可以同批并发写同一个目录 —— 而越权检测看不见它：每一条写入都落在本批某个
    // zone 之内，`BatchGuard` 会放过去。全等只是重叠的一个特例。
    for (let i = 0; i < zones.length; i += 1) {
      for (let j = i + 1; j < zones.length; j += 1) {
        if (zonesOverlap(zones[i], zones[j])) {
          throw new Error(`zone conflict inside batch: 「${zones[i]}」与「${zones[j]}」重叠`);
        }
      }
    }

    const agentPool = await this.planPool(tasks, opts?.preferredAgentId, opts?.taskFailures);
    // [realcap 2026-12-13] 容量分波：同批任务数超过池总并发时，超额任务此前
    // 直接判 no-agent 失败、靠重修轮重试 —— 任务数 > 总并发×(重修轮+1) 时
    // 全部任务即使都能成功也永远交付不了（实测 1 个 maxConcurrency=4 的
    // 执行器 + 13 个独立任务 + 1 轮重修：8 个完成、5 个从未被派发即判失败）。
    // 满载是排队问题不是失败：本波能派的先派，落定后剩余任务在同一批内
    // 重新规划下一波（guard 按波结算，越权归因反而更细）。一波都派不出去
    // （无合格执行器/预算耗尽）时不分波，照旧如实 no-agent，不会空转。
    const assignedIdx = tasks.map((_, i) => i).filter((i) => agentPool[i]);
    if (assignedIdx.length > 0 && assignedIdx.length < tasks.length) {
      const pendingIdx = tasks.map((_, i) => i).filter((i) => !agentPool[i]);
      const wave = await this.runBatch(assignedIdx.map((i) => tasks[i]!), projectRoot, opts);
      const rest = await this.runBatch(pendingIdx.map((i) => tasks[i]!), projectRoot, opts);
      const merged: DispatchOutcome[] = new Array(tasks.length);
      assignedIdx.forEach((taskIdx, k) => { merged[taskIdx] = wave[k]!; });
      pendingIdx.forEach((taskIdx, k) => { merged[taskIdx] = rest[k]!; });
      return merged;
    }
    // 项目约定（B3）：每次 runBatch 现读一次（项目根的 OX.md / AGENTS.md）。
    // 局部常量而不是实例字段 —— 批内 jobs 并发跑，字段会被后一个批覆盖。
    //
    // 规划备忘（2026-10-25）与约定同一个读取点：执行期的任务描述里也要带"这一版
    // 决定了什么"，否则执行者只看到任务书、看不到取舍，会按自己的理解重推一遍。
    // 两者走 `composeBackground` 共用总预算 —— 执行期没有外部上下文，
    // 但"背景最多占多少"这条线必须与规划期是同一条。
    const backgroundBlock = composeBackground(
      [
        { label: "项目约定", text: formatConventionsBlock(readProjectConventions(projectRoot).files) },
        { label: "规划备忘", text: formatPlanMemoBlock(readPlanMemo(projectRoot).content ?? "") },
      ],
      MAX_BACKGROUND_CHARS,
    );
    const guard = this.opts.guard;
    // `guard` 与它开出的 `scope` 是同生共死的：要么都有，要么都没有。
    // 打成一对之后，收尾处只需要判一次真值。
    //
    // 原先写成 `if (scope && guard)`，两个条件互为蕴含（guard 存在则 scope
    // 必是 `begin` 返回的对象），属于冗余合取项 —— 改成 `||` 与原文完全等价，
    // 于是变异测试永远杀不掉它。按「能简化就简化」处理。
    const settlement = guard
      ? {
          guard,
          scope: await guard.begin(
            `batch-${Date.now().toString(36)}-${process.pid}-${(dispatchSeq += 1)}-${tasks.map((t) => t.id).join("_")}`,
            projectRoot,
            zones,
          ),
        }
      : null;

    // 变体计划槽：jobs 并发跑，各自把"要裁决的任务"写进自己那格（任务序）；
    // 裁决在全部 job 落定后按序进行 —— 批状态必须静止，回放评级才可比。
    const variantPlans: Array<VariantTaskPlan | undefined> = new Array(tasks.length).fill(undefined);
    const variantCount = Math.max(1, Math.floor(this.opts.variantCount ?? 1));
    // 三件套齐了才开变体路径：开关 > 1、窗口后端在、评级回调在。缺一 = 关闭。
    const variantMode =
      variantCount > 1 && this.opts.variantStore !== undefined && this.opts.rateVariant !== undefined;

    const jobs = tasks.map(async (task, i) => {
      const preferred = agentPool[i];
      if (!preferred) {
        const skips = this.budgetSkippedByTask.get(task.id);
        const miss: DispatchOutcome = {
          taskId: task.id,
          ok: false,
          logDigest:
            skips && skips.size > 0
              ? `no agent available（预算闸跳过：${[...skips].join("、")} 的上报用量已到 limits.maxTokens）`
              : "no agent available",
          events: [],
          errorClass: "no-agent",
        };
        this.opts.onRunComplete?.(miss, task);
        return miss;
      }
      const repair = opts?.repairOf?.get(task.id);
      // 平台契约模板强制注入：每个执行者（无论哪家智能体）都必须收到统一的
      // 语义条款，堵住"description 没写清 → 各自发明口径"的漂移来源。
      // 带标记检查，避免重修轮重复拼接。
      //
      // 顺序（B3 起）：任务描述 → **项目约定** → 平台契约 → 操作者附言。
      // 约定是背景（先于合同读），契约是强制条款（必须最后压住），附言是
      // run 级最新纠偏。约定块自己也声明"不覆盖契约"。
      const baseDesc = task.description ?? "";
      const withConventions =
        backgroundBlock === "" ? baseDesc : `${baseDesc}\n\n${backgroundBlock}`;
      const withContract = withConventions.includes(CONTRACT_MARKER)
        ? withConventions
        : `${withConventions}\n\n${CONTRACT_MARKER}\n${STANDARD_CONTRACT_RULES}`;
      // 操作者附言（C2）拼在契约**之后**：契约条款块恒在附言上方，附言块自己
      // 也写着"不得覆盖契约"。空附言不产块 —— 没有一个字的改动不该出现。
      const noteBlock = buildOperatorNoteBlock(task.operatorNote ?? "");
      const description = noteBlock === "" ? withContract : `${withContract}\n${noteBlock}`;

      const startedAt = Date.now();
      // 载荷构造器在三条路径（单派发 / 赛马 / 变体）间共用：每次调用生成独立
      // runId —— 同任务的多个成员不能共用 runId，适配器按它归账。
      const buildPayload = (): TaskPayload => ({
        runId: `${task.id}-${Date.now()}-${i}-${(dispatchSeq += 1)}`,
        taskId: task.id,
        title: task.title,
        description,
        zone: task.zone,
        projectRoot,
        repairContext: repair,
        // 中止闸随载荷下发：run 一诞生就挂在引擎的 cancel 上，不等 abortInFlight 补枪。
        signal: this.abortSignal,
      });

      // —— 变体竞争路径（B4）：接管本任务，赛马与单派发分支都不走。
      if (variantMode) {
        const { placeholder, plan } = await this.runVariantGroup(
          task,
          i,
          preferred,
          projectRoot,
          buildPayload,
          variantCount,
          startedAt,
        );
        variantPlans[i] = plan;
        return placeholder;
      }

      // 任务级冗余赛马（§5.3）：redundancy > 1 时同任务派 N 个不同执行器并行，
      // 第一个到终态成功者赢，其余 abort。redundancy = 1 保持单派发路径不变。
      // 成员从**整个可用池**取（agentPool 是 per-task 首选分配，单任务批拿不到
      // 第二个执行器）；probe 已在 planPool 里做过，这里直接用同池候选。
      const redundancy = Math.max(1, Math.floor(this.opts.raceRedundancy ?? 1));
      const extras: AgentAdapter[] = [];
      if (redundancy > 1) {
        for (const a of await this.availableAgents()) {
          if (extras.length >= redundancy - 1) break;
          if (a.meta.id !== preferred.meta.id) extras.push(a);
        }
      }
      const members: AgentAdapter[] = [preferred, ...extras].slice(0, redundancy);
      // onRunStart 是组级事实（审计 run-start 一条）：planned 归因记首选执行者，
      // 实际赢家由 run-end 承载 —— 与"start 计划 / end 实际"的既有语义一致。
      this.opts.onRunStart?.(members[0]!.meta.id, task);

      if (members.length === 1) {
        return await this.dispatchOne(members[0]!, task, buildPayload(), { startedAt });
      }

      // 赛马组：全部成员并发派发，逐个等到终态；首个 ok 者赢。
      // 全员 silent：通知（onRunComplete / breaker / 限流记账）由编排层统一发，
      // 输家被中止不是执行器的错，也不能让 aborted 事实污染看板恢复语义。
      const entries = members.map((agent) => {
        const handleRef: { current?: RunHandle } = {};
        const p = this.dispatchOne(agent, task, buildPayload(), {
          handleRef,
          silent: true,
        }).then((outcome) => ({ agent, handleRef, outcome }));
        return { agent, handleRef, p };
      });

      const pending = new Set(entries.map((e) => e.p));
      const failures: string[] = [];
      let winner: { agent: AgentAdapter; outcome: DispatchOutcome } | undefined;
      while (pending.size > 0 && !winner) {
        const settled = await Promise.race([...pending].map(async (p) => ({ p, r: await p })));
        pending.delete(settled.p);
        if (settled.r.outcome.ok) {
          winner = { agent: settled.r.agent, outcome: settled.r.outcome };
          break;
        }
        // 到终态的失败者：真实失败，照记 breaker 与限流账。
        this.opts.breaker?.record(settled.r.agent.meta.id, false);
        this.noteRateLimit(settled.r.outcome.errorClass);
        failures.push(
          `${settled.r.agent.meta.id}: ${(settled.r.outcome.logDigest || "无日志").slice(0, 200)}`,
        );
      }

      if (winner) {
        // 赢家确定：其余成员立即 abort（killTree），并排空它们的 collect 让
        // 适配器内部状态归位。
        const losers: string[] = [];
        await Promise.all(
          entries
            .filter((e) => e.agent.meta.id !== winner!.agent.meta.id)
            .map(async (e) => {
              const handle = e.handleRef.current;
              if (handle) {
                const adapter = this.findAdapter(handle.agentId);
                try {
                  await adapter?.abort(handle);
                } catch {
                  // abort 是尽力而为；失败不影响赢家交付
                }
                const tail = await this.collectToTerminal(handle, task.id).catch(() => undefined);
                losers.push(`${e.agent.meta.id}: ${tail && tail.ok ? "完赛（晚于赢家）" : "已中止"}`);
              } else {
                // 还卡在 throttle/dispatch 阶段，没有 handle 可中止：排空即弃。
                losers.push(`${e.agent.meta.id}: 未完赛（派发阶段）`);
                await e.p.catch(() => undefined);
              }
            }),
        );
        this.opts.breaker?.record(winner.agent.meta.id, true);
        this.noteRateLimit(winner.outcome.errorClass);
        const digest = [
          `[赛马] 成员：${members.map((m) => m.meta.id).join("、")}`,
          ...losers.map((l) => `[赛马] 输家 ${l}`),
          winner.outcome.logDigest,
        ]
          .filter(Boolean)
          .join("\n");
        const withMeta: DispatchOutcome = { ...winner.outcome, logDigest: digest };
        this.opts.onRunComplete?.(withMeta, task);
        return withMeta;
      }

      // 全员失败：汇总一份失败 outcome（进重修），errorClass 取最后一个。
      const last = entries[entries.length - 1]!;
      const lastOutcome = (await last.p.catch(() => undefined))?.outcome;
      const summary: DispatchOutcome = {
        taskId: task.id,
        ok: false,
        logDigest: [`[赛马] 全部 ${members.length} 个执行器失败：`, ...failures].join("\n"),
        events: [],
        agentId: last.agent.meta.id,
        durationMs: Date.now() - startedAt,
        errorClass: lastOutcome?.errorClass ?? "unknown",
      };
      this.opts.onRunComplete?.(summary, task);
      return summary;
    });
    const outcomes = await Promise.all(jobs);

    // 变体裁决（B4）：批状态已静止，按任务序回放评级、定赢家、回放赢家/丢弃
    // 落选者。必须在 guard.settle **之前** —— 批次仲裁与存档看到的是赢家落盘
    // 后的状态，落选变体的写入一分钟都不能混进批账。
    const settled = variantMode
      ? await this.adjudicateVariants(variantPlans, outcomes, projectRoot)
      : outcomes;

    // Zone violations are detected, rolled back and adjudicated by the guard.
    // Without one there is no post-batch check at all: the sandbox still
    // fail-closes every individual write, but nothing can attribute an
    // unauthorized write to the batch that caused it.
    if (settlement) {
      const verdict = await settlement.guard.settle(settlement.scope, settled);
      return verdict.outcomes;
    }
    return settled;
  }

  /**
   * 变体组：顺序派发 N 个成员，每个成员一个独立窗口（备份 → 派发 → 捕获 →
   * 复位）。成员 silent（通知/账目由裁决层统一发，与赛马同一套口径）。
   *
   * 返回 `placeholder`（最后一个成员的原始结局，裁决后会被替换 —— 若裁决
   * 阶段因取消中断，任务结局本就不该被消费）与供批末裁决的计划。
   */
  private async runVariantGroup(
    task: Task,
    taskIndex: number,
    preferred: AgentAdapter,
    projectRoot: string,
    buildPayload: () => TaskPayload,
    variantCount: number,
    startedAt: number,
  ): Promise<{ placeholder: DispatchOutcome; plan: VariantTaskPlan }> {
    const store = this.opts.variantStore!;
    const members: AgentAdapter[] = [preferred];
    for (const a of await this.availableAgents()) {
      if (members.length >= variantCount) break;
      if (members.some((m) => m.meta.id === a.meta.id)) continue;
      members.push(a);
    }
    // 无第二候选：按拍板口径退回同一执行器补齐（采样层面的第二次机会）。
    while (members.length < variantCount) {
      members.push(preferred);
    }

    this.opts.onRunStart?.(members[0]!.meta.id, task);
    const slots: VariantSlot[] = [];
    for (let v = 0; v < members.length; v += 1) {
      const member = members[v]!;
      const win = await store.beginWindow({
        runId: `v-${task.id}-${v}-${Date.now().toString(36)}-${taskIndex}-${(dispatchSeq += 1)}`,
        root: projectRoot,
        zone: task.zone,
      });
      const slot: VariantSlot = { win };
      slots.push(slot);
      try {
        slot.outcome = await this.dispatchOne(member, task, buildPayload(), {
          silent: true,
          startedAt,
        });
      } catch (err) {
        // 取消等异常：在途窗口先收回派发前，原样上抛；收得回的窗口照常收尾
        // （丢备份），收不回的那一个把备份留在盘上保现场 —— 不给裁决层递半成品。
        const reset = await store.revert(slot.win).then(
          () => true,
          () => false,
        );
        const droppable = slots.slice(0, -1);
        if (reset) droppable.push(slot);
        for (const s of droppable) await store.finish(s.win);
        throw err;
      }
      slot.capture = store.capture(win, { variantIndex: v, agentId: member.meta.id });
      // 变体成员逐条如实记账（与单派发同一语义）：终态失败是真实失败，照记
      // breaker 与限流账；"输给裁决"发生在批次后，不是执行失败，不在此记账。
      this.opts.breaker?.record(member.meta.id, slot.outcome.ok);
      this.noteRateLimit(slot.outcome.errorClass);
      if (!slot.capture.replayable) {
        // 前向镜像失败：现场保留（不复位），中止后续变体 —— 已经写下的东西
        // 还原不了，硬还原只会把交付弄丢。裁决层据此走"保留现场"降级路径。
        break;
      }
      // 复位到派发前：下一变体在同一起点起跑（顺序就地）。
      await store.revert(win);
    }
    const placeholder = slots[slots.length - 1]!.outcome!;
    return { placeholder, plan: { task, slots } };
  }

  /**
   * 批末变体裁决（按任务序）：逐任务交给 `adjudicateOne`。变体批次里"无人
   * 可用"的任务没有窗口（计划槽缺位），结局原样放行。
   */
  private async adjudicateVariants(
    plans: Array<VariantTaskPlan | undefined>,
    outcomes: DispatchOutcome[],
    projectRoot: string,
  ): Promise<DispatchOutcome[]> {
    const final = [...outcomes];
    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      if (plan) {
        final[i] = await this.adjudicateOne(plan, projectRoot);
      }
    }
    return final;
  }

  /**
   * 单任务裁决：逐变体回放评级（apply → rate → revert），确定性排序出赢家，
   * 回放赢家并清场。评级/回放中任何异常都要先把现场收回派发前再上抛。
   *
   * 收尾纪律（finally 里的 `finish`）：只有**确定已复位**的窗口才丢弃备份
   * 目录。前向镜像失败（`keep` = sticky）或回退失败的窗口把备份留在盘上 ——
   * 现场比干净重要，收尾统一走 `finishWindows` 的豁免名单，不做二次判断。
   */
  private async adjudicateOne(plan: VariantTaskPlan, projectRoot: string): Promise<DispatchOutcome> {
    const store = this.opts.variantStore!;
    const { task, slots } = plan;
    /** 可能未复位的窗口（镜像失败 / 回退失败）：跳过收尾，备份留盘保现场。 */
    let keep: VariantSlot | undefined;
    /** 已回放、尚未复位收口的窗口：异常时按它补一次复位。 */
    let applied: VariantSlot | undefined;
    try {
      const sticky = slots.find((s) => s.capture !== undefined && !s.capture.replayable);
      if (sticky) {
        // 前向镜像失败：现场已保留（该窗口未复位），后续变体已中止；不评级、
        // 不回放 —— 降级成"单派发"语义，把事实写进 digest。
        keep = sticky;
        const out = sticky.outcome!;
        const merged: DispatchOutcome = {
          ...out,
          logDigest: [
            `[变体] 第 ${sticky.capture!.variantIndex + 1}/${slots.length} 个变体前向镜像失败，` +
              `中止后续变体并保留现场（不裁决）：${sticky.capture!.note ?? "原因未知"}`,
            out.logDigest,
          ]
            .filter(Boolean)
            .join("\n"),
        };
        this.opts.onRunComplete?.(merged, task);
        return merged;
      }

      const rated: Array<{ slot: VariantSlot; rate: VariantRateResult }> = [];
      for (const slot of slots) {
        if (this.shouldStop()) throw new CancelledError();
        applied = slot;
        store.apply(slot.win, slot.capture!);
        const rate = await this.rateWith(task, slot, projectRoot);
        // 无论评级成败都复位：下一变体在同一起点上回放。
        await store.revert(slot.win);
        applied = undefined;
        rated.push({ slot, rate });
      }

      const winner = [...rated].sort((a, b) =>
        compareVariantRank(
          { rate: a.rate, variantIndex: a.slot.capture!.variantIndex },
          { rate: b.rate, variantIndex: b.slot.capture!.variantIndex },
        ),
      )[0]!;
      // 赢家回放完即"终态落盘"：撤掉豁免，让收尾照常丢弃它的备份。
      applied = winner.slot;
      store.apply(winner.slot.win, winner.slot.capture!);
      applied = undefined;
      const merged: DispatchOutcome = {
        ...winner.slot.outcome!,
        logDigest: [
          `[变体] 共 ${slots.length} 个变体（顺序就地 + 批末回放裁决）`,
          ...rated.map(
            ({ slot, rate }) =>
              `[变体] #${slot.capture!.variantIndex} ${slot.capture!.agentId ?? "?"} ` +
              `${slot.outcome!.ok ? "派发成功" : "派发失败"} · 门 ${rate.passed}/${rate.total}` +
              `${rate.firstFailIndex === null ? "" : `（首败第 ${rate.firstFailIndex + 1} 门）`} · ` +
              `变更 ${slot.capture!.changes.length} 文件 · ${rate.summary}` +
              (slot === winner.slot ? " ← 赢家（已回放）" : "（已回退）"),
          ),
          winner.slot.outcome!.logDigest,
        ]
          .filter(Boolean)
          .join("\n"),
      };
      this.opts.onRunComplete?.(merged, task);
      return merged;
    } catch (err) {
      // 取消/异常：把已回放未收口的窗口收回派发前再上抛；收不回的窗口
      // 转入收尾豁免，备份留盘。
      if (applied) {
        try {
          await store.revert(applied.win);
          applied = undefined;
        } catch {
          keep = applied;
        }
      }
      throw err;
    } finally {
      await this.finishWindows(store, slots, keep);
    }
  }

  /** 评级：回调抛错 = 没资格当赢家（passed = -1），不改派发本身的成败。 */
  private async rateWith(
    task: Task,
    slot: VariantSlot,
    projectRoot: string,
  ): Promise<VariantRateResult> {
    try {
      return await this.opts.rateVariant!(
        task,
        slot.capture!.variantIndex,
        slot.capture!.agentId,
        projectRoot,
      );
    } catch (err) {
      return {
        passed: -1,
        total: 0,
        firstFailIndex: null,
        summary: `评级失败：${(err as Error).message}`,
      };
    }
  }

  /** 收尾：丢弃各窗口的备份目录；`keep`（未复位/镜像失败）的窗口跳过。 */
  private async finishWindows(
    store: VariantBackend,
    slots: readonly VariantSlot[],
    keep?: VariantSlot,
  ): Promise<void> {
    for (const slot of slots) {
      if (slot === keep) continue;
      await store.finish(slot.win);
    }
  }

  /**
   * 单次派发的执行本体：并发闸 → 派发 → 收集到终态。`silent` 模式（赛马成员）
   * 不发 onRunComplete、不记 breaker、不记限流 —— 通知职责上移到赛马编排层，
   * 输家的 aborted 终态不能污染任务账与看板恢复语义。`handleRef`（可选）让
   * 赛马编排层在派发返回后立刻拿到句柄，赢家确定时才能中止还在飞的输家。
   */
  private async dispatchOne(
    agent: AgentAdapter,
    task: Task,
    payload: TaskPayload,
    opts?: {
      silent?: boolean;
      handleRef?: { current?: RunHandle };
      startedAt?: number;
    },
  ): Promise<DispatchOutcome> {
    const silent = opts?.silent ?? false;
    const startedAt = opts?.startedAt ?? Date.now();
    // Platform-wide concurrency cap: the pool may be wide, but the provider
    // quota is not. Held for the whole run, released in `finally`.
    await this.acquireSlot();
    let handle: RunHandle | undefined;
    try {
      await this.awaitThrottle();
      handle = await agent.dispatch(payload);
      if (opts?.handleRef) opts.handleRef.current = handle;
      this.liveRuns.set(handle.runId, handle);
      // 活性起点：派发成功即"活着"，此后每条 agent 事件续约（见 collectToTerminal）。
      this.opts.onTaskActivity?.(task.id, startedAt);
      // 循环输出检测：每**一次派发**一个检测器（作用域 = 单 run，天然不跨批、
      // 不跨任务，无需任何 reset 接线）。`false` = 显式关闭。
      const loopDetector = createLoopDetector(this.opts.loopDetection);
      const outcome = await this.collectToTerminal(handle, task.id, loopDetector);
      const withMeta: DispatchOutcome = {
        ...outcome,
        agentId: agent.meta.id,
        durationMs: Date.now() - startedAt,
        ...(outcome.ok ? {} : { errorClass: classifyFailure(outcome.logDigest) }),
      };
      if (!silent) {
        this.opts.breaker?.record(agent.meta.id, withMeta.ok);
        this.noteRateLimit(withMeta.errorClass);
        this.opts.onRunComplete?.(withMeta, task);
      }
      return withMeta;
    } catch (err) {
      // 取消不是派发失败（2026-10-13）：awaitThrottle 在节流等待期间被叫停时抛
      // CancelledError。把它当成任务失败会污染 breaker 与限流账，还会让 runBatch
      // 以"任务全失败"收尾而不是以取消收尾 —— 原样上抛，交给引擎的取消路径。
      if (isCancelled(err)) throw err;
      const failed: DispatchOutcome = {
        taskId: task.id,
        ok: false,
        logDigest: `dispatch failed: ${(err as Error).message}`,
        events: [],
        agentId: agent.meta.id,
        durationMs: Date.now() - startedAt,
        errorClass: classifyFailure((err as Error).message) || "unknown",
      };
      // Exactly one record per failed dispatch. `recordFailure` increments
      // `consecutiveFailures`, so a second call here would open a
      // threshold-3 circuit after 2 independent failures instead of 3.
      if (!silent) {
        this.opts.breaker?.record(agent.meta.id, false);
        this.noteRateLimit(failed.errorClass);
        this.opts.onRunComplete?.(failed, task);
      }
      return failed;
    } finally {
      if (handle) this.liveRuns.delete(handle.runId);
      this.releaseSlot();
    }
  }

  private async collectToTerminal(
    handle: RunHandle,
    taskId: string,
    loopDetector?: LoopDetector,
  ): Promise<DispatchOutcome> {
    const adapter = this.findAdapter(handle.agentId);
    if (!adapter) {
      return { taskId, ok: false, logDigest: `agent ${handle.agentId} 已不在池中（可能已注销）`, events: [] };
    }
    const logs: string[] = [];
    let terminalOk = false;
    for await (const event of adapter.collect(handle)) {
      // 每条事件都是一次"活着"的证明（含失败事件——失败了也该显示，而不是静默）。
      this.opts.onTaskActivity?.(taskId, Date.now());
      // 用量账本：任何事件上执行器自报的 usage 都计入（终态事件带的是本 run 累计值）。
      if (event.usage?.tokens !== undefined && event.usage.tokens > 0) {
        this.usageByAgent.set(handle.agentId, (this.usageByAgent.get(handle.agentId) ?? 0) + event.usage.tokens);
      }
      if (event.kind === "log") {
        // Observation surface of the cross-action state machine: what the
        // agent did (installs, publishes, pushes) betrays itself in its log.
        this.opts.actionGate?.observe(event.text);
        // 循环输出检测：判定卡死即中止本 run（abort 是尽力而为——失败也照样
        // 收口，适配器自己的 deadline 还在兜底）。digest 里写明 `[loop]` 与
        // 触发的那行内容，让"为什么败"可直接读，classifyFailure 据此归 "loop"。
        if (loopDetector) {
          const finding = loopDetector.observe(event.text);
          if (finding) {
            try {
              await adapter.abort(handle);
            } catch {
              // 中止被拒：不再等待，deadline/idle 仍在兜底
            }
            logs.push(
              `[loop] 连续 ${finding.count} 条相同输出，判定卡死空转，已中止本 run：${finding.repeatedLine.slice(0, 120)}`,
            );
            break;
          }
        }
        logs.push(event.text);
      } else if (event.kind === "completed") {
        terminalOk = true;
        break;
      } else if (event.kind === "failed" || event.kind === "aborted") {
        logs.push(event.text);
        break;
      }
    }
    return { taskId, ok: terminalOk, logDigest: digest(logs.join("\n")), events: [] };
  }
}

/** Keep the head and tail of long logs; error summaries usually live in the tail. */
export function digest(log: string, maxLen = 4000): string {
  const clean = log.trim();
  if (clean.length <= maxLen) return clean;
  const half = Math.floor(maxLen / 2);
  return `${clean.slice(0, half)}\n...[truncated]...\n${clean.slice(-half)}`;
}
