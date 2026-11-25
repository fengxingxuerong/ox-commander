# `npm run verify` 的逐段机制（37 段）

顺序即 `package.json` 的 `verify` 串（`&&` 串联，**首段失败即中断**）。本机实测基线：EXIT 0、37 段、
3295 通过 + 8 跳过，合计 3303 条，分布在 111 个有可执行用例的文件（2026-11-26 现跑：链首到
`mutation:baseline` 的 16 个静态段 + `npm test` + `build` + `build:headless` +
`smoke:receipt-verify` + `smoke:receipt-regress` + `smoke:demo` 全 EXIT 0；
整链 3–11 min，`mutation:touched` 重时历史上到过 ~20 min）；
⚠️ 本机（WorkBuddy 宿主）一个调用跑整链时，`build` 段会红在
`safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED]`（宿主按单次调用累计删除数、阈值 50，
变异阶段清台账 + vite 清 `dist/assets` 一起超线）—— 环境噪音，不是项目缺陷。
分段跑，或对该命令加 `CODEBUDDY_SAFE_DELETE_ENABLED=0`（只关这一条命令，不动全局）。
变异规模实物：**126 个目标** / 基线 **3375 处位点**（`node scripts/site-baseline.mjs --json` 现算，
与 `mutation-check.mjs` 里的 `TARGETS` 与 `SITE_BASELINE` 同一口径 —— 本文件与 README 里这两个数
都由 `check:doc-claims` 对实物核，不再靠手抄）。
注意这个头条数此前被"测试文件互相 import"**虚报过 28 条**（见 `check:tests-collected` 一节）：2026-09-25 同日出现的 1020 / 1033 都是虚高，别拿它们当基线。
README 曾写「15 步 / 930 用例」是过时的（每次往链里加一步都要同步，否则同类漂移会再发生一次）。
**2026-10-03 又漂过一次**：`smoke:target-range` 早已进串，但本表漏了它这一行，
本次加 `smoke:receipt-verify` 时一并补上 —— 教训是**加段时只改一处就会漏**，四处清单必须同批改。
（同日再加 `smoke:demo` 是同一批维护动作，四处（本表、段数、README 门禁节、SKILL.md）
已一次性对齐 —— 这条规则之所以要写两遍，就是因为它被违反过两次。）
**2026-10-06 第三次复发并被接上电**：本批未提交改动往链里加了 `check:field-orphans` /
`check:ipc-channels` / `check:mutation-targets`，三处文档一处都没跟（README 与本表停在「23」这个旧数，
SKILL.md 里同时存在 20 / 19 / 23 三种声明）。从今起这件事由 `check:doc-claims` 判红 ——
**纪律没有判据就会漂，而漂的方向是「数字看起来比实际强」**。

| # | 步骤 | 实际执行 | 失败语义 |
| --- | --- | --- | --- |
| 0 | `check:residue` | `mutation-check.mjs --recover-only`：只跑「强杀自愈」这一件事，不跑变异 | 有活体变异残留 → 还原 + **exit 2**（逼人重跑，不给脏 PASS）；台账坏 / 备份缺失 → **exit 2**，因为此时**无法证明**工作区干净；台账丢了而备份还在 → 逐份按文件名映射回源码核内容，对不上就 **exit 2**（2026-10-09 补的盲区）；台账属于**活着的另一个进程** → 不动它、也不启动本轮（**exit 2**）；干净 → exit 0 |
| 1 | `typecheck` | `tsc -p <proj> --noEmit --incremental false` ×4 套（renderer / electron / headless / vite 配置） | 编译错即红 |

> **为什么不是 `tsc -b`**：增量构建缓存会**跳过它认为没变的文件**并给绿。2026-09-24 实测：
> 一个用了未导入标识符（`path`）的新函数，`tsc -b` 全绿放行，`tsc -p --noEmit --incremental false`
> 立刻报 `TS2304: Cannot find name 'path'` 等三处。代价约 +6s（3.5s → 8.3s 三连）。
> `build` / `build:headless` 仍用 `tsc -b`，因为它们要产出 `dist-electron`/`dist-headless`。
| 2 | `lint` | `eslint .`（flat config） | error 即红；`react-hooks/exhaustive-deps` 只是 warn |
| 3 | `check:unwired` | `scripts/check-unwired.mjs` | 零生产调用导出 → 红；**豁免表项失效也红** |
| 4 | `check:field-orphans` | `scripts/check-field-orphans.mjs`：找「只有生产者、没有消费者」的接口字段 | 报候选清单；真孤儿 → 红（2026-10-05 首跑 23 项，逐条查证后 6 项为真）。**2026-10-06 扩面到 `shared` + `electron` + `headless` + `src`**（逐目录量化后三处均 0 命中 + 反向注入证明判据仍咬得住）；同批加**白名单失效也红**（ACCEPTED 项指向的字段已被消费或已消失 ⇒ 红）—— 只增不减的白名单最后会变成"绿得毫无信息" |
| 4b | `check:exhaustive` | `scripts/check-exhaustive-maps.mjs --selftest`：以联合类型为键的映射表（`Record<Union, …>`）与穷尽 `switch` 是否**逐档登记** | 未登记（含被 `default` 吞掉的）→ 红。tsc 只兜得住前者缺键，`switch + default` 是它的盲区（2026-10-06 首跑：2 处命中，`batch-guard.ts` 的 `deny-all` 与 `App.tsx` 的 `projects` 都在靠 default 兜）。命令串带 `--selftest`：4 例 fixture 先证明判据自己有效。**它管的是登记不是行为** —— 把 case 写出来与掉进 default 运行时等价，任何单测都不会红，只有本段会红 |
| 5 | `check:scripts` | `scripts/check-syntax.mjs` | `scripts/**` 下 `.mjs/.cjs/.js` 逐个 `node --check` |
| 6 | `check:scripts-wired` | `scripts/check-script-wiring.mjs --selftest` | 先跑 13 例边界匹配自测（判据自身的判据），再判：不可达脚本 → 红；失效 `ACCEPTED` → 红。**名字按边界匹配**（命中前后不能是 `[\w.-]`）—— 纯 `includes` 是漏报方向 |
| 7 | `check:packaged-paths` | `scripts/check-packaged-paths.mjs` | 打包后必坏的读路径判定 |
| 8 | `check:masker` | `scripts/masker-selftest.mjs` | 从 `mutation-check.mjs` 抠函数失败 → **exit 2** |
| 8b | `check:workbuddy-bridge` | `scripts/workbuddy-bridge-selftest.mjs`：桥的沙箱判定（放行谁/拦谁）+ `writeFiles` 的**整批原子性**，口径对齐平台 `shared/glob.ts → isPathInZone` | 判松（放行 zone 外写入）/ 判严（合法交付被判越权）→ 红。2026-10-15 桥缺 `z.` 前缀规则，zone 取"文件名级"粒度（`src/parse`）时契约字面路径 `src/parse.js` 被判越权；同日到位的第二个洞：边校验边写 ⇒ 一批里第二份越权时第一份已落盘，而 `failed` 不带文件清单，平台的 `revert-batch` 看不到那半个文件。按锚点抠函数注入 `path`/`fs`，72 例（判定 22 例 × 宿主/POSIX 两视图 + 两宿主同理由差分 + 写入 6 例）。**第三遍差分是 2026-10-15 补的**：桥原先用 `path.isAbsolute` 判绝对路径，那玩意儿随宿主变 —— win32 上 `D:/evil/x.js` 报“拒绝绝对路径”，Linux 上它不算绝对路径，于是掉进 zone 判定报成“越权”，本机 27 例全绿而 CI 的 ubuntu 那格当场红 2 条；现在把 `path.posix` 视图注进同一份判定代码就地复现，宿主分叉在本机就红，不必等推送 |
| 9 | `check:tests-collected` | `scripts/check-tests-collected.mjs` | 盘上有但 vitest 不收集的测试文件 → 红；**收集不到任何文件也红**；**测试文件互相 import 也红**（被 import 的那份会连带执行 ⇒ 同一批用例注册两次，`Tests N` 虚报。2026-09-25 实测虚高 28：1033 报成、真值 1005。共享夹具住 `src/__fakes__/`）；**实际 `test.maxWorkers` 缺失或越界也红** |
| 10 | `check:ipc-channels` | `scripts/check-ipc-channels.mjs`：preload 引用的通道 ⇔ `ipcMain.handle` 注册的通道 | 悬空通道（一调就 reject）→ 红；注册了但没暴露（**静默不可用**）→ 红；同通道 invoke/handle 两次 → 红；**任一侧解析为空也红**（解析失配当通过 = 永远绿的摆设）。反向注入 6/6 |
| 11 | `check:mutation-targets` | `scripts/check-mutation-targets.mjs`：本次改动的生产文件必须已在 `TARGETS` 或显式豁免里 | 漏挂 → 红。漏挂的文件**不参与**变异统计，那个 PASS 对它没有含义（2026-10-05 三个漏挂文件入表后一次暴露 9 处存活位点）。反向注入 4/4 |
| 12 | `check:doc-claims` | `scripts/check-doc-claims.mjs --selftest`：本表 / README / SKILL.md / `CONTRIBUTING.md`（2026-10-31 补入）里那几个数字对**实物**（`package.json` 的段数、`vitest list` 的收集数） | 段数任一处不等 → 红；链里某段在两处清单都没行 → 红；声明的用例数 ≠ 现跑收集数 → 红；**读不到声明也红**（措辞改了却不匹配 = 门禁空转）。36 例判据自测 |
| 13 | `mutation:baseline` | `scripts/site-baseline.mjs --selftest`：逐目标重算位点数并与 `SITE_BASELINE` 比（**不跑变异**，约 1s）；同批校验 **`EQUIVALENT_SITES` 每一条都还能匹配到真实位点** —— 逐条比 `(算子, 行号)`，复用门禁自己的 `findSites`，不另写"哪儿有位点" | 漂移 → 红。**等价条目失效 → 红**（豁免的是空气，而漂到新行的位点无人认领：2026-10-23 一天内因此红了两轮 CI）。为什么现在进链：漂移判定此前**只写在 site 口径里**，而 site 口径本机 verify 从不跑
 ⇒「全部 N 处位点已逐点验证」这句话在本机绿的时候，N 可能已经不是现在那个 N 了（2026-10-05 才把
 这个常量从注释里的承诺变成真判据，见 `mutation-check.mjs` 文件头）。
 ⚠️ 与 site 口径**刻意不对称**：site 只在位点**变多**时报（那才是"没人验证过"），本段对
 任何不等都红 —— 基线要始终是实物的镜像，位点变少也得显式 `--write` 认一次。
 ⚠️ `--selftest` 判的是**写回这一步本身**（`withBaselineBlock`）：连写两次必须逐字节相同、
 块尾攒出的空语句一次收敛、无漂移的源码写回后不动。旧写法从 `}` 处接回自带 `};` 的新块，
 于是每 `--write` 一次多一个空语句（HEAD 上曾攒到 12 个），而 `check:scripts` 按语法解析、
 空语句合法 ⇒ 静默累积。摘掉那行吞分号的 `while` 会让自测里 5/7 条红（现场已核）。 |
| 14 | `test` | `vitest run` | 用例失败即红；覆盖率**不**设阈值 |
| 15 | `mutation:quick` | `mutation-check.mjs --tier=1 --limit=1` | 最弱变异档，见下 |
| 16 | `mutation:touched` | `scripts/mutation-touched.mjs`：按 diff 圈出**本次改到的**变异目标文件，逐个跑 site 口径全位点审计。基线：有**已跟踪/已暂存**改动 ⇒ `HEAD`，否则 `HEAD~1..HEAD`；未跟踪文件**不算脏**（旧口径拿 `--porcelain` 非空当脏，一个杂散文件就能把基线顶成 `HEAD`、待审集合为空而假 PASS，2026-10-23 实弹）但**恒并入待审集合**（全新的生产文件在 `git diff` 的两种形态里都看不见）。判定区由 `src/mutation-touched.test.ts` 按锚点抠出注入假 git 钉住 | 任一目标审出存活 ⇒ 红；**浅克隆（无 `HEAD~1`）也红**，并说明改用 `--base=<ref>`（CI 靠 `fetch-depth: 0`） |
| 17 | `build` | `tsc -b && vite build && tsc -b tsconfig.electron.json` | |
| 18 | `build:headless` | `tsc -b tsconfig.headless.json` | |
| 19 | `smoke:artifact` | `scripts/artifact-smoke.mjs` | 依赖 17/18 的产物 |
| 19a | `smoke:chat-agent` | `scripts/chat-agent-it.mjs`：假 HTTP 大脑 + **真 `ChatSession`/`ToolRunner`**，覆盖工具循环、补丁落盘、审批拒绝理由回灌、会话中止 | 零配额、随机端口。任一断言不符 ⇒ 红；工具结果必须真的回到下一轮请求（不是"模型假装读过"） |
| 19b | `smoke:chat-cli` | `scripts/chat-cli-it.mjs`：**真子进程**跑 `dist-headless/headless/chat-main.js`，覆盖 `exec --json`、第二个进程 `--session` 恢复、项目 `policy.d` 拦命令、非交互 untrusted fail-closed、REPL `/help` | 零配额、随机端口。恢复用例断言第二个进程的请求里带着上一轮助手答复；拒绝用例断言盘上无产物 |
| 20 | `smoke:receipt-verify` | `scripts/receipt-verify-smoke.mjs`：以**子进程**跑 `dist-headless/headless/receipt-verify-main.js`（真 argv / 真退出码），8 例覆盖五档裁决：verified / contradicted / tampered / unsigned / not-replayed + 用法错与读不到 | 任一例的退出码或断言不符 ⇒ 红。两条**非空转证据**：复跑类用例断言命令留下的标记文件存在（证明真执行）；`tampered + --replay` 用例断言标记**不存在**（证明指纹不符时确实没复跑）。只对退出码断言是可以被"什么都不做、只返回预期码"的实现骗过的 |
| 20b | `smoke:receipt-regress` | `scripts/receipt-regress-smoke.mjs`：以**子进程**跑 `dist-headless/headless/receipt-regress-main.js`，10 例覆盖**一整叠**凭据的裁决语义 | 整批取**最严重**那一档（`tampered > contradicted > unsigned > not-replayed > verified`）；默认模式**绝不**偷偷复跑（标记文件不存在）；`--limit` 按**文件名时间戳**挑最新而不是 mtime；读不动的那份单独计数并让整批 exit 1；同一批换个顺序给，结论必须一样 |
| 21 | `smoke:demo` | `scripts/demo-deliver.mjs`：**对外可复现样例**。临时目标项目 + 本进程起的假大脑（**随机端口**，经 `OX_LLM_BASE_URL_OLLAMA` 接入）+ 假 http-bridge 执行器 + 真 `dist-headless` 子进程 + 真 `node --test` 验证，然后把产出的交付凭据交给 `receipt-verify-main.js` 复核（默认模式 + `--replay`） | 零凭据、零网络、零固定端口。17 条断言任一不符 ⇒ 红。**非空转证据**：断言 `brainCalls >= 1`（大脑请求真打到了覆盖后的端点——若端点覆盖失效，`brainCalls=0` 且 PLANNING 阶段就 exit 1）；断言复核默认模式退出码为 **5**（not-replayed，即"指纹一致 ≠ 结论为真"）而 `--replay` 为 0。反向注入实测：去掉 env 里的端点覆盖后 14 条断言变红 |
| 22-25 | `smoke:snapshot-secrets` / `smoke:gateway` / `smoke:coze` / `smoke:import` | 四个集成 IT | 读产物 + 占固定端口 |
| 26 | `smoke:offline-e2e` | `offline-e2e-it.mjs`：本地假大脑（**随机端口** + `OX_LLM_BASE_URL_OLLAMA` 指向它，冒充 ollama）+ 假 http-bridge 智能体，经真 `dist-headless` 跑**五个场景**（win32 50 项 / POSIX 52 项断言，差的 2 项是 SIGTERM 投递） | 零配额；交付路径 / 越权回滚与重修范围 / 基线归因 / 中断-续跑 / **构建全绿但操作者验收判据不放行**（exit 2；重修上下文首行明写"判据不可动"；被拦的 run 也有凭据且 `outcome: "blocked"`；判据结果按 `origin: "operator"` 单列 1 真 1 假）；退出码 0、2 与被杀的 `null`。**不再与本机 Ollama 抢 11434**（2026-10-04 改） |
| 27 | `smoke:target-range` | `llm-target-range-it.mjs`：本地故障注入端点矩阵（真 `node:http` + 生产 `FailoverLlmClient`），18 场景走真实 HTTP | 任一场景不符 ⇒ 红；无外网、零配额 |
| 28 | `smoke:workbuddy-bridge` | `workbuddy-bridge-it.mjs`：**真进程 × 真 `dist-headless` 进程**（假大脑随机端口 + 测试扮演"人"读写 inbox/outbox），6 场景 36 项断言（实测 `^PASS` 计数：`check()` 30 条 + 每场景一条桥健康检查）| 零配额、随机端口。钉的是只有跨进程才成立的六件事：平台发的 TaskRequest 字段真桥认不认、completed/failed 终态映射（不能把人的拒绝当成功交付）、越权/受保护文件的**整批**拒且盘上零产物、outbox 坏 JSON 判失败而不卡死（现场改名 `.bad` 不留在待消费队列）、deadline 到点自己收口、三条退出路径都删任务书。与段 26 的分工：那里的桥是内联假件，一行真桥代码都没碰过 |
| 29 | `smoke:cli-pkg` | `scripts/cli-pkg-smoke.mjs`：先 spawn `build-cli-pkg.mjs --json` 造出 `dist-cli/`（`npx oxcommander` 的发布形态），再对**包**断言 | bin 指向的文件不在盘上 / 五个入口（`headless-main` `serve-main` `mcp-main` `receipt-verify-main` `chat-main`）少一个 / 版本与根 `package.json` 漂移 / `files` 白名单漏目录 / 带了 devDependencies → 红。**demo 随包**：`files` 白名单含 `demo` 且 `demo/demo-deliver.mjs` 在盘上，并**真从包里跑一次 `ox demo --quiet`**（exit 0 + 签名行 + 无 FAIL）—— "包能装"与"包里的 dist-headless 真能交付"是两件事。**转发非空转**：非法 spec 必须拿到协议层的 `error` 事件且退出码 1（CLI 自己编一条错也算 exit 1，所以要认事件类型）；`receipt` 子命令必须拿到复核工具的报错（`读不了凭据`）而不是 run 的报错——证明子命令没被当成 run 转发。发布面：包内无 `.map`、无 `node_modules`。**它盯的是"表面正常"那一类坏法**：`--version` 照样打印、包照样能 `npm pack`，而少拷一个入口只有真从 `dist-cli` 里启动才现形 |
| 29a | `smoke:cli-install` | `scripts/cli-install-smoke.mjs`：**真安装链**。spawn `build-cli-pkg.mjs` 造出 `dist-cli/` 后真跑 `npm pack --json` 出 tarball（落临时目录，dist-cli 保持干净），断言白名单罩住的 8 个文件真被打进包（`bin/ox.js`、五个协议入口、`demo/demo-deliver.mjs`、`package.json`）且无 `.map` / `node_modules`；再 `npm install -g --prefix <临时前缀> <tarball>`（发布包零 dependencies ⇒ 离线可装）；最后**从安装位**跑 `ox --version` / `ox receipt`（路由到复核入口）/ `ox demo --quiet`（完整一次真交付），子进程 PATH 指向临时前缀，shim 三件套（`ox.cmd`/`ox`/`ox.ps1`）存在性一并断言 | `files` 白名单漏登记 ⇒ tarball 缺文件 → 红 —— **这是白名单的第一个真消费者**（段 29 只能对本地目录静态推断；`npm pack` 静默不打包只有真装一遍才现形）；bin 字段坏 ⇒ shim 缺失或装完敲不动；版本漂移 / 子命令被当 run 转发 / 安装位 demo 跑不完 ⇒ 红。与段 29 的分工：29 盯**包自洽**（`dist-cli/` 目录本身），29a 盯**安装链**（npm 的三道真手续：pack 白名单 → shim 生成 → 安装位布局）。单跑前置同段 19（先 `build:headless`，builder 没料就不出包） |
| 30 | `check:test-side-effects` | `scripts/check-test-side-effects.mjs`：扫描 `src/` `shared/` `electron/` `headless/` 下的测试文件，找**模块顶层**（缩进 0，导入即执行）的建目录 / 写文件 / spawn 类调用 | 两条都红：**A** 顶层建了东西而全文件**没有任何** `rmSync` —— 每次导入泄漏一份（`vitest list` 只导入不执行，`afterAll` 不会被调度）；**B** 顶层有副作用而文件带 `skipIf`/`skip` 门控 —— 门控跳过时 `afterAll` 不调度，清理不发生而副作用照常发生。**不禁止**「顶层建 + `afterAll` 清」这个既有写法（cli-agent / cli-agent-env / sandbox-path / mutation-residue 四处的残留实测已归零）。自检 6 例（含「注释里的调用不算」「缩进的调用不算」两个反向样本） |

**`smoke:artifact` 与读 `dist*/` 的那几条 smoke（含 `smoke:receipt-verify`、`smoke:demo`）**：手工单跑任何一条之前先 `npm run build && npm run build:headless`，否则红的是环境不是代码。

> `smoke:demo` 与 `smoke:offline-e2e` 走的是**同一条进程链路**，但盯的是不同的东西：IT 盯反常路径
> （越权回滚 / 基线红 / 被杀后续跑），demo 盯**正常路径 + 凭据闭环**（把交付凭据拿去独立复核）。
> 后者在 IT 里没有 —— 两者的假大脑现在都开在随机端口上（IT 自 2026-10-04 起同样用
> `OX_LLM_BASE_URL_OLLAMA` 覆盖，"本机真跑着 Ollama 就硬失败"那个坑已删）。
> 盯的东西不同就够了，别再拿端口当区分点。

> **本表的 `#` 就是 `verify` 串里的位置**（2026-10-06 从 0 起整表重排；段数由
> `check:doc-claims` 与 `package.json` 对齐，README 与本表、SKILL.md 的任何一处「N 段」不等即判红）。
> 引用某一段时**仍然优先用 npm script 名**，别用序号 —— 2026-09-28 加残留自愈那一段之前，
> 本手册与 README 各有三处序号已经漂过；序号是这类文档里最容易烂掉的一种引用。

## `check:residue`：为什么自愈必须排在测试前面

`mutation-check.mjs` 会**临时改写源文件**再跑测试。Windows 上进程被外部终止（IDE 关进程树 / CI 超时 /
任务管理器，都是 `TerminateProcess`）时 SIGINT/SIGTERM 处理器**一个都不执行**，变异体就永久留在工作区。
落盘备份 + 启动自愈（`armPendingRecord` / `recoverPendingRecord`，台账在 `scripts/.mutation-pending/`）
是第四层兜底。**台账是唯一的凭据**，所以 2026-10-09 起四条纪律收紧：

- 备份写不下去（或写完后读回来不是原文 —— 本机杀软会掏空刚写下的文件）时，`armPendingRecord`
  **拒绝跑**（exit 2），不再"警告一声继续改写源码"。此刻源文件还没动过，退出是零副作用的；
  而没有落盘台账的运行一旦被强杀，残留就成了 `check:residue` 看不见的东西。
- 备份文件名带仓库相对路径（`electron__engine__verifier.ts.orig`），不再用 basename：不同目录的
  同名文件不会顶掉同一份备份，台账丢了也还能按名字映射回源文件。
- `index.json` 里带**本轮 pid**。`clearPendingRecord` 从 `rm -rf` 整个目录改成"只清自己那份"：
  旧实现下，另一轮正在跑时这一句会连它的台账与备份一起删掉，它那轮的自愈与残留检查同时失明。
- 启动时看到"pid 活着且不是我的"台账 ⇒ 判为 `foreign-live`：**既不还原也不清**，并且无论
  `--recover-only` 还是真跑都 exit 2 拒绝启动。那不是残留，是别人正在跑的现场；而两轮在同一份
  源码上互踩，跑出来的"杀死/存活"本来就没有可信结论。

**关键顺序事实**（2026-09-28 的账单）：这套自愈此前只在 `mutation:quick` 这一档里运行，而
`npm test` 在它**前面**。残留的 `=== → !==` 会让编排器的升级判定空转，症状是 vitest 单进程堆涨到
~4.6GB 后 `Reached heap limit` OOM，且父进程不退出（挂住，不是失败）。排查成本 40 分钟，处置成本 30 秒。
所以 `--recover-only` 被提成独立一段，放在链首。

五种结论各自被 `src/mutation-residue.test.ts` 钉住（18 例。反向注入当场验过会变红的五处：
摘掉孤儿处置 ⇒ 3 红；把"只点名"改成拿备份覆盖源码 ⇒ 1 红；摘掉 `armPendingRecord` 的拒跑 ⇒ 2 红；
摘掉它的写后校验 ⇒ 1 红；摘掉 `clearPendingRecord` 的 pid 归属 ⇒ 1 红。
摘掉还原动作、摘掉 `unknown` 守卫那两处是 2026-09-28 验的）：
干净 → 0；从变异体还原 → 2；台账不可用（JSON 坏 / `.orig` 缺失）→ 2 且**不许**打印"工作区干净"；
**台账丢了而备份还在**（`index.json` 不在，目录里仍有 `.orig`）→ 逐份向备份要证据：内容与它映射回的
源文件一致才算干净并清掉，对不上或映射不回去 → 2。这一档 2026-10-09 之前是直接宣布干净的（实弹：
塞一份孤儿备份进去，`check:residue` 打印"工作区干净"并退出 0）。
孤儿备份**只点名不动手** —— 它可能是写盘写坏的一半，拿它覆盖源码会把好文件截断。
`foreign-live`（别人还在跑）→ 2 且不动它的现场。

维护规则：
- 别再往链里加"第二个残留实现"——`recoverPendingRecord()` 是唯一的还原路径，`--recover-only` 只是它的门面。
- **同一台机器上别并发跑两轮变异**（`PENDING_DIR` 是仓库级全局路径）。并发这件事 2026-10-09 解释了
  10-08 那条"守卫用例全量并发下红、单跑绿、归因未定"：旧断言拿"`index.json` 在不在"当残留的代理指标，
  而另一轮跑到两次改写的间隙时台账在、源码却是好的 ⇒ 必假红。守卫用例现在直接看**有没有活体变异体**，
  且刻意不调 `--recover-only` —— 那会把别人活着的台账连根清掉。
- 手工清残留**不要**用 `git checkout -- <文件>`：那会把同一文件里本轮的真实改动一起删掉。跑 `npm run check:residue`。
- 全量 `mutation:audit`（15-28 min）**别放后台跑**（后台运行有 ~10 min 上限，会把跑到一半的运行砸成残留）。按 `--file=` 分档。

## typecheck：三套互不相干的工程

- `tsconfig.json` → `src` + `shared`（strict，开 `noUnusedLocals` / `noUnusedParameters`，`noEmit`）
- `tsconfig.electron.json` → `electron` + `shared`，**会把 `electron/**/*.test.ts` 一起编进 `dist-electron`**
- `tsconfig.headless.json` → `headless,shared,electron/engine,electron/agents`（include 已与真实依赖脱节：
  `headless/run-spec.ts` 直接 import `../electron/platform`，传递拉进 `electron/sandbox`）
- `tsconfig.node.json`（管 `vite.config.mts` / `vitest.config.mts`）**不在任何 npm script 里 → 永不检查**

三套**没有 `references`**，`tsc -b` 是三个独立工程。两套后端 tsconfig 的 `lib` 只有 `ES2022`（无 DOM）——
这是 `shared/`  purity 唯一的机制保护。

> **曾经的假绿来源（2026-09-24 起已由门禁本身解决）**：`tsc -b` 吃 `*.tsbuildinfo`（已 gitignore），
> 改过 tsconfig、删过文件之后本地可能跳过重编而绿，CI 全新 checkout 不复现。现在 `typecheck` 走
> `--incremental false`，所以**本地绿与 CI 绿是同一件事**。仍会产 `.tsbuildinfo` 的是
> `build` / `build:headless`（它们要产出），怀疑产物脏就删 buildinfo 重跑。

## lint 的覆盖面

`eslint.config.mjs` 只忽略 `docs/**`。**`scripts/**` 自 2026-09-28 起也进 lint**（`.mjs` 按 ESM、`.cjs` 与
`scripts/acceptance/*.js` 按 CommonJS，node 全局名手写在 `SCRIPT_GLOBALS` 里，不引未声明的 `globals` 包）。
此前脚本层只有 `check:scripts` 的 `node --check` —— 那是语法，不是语义，而 `tsc` 一行脚本都不看。
落地即抓到 4 处真死代码/未用变量（`check-unwired.mjs` 里一个从未使用的 `TYPE_RE`、两个未用 import、
网关 `/result` 里算了不用的 `agentId`）与 1 处缺断言（`admission-gateway-it.mjs` 把合规提交的响应
接进 `result2` 却从未检查它的状态码）。
`no-console` 与 `require-await` 刻意不开：脚本的职责就是打印与按退出码判定，且有一批"要形状不要 await"的
async 门面（`text()` / `json()` / `chat()`）。
`no-undef` 与 `no-explicit-any` 在 TS 侧关掉；未用变量允许 `_` 前缀；`react-hooks` 只作用在 `src/**/*.tsx`。

**`shared/**/*.ts` 有一条 `no-restricted-imports` 红线**（2026-09-25 立）：禁 `node:*` 与裸 node 内建、
禁 `electron|react|react-dom|zustand`、禁 `../electron/**|../headless/**|../src/**`。
落地时该层对外 import 数为 0，所以是零违规的纯增量，**只拦未来**。
反向验证：`shared/` 里临时 `import fs from "node:fs"` 或 `from "../electron/platform"` → lint 立刻红并点名。
**故意没给 `headless/**` 加同类规则**：`run-spec.ts` 现在经 `electron/platform` 拉进 `electron/sandbox`，
加了当场就红 —— 那条要先解依赖，不能靠规则硬压。

## `check:unwired` 的判据细节

- 扫描目录 `["shared","electron","src","headless"]`（`:25`），跳过 `node_modules|dist*|coverage|.git|__fakes__`（`:38`）
- 只查**运行时导出**：`function` / `const` / `class` / `let` / `var` / `enum` 以及 `export {}` 列表
- `type` / `interface` / `export default` **不查**
- 消费者判定**排除测试文件**（既不当导出者也不当消费者）→ **只被测试引用的新导出必红**
- 同一文件内的二次引用算已接线
- 豁免表 `ACCEPTED: Map<`文件::符号`, 理由>`（`:44-52`，当前 4 条）：
  新增未接线 FAIL，**表项指向的符号消失也 FAIL**（`:150-158`）→ 删代码要顺手删条目
- `node scripts/check-unwired.mjs --list` 打印当前真实命中项，用于维护

> 反向坑：生产文件的**注释里提一次符号名**就能满足"全文词匹配"从而骗过它。别把门禁当设计审查用。

## `check:scripts` 与 `check:scripts-wired`：脚本层的两道门

- `check-syntax.mjs:19` 认 `.mjs|.cjs|.js`（`.js` 是 2026-09-25 加的，此前 `scripts/acceptance/csvstat-acceptance.test.js` 两层都不覆盖）。
  `.js` 按 **CommonJS** 解析（本仓库 package.json 无 `"type":"module"`）→ `scripts/` 下要写 ESM 就**改成 `.mjs`**，别放宽门禁
- `check-script-wiring.mjs`：
  - 入口 = package.json 各 script 值里出现的 `scripts/<name>.mjs|cjs`
  - 边 = **纯子串 `text.includes(另一个脚本名)`**（注释里提一句就成边；`docs/**` 的提及不算）
  - 从入口 BFS 求可达；门禁自身排除
  - 不可达脚本 FAIL（`:147-157`），失效 `ACCEPTED` FAIL（`:138-145`）
  - 白名单以 `ACCEPTED_ENTRIES` 数组登记，建 Map **之前**先查重复键 → 重复即红
    （旧版是 Map 字面量，里面同时登记过两次 `loomy-bridge.mjs`，被覆盖的那条理由静默消失）

## `check:packaged-paths`

只扫 `electron` + `shared` 的 ts/mts/cts。三条**同时**命中才 FAIL：出现 `getAppPath` + 出现
`readFileSync|existsSync|readFile` + **没有** `getPath("userData"|"exe")`。它的 `ACCEPTED` 是空 Set 且**无失效检查**。
用途是钉死"打包后 `__dirname` 变化导致读不到文件"这一类缺陷。

## `check:masker`

用 `indexOf("function regexMayStartAt")` 和 `indexOf("/** 1-based 行号。 */")` 从 `mutation-check.mjs` 里抠函数体，
锚点字符串一改就 **exit 2**；随后跑 24 个位点用例。**改 `mutation-check.mjs` 时这两个锚点不能动。**

## `check:tests-collected`（2026-09-25 新增）

扫 `src|shared|electron|headless|scripts` 下所有 `*.test.{ts,tsx,js,mjs,cjs}`（跳过 `node_modules|dist*|coverage|release|.git`），
与 **`vitest list --filesOnly` 的真实输出**做差集。差集里的每一项必须在 `ACCEPTED`（当前 1 条：
`scripts/acceptance/csvstat-acceptance.test.js`，理由是它 require 的是被验收项目的文件，在本仓库跑不起来），
否则 FAIL。`ACCEPTED` 重复键 / 失效条目同样 FAIL。

- 刻意**不**自己解析 `vitest.config.mts` 的 include 再匹配 glob：那要重实现 picomatch 语义，
  一旦与 vitest 的真实行为分叉，这道门禁查的就不是它声称在查的东西。代价是 ~6s（spawn 一个 vitest）
- **`vitest list` 失败或产出空集合 → FAIL**（不是"没有未收集项"）：收集过程坏了却报绿，
  是"基线失败被静默容忍"的同一类空转
- **实际加载的 `test.maxWorkers` 必须是 1–4 的整数**：Vitest 优先加载 `vitest.config.*`，
  写在 `vite.config.*` 的 `test` 块不会生效。门禁用 `vitest/node` 的 `resolveConfig` 解析真实配置，
  并临时忽略 `VITEST_MAX_WORKERS` 覆盖，检查仓库默认值本身
- 与 `check:scripts-wired` 同族：那边抓"写好的脚本没接进入口"，这边抓"写好的测试没进收集范围"
- **同族反向缺陷（2026-09-25 补）**：测试文件**互相 import**。被 import 的那份会连带执行它的
  `describe/it`，于是同一批用例注册两次 —— 报出来的 `Tests N` 与"每个文件几行"都不再可信。
  本仓库实测踩过：`router.test.ts` 从 `agent-registry.test` 借 `fakeAgent`，虚报 28 条
  （头条 1033 / 真值 1005，同一份 router.test.ts 在不同 run 里报 40 与 45，取决于 worker
  是否复用那份模块缓存）。判据只认能解析到盘上测试文件的相对说明符（补 `.ts/.tsx` 再试），
  不做字符串包含匹配，免得注释里提一句就把门禁弄红。共享夹具的去处是 `src/__fakes__/`
  （`check-unwired` 的 `SKIP_DIR` 已包含它，所以"只有测试在用"的导出不会被它拦）

## `npm test`（vitest）

- `test.maxWorkers: 4` 固定在 `vitest.config.mts`；本机 `os.cpus()` 虚报 20 核，缺省 19 worker
  会打穿 Windows 提交限额。`vite.config.mts` 里的 `test` 块不会生效
- include 为 `src/**/*.test.{ts,tsx}`、`shared/**/*.test.ts`、`electron/**/*.test.ts`、**`headless/**/*.test.ts`**
  （最后一项 2026-09-25 补上；此前 `coverage.include` 含 `headless/**` 而 include 不含 →
  往 headless 加测试会"不执行但计入覆盖率"）。`scripts/*.test.js` 仍不被收集，靠 `check:tests-collected` 的 ACCEPTED 兜住
- **没有 `thresholds` / `enforceThresholds`** → 覆盖率永不致红，别把它当门禁
- 没有 `setupFiles`、没有全局 environment；jsdom 靠文件首行 `// @vitest-environment jsdom`
- `resolve.alias.electron` → `src/__fakes__/electron.ts`（否则测试里 `require("electron")` 拿到的是二进制路径字符串，`ipcMain` 为 undefined）
- 真实 API 用例门控：`src/sensenova.smoke.test.ts` 要求 `OX_SMOKE==="1" && SENSENOVA_API_KEY`，`describe.skipIf` 默认跳过
- 平台条件用例的写法是**用例内早退** `if (process.platform === "win32") return;`，不是 `skipIf`

## 变异门禁：四个口径，数字不可互换

`scripts/mutation-check.mjs`：`TARGETS` 是手工登记的 `{file, test|tests, tier}`（`:136-577`），7 个算子（`:611-641`），
`MAX_SURVIVORS = 0`（`:320`，任何存活位点即红），还会做"掩空自洽校验"（`siteTotal + maskedTotal === rawTotal`，`:964`）。

| 命令 | 语义 | 强度 |
| --- | --- | --- |
| `mutation:quick` | `--tier=1 --limit=1`：每个 tier-1 目标**只跑 1 个 aggregate 变异** | 最弱，verify 用的是它 |
| `mutation` | aggregate，`--limit=8` | 每算子至少一处被覆盖即算过 |
| `mutation:site` | site，`--limit=8` | 逐位点 |
| `mutation:audit` | `--mode=site --limit=999`：全 tier 全位点 | 最强，**本机 verify 完全不覆盖** |

`--jobs=N`（2026-10-11）：>1 时按**目标**分进程池（worker 独占一个目标，子进程
复用全部单目标流程），`quick/site/audit` 默认带 `--jobs=3`；报告按 TARGETS 顺序
输出，与串行同序同判定（同目标数/同杀死数/同位点数）。并行下的偶发基线失败
（kill-tree/dev-server/serve 的真进程测试并发打架）由**池排空后单跑复核**兜住——
单跑仍红才是真红。台账按文件一条（`<备份名>.json`），跨会话的活体残留判定从
全场互斥收窄到"本轮要动的文件"；`check:residue` 卫生检查仍是全场。

`--limit=N` 是**每个目标** `all.slice(0,N)`，不是全局。aggregate 用 `replaceAll` 一次改掉某算子全部位点，
"任一处被杀"就报杀死 → **它报的 100% 可能是假象**。

**白名单 `EQUIVALENT_SITES`（`:370-504`，9 条）** 语义是"可证明等价 / 有意保留的防御冗余"，
条目形状 `{file, op, line}`，`op` 用算子**中文名原文精确串**匹配，**行号是锚点**：

- site 模式精确匹配行号；aggregate 用 `changedLines` 近似
- **在锚定文件里插行/删行使行号漂移 → 变异重新出现 → 门禁红**。处置是"按新行号校回 + 重新确认那两层防御仍在"，
  并保留条目里的论证注释（那些注释就是"为什么这条不该被杀"的唯一记录）
- 当前锚定：`kill-tree.ts:37`、`path-policy.ts:92`、`router.ts:193`、`shared/schema.ts:184`、
  `spawn-plan.ts:96`、`http-bridge.ts:309`、`sensenova-api.ts:337` / `:343`、`ipc/context.ts:177`

> `mutation-check` 会**临时改写源文件**再还原；中途被打断或崩溃可能留脏 → 跑完 `git status` 必查。
>
> **`sort` 比较器里的第三支常常是死的**（2026-10-03 实测）：`(a < b ? -1 : a > b ? 1 : 0)`
> 用在**对象键**排序上时，`a === b` 永不发生（JS 对象键天然唯一），而"三元分支互换"后的
> `(a < b ? -1 : a > b ? 0 : 1)` 仍满足"`< 0` 当且仅当 a < b"，实测 400 组 × n∈[2,1000]
> 随机键的输出**全部一致** —— 构造不出输入。此时按优先级应当**简化源码**
> （改成 `a < b ? -1 : 1`：死分支消失，残留的三元互换即得降序，字面量用例当场杀掉），
> 而不是加白名单。判别口诀：**"这支什么时候会走到？"答不上来就是死分支**。
>
> ⚠️ **改动引擎控制流（多跑一次 `deps.verify` 之类）之后，必须复跑 site 口径**：
> `mutation-check` 的 `verify` 桩是按**调用次序**脚本化的，多一次调用会让某些用例
> 悄悄不再触达它要钉的属性 —— 用例照样全绿，位点却从此存活。2026-09-24 加基线验证时
> 实测到：`[413]`（待修任务只算"没完成且没跳过"的）被缴械，症状是
> `&& → || @463` 稳定存活，而 `npm test` 一句都不红。
> 另一个同类陷阱：往重修上下文里**复制失败摘要**会冲掉"这条线索归谁"的断言依据，
> 所以基线注记只报命令名与退出码，原因留在给操作者的日志里。

## `build` 之后的产物与集成 IT（`smoke:artifact` 起的那些段）

- `artifact-smoke.mjs`：累计 `failed` 不早退；查 `dist/index.html` 存在、`dist-electron/**/*.js` 全量 `node --check`、
  headless 两次 stdin 协议退出码
- `receipt-verify-smoke.mjs`（P0-②，2026-10-03 新增）：子进程跑 `receipt-verify-main.js`，五档裁决 × 五个退出码。
  它验的是"外部可验证"这条产品主张本身 —— 单测覆盖 `shared/delivery-receipt.ts` 的纯逻辑，
  而退出码（下游唯一消费的东西）错位、`--replay` 漏传 cwd、tampered 还去复跑，单测一律看不见
- `e2e-snapshot-secrets.cjs`：直接 `require` 构建产物 `dist-electron/electron/agents/sensenova-api.js`，
  mock fetch 断言外发 prompt 不含密钥（6 项）
- `admission-gateway-it.mjs`：spawn 真网关子进程，**硬编码端口 8941 + 固定 1500ms sleep**
- `coze-bridge-it.mjs`：占 **8933 / 8934**
- `import-headless-run-it.mjs`：`spawnSync` 打 `scripts/import-headless-run.mjs`，断退出码与 stderr 文案

固定端口 + 固定 sleep ⇒ **并发跑、或机器负载高时会假红**。判定方法是单跑复现，而不是"重跑一次绿了就归因环境"。

## `check:doc-claims`：把「四同步」这条纪律接上电（2026-10-06 新增）

上面那些「第 N 步」引用与三份文档里并存的 20 / 23 / 27 三种段数，是同一类缺陷的两个面：**约定写在
文档里，而没有任何判据看它**。SKILL.md 早就写了「碰 verify 链必须同改四处」，这条纪律被违反了三次
（2026-09-28 序号漂、2026-10-03 `smoke:target-range` 进串没进行、2026-10-06 三个新段进了串而 README
与本表停在「23」这个旧数）。所以这次不是再写一遍规则，而是给它加判据：

- **段数**：真值 = `package.json` 里 `verify` 按 `&&` 切出的段数。README / 本表 / SKILL.md /
  `CONTRIBUTING.md` 里**每一处**「N 段」声明都要等于它；「第 N 段」这种序数引用与「B-1 段」这种
  名字碎片被显式排除（两个排除项都是实测踩出来的，不是想象中的）。
  ⚠️ `CONTRIBUTING.md` 是 **2026-10-31** 发布收尾时补进这张表的：它当时停在「33」这个旧数，
  而链早已是「36」—— **漂了三个版本没人发现**，正因为它不在这张表里；而它是最常被新贡献者
  读到的那一份（PR 模板也指向它）。这条补齐本身就是「纪律没有判据就会漂」的第四次复发。
- **逐段有名**：链里每一段的 npm script 名必须在 README 与本表都被提到 —— 抓的就是「进了串却没写行」。
  段名按 **token 边界**匹配：`build` 是 `build:headless` 的前缀，纯 `includes` 会让只写了后者的文档
  被判成两段都有行（与 `check-script-wiring.mjs` 2026-10-05 那次改严同族）。
- **用例数**：真值 = 默认配置下 `vitest list` 的输出行数（现跑，约 4s，不执行用例）。文档声明的
  「A 通过 + B 跳过」要在两份文档里一致，A 要等于现跑数，写了「合计 T」就必须 T == A+B。

**三条判据的红线口径**：任一处**读不到**声明也 FAIL —— 文档措辞一改而正则匹配不到，这道门禁就会
变成永远绿的摆设，而它承诺的恰好是「这些数字不会骗人」。带 `OX_SMOKE=1` 跑时真实 API 用例会被收集，
文档数必然不符，所以那种配置下直接 FAIL 并说明原因，而不是去猜该匹配哪个数。

**注入点自己不许写死数字**：段数从 `package.json` 现算、用例数与合计从 README 现读、
变异规模从 `site-baseline --json` 现取 —— 这套锚点 2026-10-06 就漂过一次（段数从「27」涨到「28」
那一轮，三条写死旧值的用例锚点同时 0 命中，报的是「构造没成立」而不是「判据失效」）。派生失败时脚本 exit 1，
而不是把没跑成的用例算进通过数。

**判据体检怎么复跑**：`node scripts/doc-claims-injection.mjs` —— 正向对照 + 10 条注入（段数漂 / 历史数字紧贴「段」字 / **段数漂在 `CONTRIBUTING.md`**（2026-10-31 补，证明第四份文档真的归这张表管）/ 用例数漂 / 算术漂 / 清单漏行 / 措辞漂到读不到 / 串里重复段 / 在册目标数漂 / 基线位点数漂），逐条断言会红并在 `finally` 里按内存原文还原，最后逐文件哈希核对。它**刻意不进 verify**：它会临时改写 README / gates.md / `CONTRIBUTING.md` / package.json，接进门禁链等于让门禁自己制造脏文档现场；被强杀后留下的现场由它的正向对照抓（不注入必须绿）。

**它管不到的**：只查数字与段名，不评价某一段的判据好不好；`CHANGELOG.md` 与 `docs/*.md` 里的历史数字
**刻意不查** —— 那是 dated 记录，改它们等于伪造历史。`--list` 是维护视图（它自己不判红，否则没法用来诊断）。

## CI 与本机 verify 的口径差

`.github/workflows/verify.yml`：

- `verify` job：矩阵 `ubuntu-latest` + `windows-latest`，node 22，`ELECTRON_SKIP_BINARY_DOWNLOAD=1`，
  `npm ci` + `npm run verify`，**无 `timeout-minutes`**
- `mutation-full` job：**只在 ubuntu**、`timeout-minutes: 35`、跑 `npm run mutation:audit`
  → site 口径全位点在本机 verify 里**从不执行**，锚定文件改动的真实回归面只有推上去才知道
- `cli-macos` job：**只在 macos-latest**（2026-10-17 新增，缺口 A4）：`build:headless` +
  `build:cli` + `smoke:cli-pkg` + `smoke:demo`。桌面端 macOS 产物仍刻意不出
  （无签名凭据、未签名 .app 被 Gatekeeper 拦 —— electron-builder.yml 顶部有完整论证），
  这个 job 证明的是 `npx oxcommander` 这条**纯 Node 分发通路**在 mac 上真的通。
  零凭据零网络零固定端口，失败即该通路坏，与 verify 两格互为补充而非重复。
- 两个 job 的 checkout 都是 `fetch-depth: 0`。**这不是可选的**：`actions/checkout@v4` 默认 depth=1，
  那种仓库没有 `HEAD~1`，`mutation:touched`（按现在的 `package.json` 排在 `mutation:baseline` 之后、共 37 段的链里）定不出基线 —— 2026-09-25 就是这样让
  两个 verify job 从 `2afd002`（引入这一步的那笔）起连红了几笔，而本机（全历史）一直绿。
  当场可复跑的复现（10 秒，造出"干净树 + 无父提交"的 CI 原形）：

  ```bash
  rm -rf /tmp/sh && git clone --depth 1 file:///d/ox/ox-commander /tmp/sh
  git -C /tmp/sh update-index --skip-worktree scripts/mutation-touched.mjs
  cp scripts/mutation-touched.mjs /tmp/sh/scripts/   # skip-worktree 让改动静音 ⇒ 状态仍"干净"
  node /tmp/sh/scripts/mutation-touched.mjs; echo RC=$?   # 期望 RC=1 + 那句人话
  ```

`.github/workflows/release.yml`：`verify` job 先跑 `npm run verify`，`build` job 才 `build:dist`
（以前这里写的是"打 tag 直接 build:dist、不先跑 verify"—— 按 2026-09-25 的文件核过，那句是错的）。

> 本机没装 `gh`：读 workflow 只能推断，别把"文件里写了"当成"CI 跑过"。要结论就去 Actions 页看，或先装 `gh`。
> 查结论有个不用 token 的办法：`GET /repos/.../commits/<sha>/check-runs` 的 `name`/`conclusion` 可读，
> 但 **job 日志正文匿名读不到**（`output.title`/`summary` 实测为空），定位红点仍要人贴日志。

## 边界：site 审计的算子集不含数值比较

`--list` 实测（2026-09-25，同日第二次核）：`electron/engine/orchestrator.ts` 的 33 个位点只来自
`&& → ||`、`|| → &&`、`=== → !==`、`!== → ===` 四种算子。**`<=` / `>=` / `<` / `>` 不在算子集内**
（脚本文件头「已知局限 2」自己写了"抓不到数值边界写错"）。
注意"只有四种"是**按文件**成立，不是算子集本身：同一份 `--list` 里 `scoped-env.ts` 有
`继续(continue) → 中断(break)`、`llm-client.ts` 也有，`path-policy.ts`/`registry.ts` 有 `return true → false`。

所以 `PASS: 无存活变异 —— 全部 N 处位点已逐点验证` 这句话**不能给数值边界类断言作证**。
引用它之前先问：我新写的那几处是不是那四种算子之一？不是的话，该位点根本不在审计范围内，
"全杀"与它无关。这类判据的机制只能靠**差分**（摘掉实现必须红）或扩算子集
（脚本要求扩之前先确认不会引入等价变异噪声，且那会改变位点总数）。

## `check:test-side-effects`（2026-10-17 新增，段 30）

**它盯的是一类躲得过全绿报告的缺陷。** 2026-10-17 体检在 `%TEMP%` 里发现 **18352 个 `ox-*`
目录**（15876 个为空）。根因是测试文件在**模块顶层** `fs.mkdtempSync`：

- `vitest list` 只导入不执行用例 —— 顶层的建目录**每次收集都跑**；
- 清盘写在 `afterAll` 里 —— 用例没跑，`afterAll` **就不被调度**。

于是「建」总是发生，「清」却不一定。最坏的一处 `src/sandbox-llm-call.smoke.test.ts`
（3 条用例整体挂在 `skipIf(!enabled)` 下，默认跑 **0 条断言**）贡献了 499 个残留目录 ——
**一个从不执行任何断言的文件，唯一的副作用是制造永久垃圾**。

这类东西在 `Tests N passed` 里**完全看不见**：副作用发生在断言之外，而全绿的报告会让人
以为"测试很干净"。所以它是一道**不跑用例就能看见它**的静态检查。

### 判据

| 判据 | 命中条件 | 为什么红 |
| --- | --- | --- |
| A | 顶层建目录/写文件，且全文件没有任何 `rmSync` | 每次导入泄漏一份，没人清 |
| B | 顶层有副作用，且文件里存在 `skipIf`/`skip` 门控 | 门控跳过时 `afterAll` 不调度 —— 清了也轮不到 |

**刻意不禁止**「顶层建 + `afterAll` 清」这个既有写法：`cli-agent` / `cli-agent-env` /
`sandbox-path` / `mutation-residue` 四个文件走的就是它，放大重试窗口后残留实测归零。
判据为难的是**必漏**的两种形态，不是所有顶层副作用。

### 已知边界（别把它读成"已修"）

- `cli-agent.test.ts` 的清盘**至今仍每次漏一个非空目录**。抓到的真实错误是
  `EBUSY ... rmdir <dir>` —— 锁的是**目录本身**，把重试窗口从 0.5s 放到 12s 照样漏，
  而测试结束后手动删同一个目录立刻成功。剩余假设：`dispatch` 起的 node 子进程在
  `afterAll` 时还没真正退出，而它的 cwd 指向该目录。根治要动适配器，本次没做。
  本段**抓不到它** —— 它有 `rmSync`（判据 A 不命中）、无门控（判据 B 不命中）。
  **别把本段 PASS 读成"临时目录没有泄漏"**，它只证明没有那两种必漏形态。
- 「顶层」按**缩进 0** 判定，不用 AST：缩进 0 一定在模块顶层（保守方向，不漏报），
  代价是识别不了奇怪的格式化。注释行与缩进的调用都排除（自检里有反向样本）。
- 副作用清单是**显式枚举**的（`mkdtempSync` / `mkdirSync` / `writeFileSync` /
  `appendFileSync` / `copyFileSync` / `rmSync` / `rm` / `renameSync` / `symlinkSync`）。
  新增一种留盘 API 而不更新这份清单 ⇒ 那一类不被看见。
