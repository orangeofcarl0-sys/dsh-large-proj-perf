# 架构与实现

> **验证边界**：本文对 dsh 内部实现的描述以 **dsh 0.3.0-rc.1** 为准（其插件作用点
> 包与 0.3.0-alpha.1 逐字节一致），并保留 0.2.2 的关键差异。dsh 每升一个版本，文中
> 的方法名与结构都可能变化——升级后请以
> `tests/verify_compat.mjs` 的断言结果和实际 `stats.get` 为准，不要默认本文仍然
> 成立。

本文面向维护者：说明每个能力针对的具体阻塞点、如何探测宿主结构、装上之后改变了
什么、探测失败时会发生什么，以及如何新增一个能力。

性能数字见 [MEASUREMENTS.md](MEASUREMENTS.md)；版本矩阵见
[COMPATIBILITY.md](COMPATIBILITY.md)。

## 1. 问题分类

大会话的代价可以分成四侧：

| 侧 | 环节 | 症状 |
|---|---|---|
| **写入** | `Session` 构造时逐事件 `snapshotJsonValue` + `deepFreeze`；`encodeMaterialization` 把整个 seed 拼成一个字符串 | fork 与落盘都要复制/序列化全部事件 |
| **读取** | 打开时把整份 zstd 日志变成内存事件数组；再对 29 个投影单元逐个 `def.apply` 折叠全部事件 | 首次打开慢，量级见 MEASUREMENTS §1 |
| **驻留** | 三处事件缓存都按「会话条数」限容，不按字节 | 稳态 RSS 随会话数线性增长，见 MEASUREMENTS §2 |
| **渲染** | 浏览器拿到窗口后**全量挂载**（上游没有虚拟滚动），且投影快照里装着全部 turn | 见 RENDER-ANALYSIS §5–§8 |

对应的能力（数字统一由 MEASUREMENTS / RENDER-ANALYSIS 持有，本文不重复）：

| 侧 | 能力 | 效果 |
|---|---|---|
| 读取 | `fastTurnOutline` | 240k 冷读 31.4 → 5.14 s；91k fold 772 → 27 ms（MEASUREMENTS §2.4.10） |
| 读取 | `fastMessageFeedback`（0.3） | 组件 fold 682 → 12 ms；与其它 fold 共同使 91k 首行 −56%（MEASUREMENTS §2.4.10） |
| 读取 | `fastTitleInput`（0.3） | 组件 296 → 10 ms；状态逐字节相等（MEASUREMENTS §2.4.10） |
| 驻留 | `memoryBudget` | 只读稳态随预算收紧；Web live Agent 不在预算内（MEASUREMENTS §2.4） |
| 渲染 | `clientContainment`（浏览器侧） | 批量翻页阻塞约减半（RENDER-ANALYSIS §7） |
| 渲染 | `renderTiming`（诊断） | 首行/稳定/长任务 + 服务端每页耗时与字节 |
| 写入 | 零拷贝 fork | 直测有收益，但 UI 不走这条路（MEASUREMENTS §1.4） |
| 写入 | `chunkedMaterialize` | 帧数增加，字节不变（MEASUREMENTS §1.4） |
| 读取 | `coldWriteBack` | 无耗时收益，默认关（MEASUREMENTS A.2） |

## 2. 装配契约：`deps` 与 `runtime`

所有模块的入口是 `install(deps)` 或 `createXxx(deps)`。`deps` 由
`lib/context.js` 的 `createDeps()` 构造，**构造时全部就绪且 `Object.freeze`**：

```js
// lib/context.js
createDeps({ ctx, config, stats, log, logErr, disposers,
             safeGet, sessionEventsOf, sessionLogOffset,
             cacheIdentityOf, yieldLoop, setConfigValue,
             setPatchStatus, recordFork })
```

约定：

- **`disposers`**：模块把还原动作 push 进来，`apply` 返回的函数按**逆序**执行并逐个
  try-catch。
- **`setPatchStatus(key, status)`**：写入 `stats.patches[key]`，这是 `stats.get` 里
  `patches` 字段的唯一来源。
- **`safeGet(ctx, name)`**：包一层 try。cordis 下取不存在的服务会抛，直接 `ctx.get`
  会让整个 `apply` 中断。
- **懒装配**：`sessionPersistence` / `webServer` / `sessionProjections` /
  `sessionQuery` / `sessionProjectionCache` 都不是启动即就绪的。`apply` 用
  `ctx.inject([...], cb)` 等它们出现；回调里把 `deps.ctx` 换成子上下文
  （`withCtx(deps, sub)`），其余字段原样复用。

### `runtime`：为什么需要第二级

`deps` 是只读的，但有一类东西**在装配时还不存在**：`backfill` 句柄由
`index.js` 在 `setTimeout` 之后创建，而 `api.js` 的 `config.set` 要用它判断
「启动定时器是否已触发」。

如果 `api.js` 在 `installApi` 时解构它，拿到的是 `undefined` 且永不更新——这正是
v1.9.0 及之前的一个真实 bug：**打开 `backfillOnBoot` 不会补跑扫描**。
（`installApi` 走 `ctx.inject(['webServer'])`，webServer 早于 backfill 创建。）

所以分成两级：

| 对象 | 何时就绪 | 谁能用 | 用法 |
|---|---|---|---|
| `deps` | 构造时 | 所有模块 | 直接解构 |
| `runtime` | 运行期逐步登记 | **只有 `api.js`** | **每次用时** `runtime.backfill.get()` |

**新增模块时只拿 `deps`。** 如果确实需要晚绑定的东西，说明它依赖了运行期才出现的
状态——把该状态登记进 `runtime`，并在使用时取值，绝不在装配时解构。

## 3. 四个补丁

每个补丁遵循同一套模式：**探测 → 安装 → 失败即跳过并上报状态**。没有任何补丁会在
特征不符时强行 patch。方法替换统一走 `lib/patch-target.js` 的 `wrapMethod`
（见 §5）。

### 3.1 零拷贝 fork

**patch 什么**：`SessionStore.prototype.fork(source, boundary, childSessionId)`。

**为什么能省**：原生 fork 把源会话的事件逐个 `snapshotJsonValue` 深拷贝再
`deepFreeze`。但 live 事件在 append 时已 `deepFreeze`，可以走 `SessionStore` 的
`eventState: 'shared-frozen'` 通道（`Session.fromRestore`）直接复用引用。

**探测条件**（三协议，按优先序自动选择）：

| 标签（日志原样输出） | 依据 |
|---|---|
| `0.1.7 forkSeed` | 模块导出 `buildForkSeed` + 原型有 `_forkBoundary` / `_resolveForkSource` |
| `0.1.3 eventState` | 原型有 `_forkSeed` + `prepare` 源码含 `eventState` |
| `alpha.5 seedSource` | `prepare` 源码含 `seedSource` 与 `persistence` |
| `unknown` | 都不匹配——补丁仍装上，但每次 fork 走 `capable=false` 分支 |

**与原生对齐**：0.2.2 起原生 fork 不再给子会话写 `parentSession`，补丁必须与同版本
原生行为一致。实现按原生源码探测 `nativeSetsParentSession`，两代都对。

**探测失败**：`SessionStore.fork` 不存在且检测到 `sessionData` → `retired`（0.3）；
`SessionStore.fork` 不存在且无 `sessionData` → `inactive`；`sessions` 服务缺失 →
`inactive`；运行期抛错 → 打日志并回退原生（计入 `stats.fallbacks`）。

**已知局限**：dsh 0.2.2 的服务端 `session/fork` RPC 不再调用这个方法，改为自建
`buildForkSeed` 后走 `agents.create({seed})`。所以本补丁在 Web UI 的分支会话链路上
**从未被调用**（实测 `stats.forks = 0`）。直测（`debugApi` 暴露的 `debug.fork`）
仍有收益，量级见 MEASUREMENTS §1.4。

**0.3 退役**：`SessionStore.fork` 与其协议在 0.3.0-alpha.1 中消失（rc.1 相同）；fork 迁到
`SessionData.fork(childId, options)`（异步、数据层），新的 fork seed 通过
`buildForkSeed` 复用冻结前缀。插件不再安装该补丁，`stats.patches.zeroCopyFork`
为 `retired`。

### 3.2 分片 materialize

**patch 什么**：`persistence.encodeMaterialization(...)`。

**为什么能省**：上游把整个 `events` 拼成一个 body 字符串再压成一个 zstd frame。
事件量极大时单个字符串会触及 V8 上限（`RangeError`）。补丁改成每
`materializeChunkEvents` 个事件一个 frame——多帧是解码端 `scanZstdFrames` 的
原生格式，字节兼容。

**形态探测**：

| 形态 | 签名特征 |
|---|---|
| 0.1.3+（`isNew`） | `encodeMaterialization(meta, inheritedEventCount, events)` + `const body = eventLines(events)` |
| legacy | `eventLines(events, this.packChunks)` + `compressZstdFrame` |

0.1.3 分支的头帧直接复用原方法（`events.length === 0` 时只产 header 帧，编码器归
上游），不重写。

**探测失败**：方法不存在 → `inactive`；签名不匹配 → 打 `signature mismatch` 日志 +
`inactive`。

**实测边界**：只改变帧数，不改变字节总数与耗时（MEASUREMENTS §1.4）。它解决的是
内存峰值与 `RangeError`，不是吞吐。

### 3.3 turnOutline 折叠加速

**patch 什么**：0.2.x 替换 `registry.registrations.get('turnOutline').def.apply` 与
`.def.init`；0.3.x 只替换 `sessionData.states.buildCell` 的 `turnOutline` 分支
（冷读构建），**live `def.apply` 保持上游**。

**为什么 0.3 不动 live apply**：0.3 的 projection change feed 用
`wire.view(state)` 的 `Object.is` 门控。若 live apply 原地修改 `turns` 数组，视图
引用不变，新 turn 不会推送。冷读只构建一次 cell，`buildCell` 内部用线性 fold 即可；
live 继续走上游 apply，每次返回新数组，change feed 正常。

**为什么能省**：上游 `apply` 每次 `turn/start` 执行 `turns: [...state.turns, next]`、
每次 `user/message` / `turn/end` 执行 `turns: [...state.turns.slice(0, -1), fixed]`
——整数组复制，N 个 turn 是 O(N²)。它在冷读总耗时中占绝对多数，量级见
MEASUREMENTS §1.2–§1.3。

**语义等价的硬要求**：这是替换投影语义，任何一个字段与上游不同都会让同一会话在
不同路径下渲染出不同 outline，并把差异写进缓存行。三层保证：

1. `preview` 逐字复刻上游（`limit*2` 提前截断、空白压缩、省略号；prompt 50 /
   response 120）；
2. fold 逐 case 复刻（turn 号不递增则忽略、只取第一条 user 消息、空白 prompt 不
   写入、assistant draft 覆盖、`turn/end` 提交）；
3. **安装前跑运行时等价探针**：15 条覆盖全部分支的合成事件流，分别跑上游 `apply`
   与我们的 fold，`JSON.stringify` 结果必须相等，否则 `inactive` 并打日志。

> 为什么用运行时探针而不是源码特征串：0.2 的 projection registry 与 0.3 的
> State Map 都把 `definition.apply` 包成了转发函数，**拿不到原始源码**。

另外，0.2 路径下 `init` 必须返回**新的**可变状态——上游 `init` 返回模块级共享的
`EMPTY_OUTLINE` 常量，原地改它会污染所有会话。0.3 的 `buildCell` 直接使用线性
fold 新建的状态，不经过上游 `init`。

### 3.3.1 messageFeedback 折叠加速（0.3）

**patch 什么**：只替换 `sessionData.states.buildCell` 的 `messageFeedback` 分支；
live `def.apply` 保持上游。

**为什么**：上游对每条 append 的 `assistant/message` 做
`state.targets.includes(id)` 再 `[...state.targets, id]`，两者都是 O(n)，长会话
累积成 O(n²)。rc.1 的 91k 会话 profile 里这项 self time **911 ms**，是日志解码
之后最大的单项。冷 buildCell 改用 `Set` 去重 + 一次 push；其余事件
（feedback put/delete）仍委托上游 `def.apply`，zod 校验与 items 顺序不变。

**等价性与收益**：与 turnOutline 相同的运行时探针（append / 重复 / replacement /
feedback put·delete / 其他会话），失败则 `inactive`；完整复测组件 **681.8 → 11.8 ms**
（§2.4.10），与 turnOutline / titleInput 共同把 91k 冷读 5.48 → 3.33 s、Web 首行
8.81 → 3.88 s，返回字节完全相同。

### 3.3.2 titleInput 清洗 fast path（0.3）

**patch 什么**：只替换 `sessionData.states.buildCell` 的 `titleInput` 分支；
live `def.apply` 保持上游。

**为什么**：上游对每条 `user/message` 调 `extractTextContent` + 5 组全局正则
（OSC/CSI/ESC/control/directional）+ 空白压缩。长会话 11,376 条 4 KB 消息 =
4,550 万字符，实测 296.2 ms（§2.4.10）；其中 0 条含控制字符。

**做什么**：第一条 eligible 消息照常用本地 `textOf()` 拼接并保存原始 text；
之后逐 text block 用码点状态机找第一个“清洗后仍会保留的非空白字符”：
遇到控制/ESC/方向字符就整条委托上游 `def.apply`。正常消息第一个码点即命中，
不再拼接全文。`first/count/lastSeq` 与上游逐字节相等。

**注册时机**：`titleInput` 由 `dsh-session-title` 的 Service.init 注册，可能晚于
插件安装；因此 wrapper 在第一次真正构建时对传入的 def 跑等价探针，失败则
`inactive` 并永久交回上游。

**收益**：完整复测组件 **296.2 → 10.0 ms**（§2.4.10）；与另两个 fast fold
共同把 91k 冷读 5.48 → 3.33 s、Web 首行 8.81 → 3.88 s。定向 A/B 见 §2.4.9。

### 3.4 事件缓存字节预算

**patch 什么**：三处

| 目标 | 手法 |
|---|---|
| `sessionQuery._observations.store` | 包装实例方法，插入后按估算字节总量淘汰；`keepId` 保护刚插入的条目 |
| `_observations.evictPastCapacity` | 包装实例方法；上游在 store 与 lease 释放两处调用它，释放后立即复查字节预算 |
| `persistence` 原型的 `decodeStoredLog` | 包装原型方法，解码完成后裁剪 `coldLogMemo`（至少保留最新一条） |

**为什么需要**：上游的淘汰判据只有 `cache.size <= cacheCapacity`——只看条数，
5 个大会话与 5 个小会话在它眼里一样。稳态内存的实测见 MEASUREMENTS §2.3/§2.4。

**估算**：`lib/event-bytes.js` 按事件类型分层：类型内 ≤1024 个事件全量
stringify，较大类型每种采样 128 个；估算 `JSON 字节 × 1.15 + 字符串值个数 × 40`，
下限 400 B/事件。小类型精确计费避免了真实会话长尾消息被采样漏掉；字符串
header 项修正了 `JSON×1.15` 对真实会话约 2 倍的低估。校准见 MEASUREMENTS
§2.4.1（7 组真实/合成 fixture，误差 −18%~+14%）。

**安全判据**：只删 `refs === 0`（未被 lease 钉住）的条目，与上游
`evictPastCapacity` 同一判据。刚插入的条目永不因预算被删（单条超预算时保留并
计入 `stats.memoryBudgetOverBudget`）；全部被 pin 时允许暂时超预算，lease
释放后复查。

**观测**：`stats.memoryBudget = { budgetBytes, cachedEntries, cachedEvents,
estimatedBytes, memoEntries, memoBytes }`。

**边界**：live Agent 的事件树不在这两处缓存内，dsh 没有公开的 live Session
驱逐接口。Web 打开一个会话会 promote 成 live Agent；缓存条目即使被淘汰，live
Agent 仍持有 events 数组，内存不会下降（MEASUREMENTS §2.4.3）。预算只约束
passive read 的缓存条目。live 驱逐/日志窗口化的源码与动态分析见
[LIVE-SESSION-ANALYSIS.md](LIVE-SESSION-ANALYSIS.md)。

**探测失败**：`sessionQuery._observations.cache` 不可达（上游改了私有字段名）→
`inactive`，不做任何猜测。

## 4. 非补丁：渲染链路、运行时检查与默认关的能力

### 4.1 渲染链路：诊断、窗口预算、客户端 containment

浏览器侧的完整分析见 [RENDER-ANALYSIS.md](RENDER-ANALYSIS.md)。实现分三块：

**`lib/render-timing.js`（诊断，默认关）**
包装两个点：`sessionProjections.snapshot`（同步热路径，记录耗时与单元数）与
`sessionController` 内部 `webController.follow` / `historyController.events`
（记录首帧耗时、`startedAt`、事件数、序列化字节、`sessionId`/`beforeSeq`）。
写进 `stats.render.{snapshotCount, snapshotMs, snapshotMaxMs, lastUnits, pages[]}`。

另有 **jump burst 聚合**：连续 `older` 页间隔 < `JUMP_BURST_GAP_MS`（1500 ms）
时合并成一条 `kind:'jump'` 记录（页数、事件数、字节、总耗时）。这是
`loadThrough`（逐页回翻、全部攒完才发布一次）在服务端的指纹；单页普通翻页
不记成跳转。

还有 **`ws.send` 计时**：从 dsh 安装根解析 `ws`（ESM → `process.argv[1]` →
dsh-session 反推，三条候选），包装 `WebSocket.prototype.send` 的回调，只记录
≥64 KiB 的帧，写进 `stats.render.sends = [{t, sentAt, bytes}]`。它把「服务端产出
之后」再拆成写队列等待（`server.t → send 调用`）与 deflate+写入
（`send → 回调`）；配合客户端 `event.timeStamp` 得到网络+inflate。冷读后 deflate
会显著变慢，写队列在热读时精确等于 control 帧的写耗时；数字见
RENDER-ANALYSIS §6。

> **为什么能包装内部对象**：`sessionController` 是 cordis 服务，其构造函数把
> `historyController` / `webController` 放在实例上（`dsh-api-session-controller`
> `src/index.ts:208-210`）。二者都是普通对象，直接替换方法即可；这与
> `memory-budget.js` 摸 `sessionQuery._observations` 是同一类做法，都带能力探测。

**`lib/history-budget.js`（默认关）**
`maxInitialMessages`（消息上限，**同时压 `turnWindow.minMessages`**）与
`maxPageBytes`（按 JSON 长度估算，超限时下调 `maxMessages` 重算，最多 3 次）。
只改请求参数，不改分页语义；`hasMore` 仍由上游按实际切页位置计算。

> 实测教训：客户端请求 `maxMessages: 500`，但 `paginate` 在「≥50 条消息且跨过
> ≥2 个 turn」时就切页，所以短 turn 会话的真实首屏远小于 500 条。**只压
> maxMessages 对这种会话完全无效**（见 RENDER-ANALYSIS §4 事实 2）。

**`lib/client.js`（浏览器端，受 config 控制）**
dsh 的客户端模块表按「经典脚本 + 惰性工厂」加载：`package.json` 声明
`dsh.client = { platform: 'web' }` 与 `exports["./client"]`，文件形如
`window.__ModuleLoader__.load({ id, factory })`（与官方 decoration 模板一致，无需构建）。
客户端插件必须 `inject: ['remote']` 才拿得到 `ctx.get('remote')`——客户端 cordis
的服务访问要显式声明。

- `clientContainment`（默认开）：行数 >80 时在 flow 容器上打
  `data-dsh-perf-dense`，CSS 给第 30 行之后的离屏行加
  `content-visibility: auto; contain-intrinsic-size: auto 120px`。
- `renderTiming`（默认关）：
  - `PerformanceObserver` 收 `long-animation-frame`（用规范字段
    `blockingDuration`，并采 `renderStart` / `styleAndLayoutStart` / `scripts[]`），
    缺失时退回 `longtask`；
  - 100 ms 心跳（`scheduler.postTask` background，缺失时 `setTimeout`），
    用来区分「真异步等待」与「大量短任务」；
  - **`$stream` 钩子**：包装 `ctx.remote.$stream` 并保留 `options.name`，
    区分 `session event stream` / `session control stream` 等逻辑流，记录
    「打开 → 首个 item」的时间。这是「首帧到底是谁」的唯一判据；
    只在诊断模式安装（它会改写应用所有逻辑流的公共入口）；
  - **WS 帧时间戳**：从 `remote.streams.socket`（TS private，运行时是普通属性）
    挂一个 `message` 监听器，记录 `event.timeStamp`（真正的到达时刻）、帧字节数与
    `streamId → endpoint` 归属。**归因必须用 `timeStamp`**：监听器自身可能被
    应用解析大帧后的微任务检查点推迟，用监听器时间会把服务端成本算到浏览器头上
    （差值量级见 RENDER-ANALYSIS §3）；
  - 窗口：首屏（导航 → 首行 → 首帧 → 稳定）、回合跳转
    （`data-chat-history` 进入 loading 到行数稳定）、滚动跳变
    （逐帧 `scrollTop` + 锚点行漂移 + 输入意图）；
  - 回传 `perf.report`（独立 64 KiB 上限）；非 200 时只丢最旧一半，不清空整队。
- `window.__dshPerf`：`state()` / `jumpToTurn(n)` / `scrollTest({rounds})` /
  `benchMarkdown({text, iterations})` / `flush()`。`benchMarkdown` 从 seed 模块表
  `require('@deepseek-ai/dsh-client-ui-primitives')`，分别跑 GFM 解析、分离容器
  的 `MarkdownText` 挂载、`FenceMathBlock`、`useCodeHighlighter` 回调；
  离屏代码块被 `IntersectionObserver` 门控，**不能**用 `CodeBlock` 量高亮。

**硬约束**：`exports["./client"]` 指向的文件缺失会让整个 `clientModules`
服务**启动失败**（不是降级）。`tests/verify_compat.mjs` 有断言同时检查声明、
文件存在与包名 id，缺一不可。

### 4.2 heap 上限告警（不是补丁）

`lib/index.js` 在 `apply` 时读一次 `getHeapStatistics().heap_size_limit`，低于
`heapWarnBytes`（默认 6 GiB）打告警。它不在 `stats.patches` 里——不是补丁，没有
install / dispose 生命周期。

### 4.3 冷读回写（默认关）

包装 `sessionProjectionCache.hydratePrepared`，冷读后把已折好的状态写成缓存行。

**实测无耗时收益**（有行 19.1 s vs 无行 18.9 s，见 MEASUREMENTS 附录 A.2）。
保留原因只有一条：让 dsh 自己的列表读（`cachedSnapshot`，零 I/O）看到更新数据。
默认关，因为每次要写约 10 MB。

### 4.4 冷会话补行（默认关）

`lib/backfill.js`：启动 15 秒后扫描磁盘上的大会话，把缺失或陈旧的投影缓存行补上。
解码按 zstd frame 逐帧异步 + 帧间让出，折叠按 `chunkSize` 让出。默认关——它仍是
「读全量日志 + 折全部单元」的重活。

## 5. 补丁基础设施

### 5.1 `wrapMethod`：统一的方法替换样板

`lib/patch-target.js` 提供三个原语：

| 原语 | 作用 |
|---|---|
| `resolveMethod(target, name)` | 取原始方法并判断它来自原型还是自有属性 |
| `wrapMethod(target, name, factory, disposers)` | 替换 + 登记还原 |
| `sourceOf(target, name)` | 取「真实源码」用于特征校验 |

**还原语义**（这是三处补丁此前若不一致就会出错的地方）：

- 原始方法来自**原型**（真实 dsh 服务）→ `delete` 自有属性，让方法回落原型。
  不 delete 会在实例上留副本，遮蔽原型，上游热更新失效。
- 原始方法是**自有属性**（测试 mock、自定义后端）→ 写回原函数。

`sourceOf` 处理的是 cordis 的 Proxy：`ctx.get(name)` 返回的方法被 bind 过，
`String()` 得到 `function () { [native code] }`，特征校验会永远失败。必须沿原型链
取未 bind 的那一份。

### 5.2 三层回退

任一层不满足都不会破坏上游行为：

1. **能力探测**——依赖的方法/导出不存在就跳过；
2. **源码特征校验**（或运行时等价探针）——不匹配就跳过，状态置 `inactive`；
3. **运行时兜底**——补丁抛错时回退原实现（零拷贝 fork 计入 `stats.fallbacks`）。

### 5.3 补丁状态

`stats.patches[key]` 的取值：

| 值 | 含义 |
|---|---|
| `active` | 已安装（**不代表本轮被调用**） |
| `inactive` | 环境缺失 / 特征漂移，自动跳过 |
| `off` | 被配置显式关闭 |
| `retired` | 上游已原生实现该能力，补丁主动退役 |

**`retired` 当前没有使用者**：v1.10.0 移除了唯一会设置它的 `fastInitFor`。保留这个
值是因为它是「上游吸收能力后补丁让位」这一语义的唯一表达；如果长期无人使用，可以在
未来的大版本里删掉。

## 6. 如何新增一个能力

1. 在 `lib/` 建模块，导出 `install(deps)` 或 `createXxx(deps)`。
2. 开头读 `deps.config.<你的开关>`，关闭时 `setPatchStatus(key, 'off')` 后 return。
3. 取服务用 `deps.safeGet(deps.ctx, name)`，不要直接 `ctx.get`。
4. 需要替换方法时用 `wrapMethod`，不要手写「判断自身属性 + 替换 + 还原」。
5. 特征校验用 `sourceOf`；如果拿不到原始源码（例如被包装了一层），改用运行时
   等价探针——参考 `fast-turn-outline.js` 的 `buildEquivalenceProbe`。
6. 每一条「跳过」分支都要 `setPatchStatus(key, 'inactive')` 并打日志说明原因。
   静默跳过是最难排查的故障。
7. 新配置键进 `lib/config.js` 的 `DEFAULT_CONFIG`；数值项同时进 `CONFIG_MIN`
   （防止 `0` 或负数导致死循环 / 清空缓存）。
8. 测试：`tests/verify_compat.mjs` 加宿主特征断言（上游结构还在吗），
   `tests/e2e_real_components.mjs` 加行为断言（装上后行为对吗），
   必要时新增独立套件（逻辑/边界）。跑 `npm test` 并把断言数记进 CHANGELOG。
9. 如果能在真实进程里测出数字，写进 [MEASUREMENTS.md](MEASUREMENTS.md) 并标明
   测量条件与边界。

## 7. 代码结构

```
lib/index.js              编排层：版本探针/补丁装配/定时器/生命周期
lib/context.js            装配契约：deps（冻结、只读）与 runtime（晚绑定槽）
lib/runtime.js            dsh 兼容垫片：日志、safeGet、sessionEventsOf、版本探针
lib/yield.js              分片遍历之间的让出原语
lib/constants.js          跨模块共享的具名常量
lib/config.js             默认值、下限钳制、settings 注册、环境变量覆盖
lib/stats.js              统计与补丁生命周期状态
lib/api.js                HTTP 端点（回环 + 同源校验）
lib/cache-identity.js     投影缓存行 identity 的唯一构造器
lib/patch-target.js       方法替换样板：resolveMethod / wrapMethod / sourceOf
lib/patches/zero-copy-fork.js      零拷贝 fork
lib/patches/chunked-materialize.js 分片 materialize
lib/fast-turn-outline.js           turnOutline 折叠加速
lib/fast-message-feedback.js       messageFeedback 折叠加速（0.3）
lib/fast-title-input.js            titleInput 清洗 fast path（0.3）
lib/memory-budget.js               事件缓存字节预算
lib/render-timing.js               渲染链路计时（服务端分页/投影 + 浏览器样本）
lib/history-budget.js              首屏消息上限与单页字节上限（默认关）
lib/client.js                      浏览器端：离屏行 containment + 渲染计时采集
lib/backfill.js                    磁盘冷会话补行（默认关）
lib/cold-writeback.js              冷读回写（默认关）
tests/                    不随 npm 包发布
tools/                    开发者脚本，不随包发布
```

### 投影缓存行的 identity 契约

读写缓存行时必须与上游 `identityOf` 构造同一个键。真实形状
（`dsh-session-projection-cache`）：

```js
// lifecycleIdentityOf(header)
{
  formatVersion: header.version,   // 第一位
  createdAt: header.createdAt,
  ...header.cwd === void 0 ? {} : { cwd: header.cwd },   // 条件展开
  isSeeded: header.isSeeded,
}
// identityOf(header, inheritedEventCount) 再追加
{ ..., inheritedEventCount: SessionLogOffset(inheritedEventCount) }
```

三个陷阱：`formatVersion` 必须在首位（字段顺序无关但语义上它是格式代的第一 witness）；
`cwd` 缺失时必须**整键省略**，不能写成 `cwd: undefined`；`isSeeded` 是**无条件**写入
（缺失按 `false`）。

`lib/cache-identity.js` 是唯一构造器（v1.10.0 起），`backfill.js` 与
`cold-writeback.js` 都用它——此前两处各抄一份，字段一漂移行就永久失配且静默回退全量
重折。

## 8. 依赖声明

| 包 | 声明位置 | 理由 |
|---|---|---|
| `@deepseek-ai/cordis` | `peerDependencies`（`~4.1.0`） | 宿主提供的单例运行时。官方 `dsh-app-boot` / `dsh-web-app` / `dsh-session-projection` / `dsh-plugin-manager` 全部这样声明。`lib/` 不 import 它并不意味着可以省略——它是插件所处的运行时契约 |
| `@deepseek-ai/schemastery` | `dependencies`（`^3.19.0`） | `lib/config.js` 顶层 `await import()` 的普通运行时依赖。官方 `dsh-plugin-manager` 同样放在 `dependencies` |

`schemastery` 漏声明时的后果不是崩溃，而是**静默降级**：`config.js` 里
`try { schemaLib = await import(...) } catch { schemaLib = null }` 会吞掉失败，
`registerSettings` 见 `schemaLib` 为空就直接 return——配置仍按默认值生效，但不再经
settings 持久化。用户改了配置却发现重启后丢失，是最难排查的一类问题。
`tests/verify_compat.mjs` 有断言锁住这两个声明。
