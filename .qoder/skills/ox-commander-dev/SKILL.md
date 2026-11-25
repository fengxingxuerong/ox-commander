---
name: ox-commander-dev
description: 在 OxCommander 仓库（多智能体编排平台：Electron 桌面端 + headless JSONL CLI，TypeScript / React18 / Zustand / vitest）内改代码、修缺陷、加功能或做验收时使用。凡触及 electron/、shared/、headless/、src/、scripts/、agents.d/ 或 package.json 的改动，以及涉及 npm run verify、变异测试白名单、check:unwired 接线、zone 互斥、沙箱路径判定、线路池的判定，先加载本 skill。它给出唯一门禁的逐段机制（37 段）、会让门禁静默变红的行号锚点、win32 与 POSIX 分支差异，以及 README 与代码不一致的已知口径。
---

# OxCommander 开发

## Overview

这个仓库的门禁系统比多数项目强，而它的**约定几乎都只写在代码注释里**：改错一行注释能让变异位点数变化，
加一个只被测试引用的导出能让 `check:unwired` 红，在 `electron/sandbox/` 里插几行会让等价白名单的行号锚点漂移。
先按本 skill 定档，再动手。

三条最容易踩的硬事实：

1. **唯一验收入口是 `npm run verify`，只认退出码**（37 段串联，首段失败即中断）。
   本机实测基线：EXIT 0 / 37 段 / 用例数**现查**（`npm test` 末尾那行 `Tests`；2026-10-06 实测 1726 通过 + 9 跳过。
   2026-09-25 同日曾报 1020/1033 —— 那是"测试文件互相 import"把一份夹具的用例注册了两次，`check:tests-collected` 现在会拦它）。
   **第 1 段是 `check:residue`**（强杀自愈）：工作区留着活体变异体时，它还原并 exit 2 —— 别跳过它，
   残留不会让门禁红在相关处，而是把 `npm test` 砸成 4.6GB 堆 OOM 后挂住。
2. **`verify` 里的变异档是最弱的**：`mutation:quick` = `--tier=1 --limit=1`，每个 tier-1 目标只跑 1 个
   aggregate 变异。它过了**不等于**"每处位点都有断言"——那要 `npm run mutation:audit`（site 口径全位点，CI 实测 16 min）。
3. **README 的数字会过时**（历史上它报过 15 步 / 930、996、1142、1589 这些数，全部随链增长而过期；
   2026-10-06 起这几个数由 `check:doc-claims` 对实物核：段数取自 `package.json`，用例数取自
   `vitest list`。**任何数字现跑现查**这句话仍然成立 —— 门禁只是保证文档不再比实物强）。

## 铁律

- **改这些文件前先查行号锚点**：`electron/sandbox/kill-tree.ts`(:37)、`path-policy.ts`(:92)、`spawn-plan.ts`(:96)、
  `electron/engine/router.ts`(:193)、`electron/agents/http-bridge.ts`(:309)、`sensenova-api.ts`(:337,343)、
  `electron/ipc/context.ts`(:177)、`shared/schema.ts`(:184)。它们在 `scripts/mutation-check.mjs` 的
  `EQUIVALENT_SITES` 里以 **`{file, op, line}` 行号锚点**登记（op 是算子中文名的原文精确串）。
  在锚点行上方插/删行 → 白名单失配 → site 口径当场红。**处置是"按新行号校回并重新确认那两层防御仍在"，不是删表项。**
- **但用例名里的 `[NNN]` 是标签、不是坐标**：`src/*.test.ts` 有几十个 `it("[375] …")`，数字编码的是
  **写下那天**那一行的行号，代码一挪就过期（`[375]` 那段现在在 `orchestrator.ts:432`）。按名字读它，
  别拿它定位；真正承重的行号只有上一条那一组，因为 site 审计会自动盯它。
- **两张豁免表都有"失效即红"的双向检查**：`scripts/check-unwired.mjs` 的 `ACCEPTED`、
  `scripts/check-script-wiring.mjs` 的 `ACCEPTED`。新增未接线会 FAIL，**表项指向的符号/脚本已消失也 FAIL**。
  改完代码顺手清对应条目；`check:unwired` 有 `--list` 可维护。别复制出重复键（Map 字面量会静默覆盖）。
- **新导出必须有"生产代码"调用者**：`check:unwired` 不认测试文件（既不算导出者也不算消费者），
  只被测试用到的新 `export function/const/class` 必红。要么接到生产路径，要么进 `ACCEPTED` 并写理由。
- **Vitest 配置只认 `vitest.config.*`**：同时存在 `vite.config.*` 时前者优先；`test.maxWorkers`
  必须写在 `vitest.config.mts`，`check:tests-collected` 会解析实际配置并拦住缺失/越界。
- **新 `scripts/*.mjs|.cjs` 必须接线**：入口只认 package.json 里引用的脚本，边是"被可达脚本的文本包含脚本名"
  （注释里提一句就算边，`docs/*.md` 不算）。没接线就红。
- **别在注释/字符串里留裸算子字面量**（`&&`、`||`、`===`、`!==`、`continue`、`return false`）。
  `mutation-check.mjs` 的 `maskNonCode` 会把它们当代码位点统计，**位点总数会变**，跨版本数字不可比。
- **平台分支**：`electron/` 与沙箱判据大量区分 win32 / POSIX，而 `verify` job 在 CI 是
  **ubuntu + windows 矩阵**；另有一个只在 macos-latest 跑的 `cli-macos` job
  （2026-10-17 新增）：它只证明 `npx oxcommander` 这条纯 Node 分发通路在 mac 上通
  （桌面端 mac 产物仍刻意不出，见 `references/gates.md` 的 CI 节与 electron-builder.yml 顶部论证）。
  Windows 本地全绿不代表 Linux 绿（POSIX 上"不可达分支""pid 复用误杀"两类缺陷都真出现过）。
  平台条件用例本仓库的写法是**用例内早退** `if (process.platform === "win32") return;`，不是 `skipIf`。
- **碰 `verify` 链（加/删/换序步骤）必须同批改五处**：`README.md` 的门禁索引节、`CHANGELOG.md`
  （简洁记账；逐段数字与事故细节进 `docs/ENGINEERING-LOG.md` 的同名条目）、
  `.qoder/skills/ox-commander-dev/SKILL.md`（本节）、`references/gates.md` 的逐段表与段数，
  以及 `CONTRIBUTING.md` 的「N 段串联」（2026-10-31 起也进判据：它此前停在「33」这个旧数
  三个版本没人发现，因为它不在这张表里）。
  **原始口令只说"两处"，就是它导致 `smoke:target-range` 进了串却在 gates.md 里没有行**（2026-10-03 才发现）。
  只改一处等于没改：下一个人照旧会漏。**这条纪律 2026-10-06 起有判据了**：`check:doc-claims` 会把
  README / gates.md / SKILL.md / `CONTRIBUTING.md` 里每一处「N 段」对 `package.json` 核，
  并拦住「进了串但清单没行」的段。
- **构建产物门禁**：`smoke:artifact` 与读 `dist*/` 的各条 smoke（`smoke:receipt-verify` / `snapshot-secrets` /
  `gateway` / `coze` / `import`）**单独跑它们之前必须先 `npm run build && npm run build:headless`**。
  两个 IT 用固定端口（8941 / 8933 / 8934）+ 固定 sleep，**别并发跑、别在别的流水线占端口时跑**。

## 命令档位

| 目的 | 命令 | 量级 |
| --- | --- | --- |
| 迭代快档 | `npm run typecheck && npm run lint && npm run check:unwired && npx vitest run <改动的测试文件>` | ~20s |
| 中档（脚本层/测试文件改动） | 再加 `npm run check:scripts && npm run check:scripts-wired && npm run check:packaged-paths && npm run check:masker && npm run check:tests-collected` | +11s（最后一步会 spawn 一次 vitest，约 6s） |
| 改文档数字/动 verify 链 | `npm run check:doc-claims` | +5s（会 spawn 一次 `vitest list`，收集不执行用例） |
| **验收** | `npm run verify` | 37 段（2026-10-15 逐段实测：干净树上整链 6–7 min，其中 `mutation:touched` 最重，历史上到过 ~20min） |
| 变异 site 口径 | `npm run mutation:site`（limit 8）/ `npm run mutation:audit`（全位点，慢） | 分钟~16min |
| 真实链路 | `OX_SMOKE=1 npx vitest run src/sensenova.smoke.test.ts`、`node scripts/smoke-fullchain.mjs` | 花钱、不进门禁 |

撞 429 `insufficient_quota` 是**限流不是密钥失效**：账号级滑动窗口，冷却 ≥5 分钟再重跑失败用例一次。

## 加东西放在哪

- **测试**：全放 `src/*.test.ts(x)`，与被测源码**不同目录**；需要 DOM 的文件首行加
  `// @vitest-environment jsdom`。`vitest.config.mts` 的 include 是 `src/** shared/** electron/** headless/**`
  —— **`scripts/*.test.js` 静默不被收集**（coverage 也统计 `headless/**`，别把覆盖率当收集证据；文件数别写死，`check:tests-collected` 每次现算）。
- **新变异目标**：`mutation-check.mjs` 的 `TARGETS` 是手工挂 `{file, test|tests, tier}` 的，测试写完要自己登记，
  否则新代码不进变异门禁。`MAX_SURVIVORS = 0`，任何存活位点直接红。
- **纯逻辑**归 `shared/`（大脑层，双端共享）。这条红线 2026-09-25 起**已有机制强制**：
  `eslint.config.mjs` 给 `shared/**/*.ts` 立了 `no-restricted-imports`（禁 `node:*` 与裸 node 内建、
  禁 `electron|react|react-dom|zustand`、禁 `../electron/**|../headless/**|../src/**`），
  落地时该层对外 import 为 0，所以它只拦未来。仍然**没有**的是 `types: []` ——
  `@types/node` 全局自动引入，所以 typecheck  alone 拦不住 node API，靠的是 lint 那一条；
  两套后端 tsconfig 的 `lib: ES2022`（无 DOM）只管 DOM。`headless/**` 刻意未加同类规则（`run-spec.ts` 已经跨层）。
- 声明式智能体：manifest 契约在 `shared/agent-contract.ts`，校验只在三个入口（`agents.d` 目录 / IPC 注册 / headless stdin），
  `AgentRegistry.register()` **不校验**，id 与 `adapter.meta.id` 配不上的 manifest 会被静默丢弃。

## 红灯速查

| 症状 | 根因 | 处置 |
| --- | --- | --- |
| typecheck 绿但产物/运行不对 | 第 1 步已是 `--incremental false`（不再吃 tsbuildinfo 假绿），所以问题多半在 `build`/`build:headless`（仍用 `tsc -b` 产出） | 删 `*.tsbuildinfo` 重跑 build |
| `check:unwired` 红，符号确实只有测试在用 | 设计如此 | 接到生产或进 `ACCEPTED` 写理由 |
| `check:unwired` 红在"表项失效" | 你删/改了被豁免的符号 | 同步删该条 |
| mutation 位点总数和你预期不符 | 注释/文档里留了算子字面量 | 改掉措辞，别去动基线 |
| site 口径冒出"等价位点未命中" | 白名单行号漂移 | 按新行号校回 + 确认防御仍在 |
| `mutation:baseline` 红在「EQUIVALENT_SITES 有 N 条失效条目」 | 那张表按 `(算子, 行号)` **精确**匹配，源码插几行就再也对不上：它豁免的是空气，而漂到新行的位点无人认领 → 会在 CI 的 site 分片上存活（2026-10-23 一天内因此红两轮，其中 `path-policy.ts` 直接拦住 0.2.0 发布） | 逐条按新行号校回并重新确认防御仍在；位点确已消失就删条目。**别为了让红变绿而新增条目** —— 历史上每次"新增一条"都留下一条死锚点 |
| site 分片红而本机同一分片全绿 | 平台分叉（POSIX 可达、win32 不可达，或反过来）；本机没有 WSL/Docker 就复现不出来 | 别猜：`mutation-check` 会把存活位点写成 **GitHub 注解**（checks API 公开可读），失败 job 的注解里直接有文件名/算子/行号；要更细就跑只手动触发的 `diag-linux-mutation` 工作流（按文件起矩阵，失败 leg 名即目标） |
| `smoke:gateway` / `smoke:coze` 偶发红 | 固定端口被占 / 机器慢过固定 sleep | 单跑复现，别看一次就归因代码 |
| `mutation-check` 中途被打断后工作区脏 | 它会临时改写源文件（SIGKILL 时还原钩子跑不到，**活体变异会留在盘上**）。症状不是"红在无关文件"，而是 `npm test` 堆涨到 ~4.6GB 后 **heap OOM 且父进程不退出**（2026-09-28 实测两次） | `ls scripts/.mutation-pending/` 即判定；**`npm run check:residue` 还原**（verify 第 1 段就是它）。别用 `git checkout --` 手工还原——那会连同一文件里本轮的真实改动一起删。**别用后台跑全量 `mutation:audit`（15-28min > 后台 10min 上限），按 `--file=` 分档跑，单档 13–60s** |
| `check:residue` 红在"另一轮变异正在运行" | 台账里的 pid 属于一个还活着的进程：本机有第二个会话正在跑变异档 | **不是你改坏了**。等那一轮跑完再跑；别去删 `scripts/.mutation-pending/`，那是那唯一一轮的还原凭据 |
| 门禁跑不完就红在 `check:masker` | 它靠 `indexOf` 锚点从 `mutation-check.mjs` 抠函数 | 那两个锚点字符串不能改（`src/mutation-residue.test.ts` 也按锚点抠 `armPendingRecord` / `clearPendingRecord`，改那两处函数名或文档首行同样会红） |
| `check:doc-claims` 红在「读不到声明」 | 文档措辞改了，正则形状（`**N 段**` / `N 通过 + M 跳过`）不再匹配 | 把声明改回那个形状，或同步改正则 —— **别放宽判据**，读不到就当通过等于这道门禁不存在 |
| `check:doc-claims` 红在「缺行」 | 新段进了 `verify` 但 README / gates.md 没写它 | 两处各补一行（这就是它存在的理由，不是误报） |

## 别信文档，以代码为准（2026-09-24 逐条核过，2026-10-18 更新）

README/docs 与代码的口径差异**大部分已修**，当前仍存在的陷阱列在
[../../../docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) 的「当前的口径陷阱」节。
当年那三处最要紧的，两条已修（keychain 播种进 run、四档只有三种行为），
第三条经复核**是设计不是缺陷**：内置执行器写入门不传 zone，zone 约束靠事后 `BatchGuard` ——
理由（写入门严格前缀会把模型合法的同名文件写入直接拒掉）见该文「沙箱判据」节。

## Resources

- [references/gates.md](references/gates.md) — 逐段机制（37 段：每段扫哪些目录、判据、豁免表、失败语义）与门禁维护规则
- [../../../docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) — 面向人的架构与不变量：一次 run 的数据流、
  分层红线、三类适配器契约、沙箱实际判据、平台分支、口径陷阱（`references/architecture.md` 现为指向它的指针）
