# 兼容性与插件规范

> **验证边界**：本文的实测结论以 **dsh 0.3.0-rc.1** 为当前基准；0.2.2-rc.1→rc.5、
> 0.3.0-alpha.1 与 0.3.0-rc.1 的每个版本都做过关键包逐文件比对。版本矩阵里每一行
> 的结论来自该版本发布时对关键包源码的逐字节比对，不是对未来的预测。

本文面向维护者：记录各 dsh 版本对插件作用点的影响、破坏性变更、两个容易混淆的
版本语义，以及插件清单规范。

## 两个版本的区分

这是本插件最容易误读的地方，先说清楚：

| 概念 | 位置 | 含义 |
|---|---|---|
| **声明范围（允许）** | `package.json` 的 `engines.dsh` | `>=0.2.2-rc.1 <0.4.0-0`。dsh 的加载门禁只读这一项；范围内就允许加载 |
| **实测验证过** | `lib/runtime.js` 的 `KNOWN_DSH_VERSIONS` | 逐个版本跑过全量测试的清单。不在其中不会阻止加载，但会在启动时打 WARNING |
| **门禁拒绝** | 同上 `engines.dsh` | 超出声明范围 → 日志 `skipping profile bundle`，插件不加载 |

三者不是一回事，但**前两者必须相容**：`KNOWN_DSH_VERSIONS` 里的每个版本都必须落在
`engines.dsh` 内，否则门禁会拒绝加载插件、而运行时清单还在宣称「已验证」。
`tests/verify_compat.mjs` 有断言锁住这条（`verified list: every verified version
falls inside engines.dsh`），并要求两处清单逐项相同。

升级 dsh 到新的 0.3.x / 0.4.x 时先跑 `verify_compat`；0.3.0-alpha.1 已适配，
0.3.0-rc.1 复核通过（插件挂载的包逐字节一致）并登记，新的 0.3.x 小版本若作用点
未变会直接通过。跨到 0.4.x 时门禁会拒绝——那时必须先更新 `engines.dsh`，再补充实测。

## 版本矩阵

按时间顺序，记录每个版本对插件作用点的影响。

> **0.2.2-rc.1 之前的行是历史记录，不是当前支持范围。** v1.10.1 起
> `engines.dsh` 为 `>=0.2.2-rc.1 <0.4.0-0`（0.3.0-alpha.1 适配完成前曾收紧到
> `<0.3.0`），更旧的版本会被加载门禁直接拒绝（日志 `skipping profile bundle`）。
> 保留这些行是因为它们解释了现有代码里那些历史分支（`0.1.3 eventState` 协议、
> legacy `encodeMaterialization` 签名）的来历——删掉之后这些分支会变成无从追溯的
> 考古谜题。

| dsh 版本 | 形态与影响 |
|---|---|
| 0.1.0-rc.6 / rc.7 / rc.8 | fork 走 `prepare(seedSource)` 通道；`initFor` 含 `structuredClone`。rc.8 起上游原生零拷贝，本插件的 fast initFor 随之退役 |
| 0.1.1-rc.1 / rc.2 | 同 alpha.5 形态；rc.2 的 `encodeMaterialization` 是 `(meta, events)` 裸 meta 签名 |
| 0.1.2-alpha.5 / 0.1.2-rc.1 | 新增 `snapshotEvents()`；fork meta 带 `isSeeded` + `inheritedEventCount`；签名变 `(storage, events)` |
| 0.1.3-alpha.2 | **persistence 子系统重写**（见下节）；投影缓存 identity 新增 `formatVersion` |
| 0.1.5-alpha.1 | 会话格式 **v3**（`SESSION_FORMAT_VERSION=3`）；cut/header 语义同 v2，文件名 `session.v3.jsonl` |
| 0.1.5-rc.1 / rc.2 | 仅新增已知事件类型与版本号，作用点零变化 |
| 0.1.7-rc.1 / rc.2 | fork 内部重构：`_forkSeed` → `_forkBoundary` + 模块级 `buildForkSeed`；open-turn 边界从「拒绝」改为「注入 turn 闭合事件」；会话格式升 **v4**；事件词汇收紧 |
| 0.2.0-rc.2 | 插件管理引入严格 peer 门禁；`dsh-session` 重构 tail-repair 并新增 `ToolCallRecovery`（`buildForkSeed` / `SESSION_FORMAT_VERSION` 导出不变）；`llm-deepseek` 拆分为 `-api-key` / `-account` |
| 0.2.1-rc.1 | 门禁新增 `engines.dsh` 且**独占生效**；jsonl 后端改为 cordis 插件形态（只导出 `name`/`apply`/`Config`）；persistence 改为 `ctx.effect` 生命周期 + `listConcurrency` 限流；投影 `register()` 改为返回 effect |
| 0.2.1-rc.2 ~ rc.5 | **纯版本刷新**。关键包源码与 rc.1/rc.3 逐字节一致，作用点零影响 |
| **0.2.2-rc.1** | **五处变更**（见下节）。这是 0.2.x 线上第一个需要改插件代码的版本，也是当前支持下界 |
| 0.2.2-rc.2 | **包版本刷新**。`npm test` 全绿（`verify_compat` 对 rc.2 的真实包源码跑全部特征断言，含新增的渲染链路上游形状断言），已登记进 `KNOWN_DSH_VERSIONS` |
| 0.2.2-rc.3 / rc.4 / rc.5 | **同线小版本，作用点零变化**。逐版本比对：rc.3 只改 `dsh-api-session-controller/lib/typert.host.js` 的类型声明；rc.4 只给 `dsh-session-persistence-jsonl/lib/worker.cjs` 加 `CONTENT_REFUSED` 错误码；rc.5 无源码变化。七个作用点包（session / jsonl persistence / projection / turn-outline / query / session-controller / gateway）的源码逐字节一致。rc.5 上 `npm test` 13/13 全绿，三个版本均登记进 `KNOWN_DSH_VERSIONS` |
| **0.3.0-alpha.1** | **Session/data 分层大更新**（见下节）。`Session`/`SessionStore` 迁到 `dsh-session-store`，fork 迁到 `SessionData.fork`；投影 fold 迁到 `sessionData.states`；投影缓存自动 write-behind。fast fold 重挂 `buildCell`；`zeroCopyFork` / `coldWriteBack` 退役。`npm test` 16/16、403 断言 |
| **0.3.0-rc.1** | **稳定化小版本，作用点零变化**。逐包比对：`dsh-session-store` / `dsh-session-data` / `dsh-session` / `dsh-session-persistence` / `dsh-session-persistence-jsonl` / `dsh-session-projection` / `dsh-session-projection-cache` / `dsh-session-query` / `dsh-session-turn-outline` / `dsh-api-session-controller` / `dsh-agent-loop` / `dsh-web-app` / `dsh-base` / `dsh-api-gateway` / `dsh-client-ui-chat` 的 `src` 与 alpha.1 逐字节一致；`lib` 只有 `dsh-api-session-controller/lib/typert.host.js` 删掉了 `rewind/in-flight` 错误项，与插件作用点无关。rc.1 的差异只在 rewind 清理（typert 错误表、slot 目录、文档）、`HoverCard` disabled 重入驻留、CUA `blockAnimations` 配置，以及依赖稳定化（cordis 4.2.0 / schemastery 3.20.0 / cordis 插件 1.2.0·1.3.0）。插件侧新增 `fastMessageFeedback` 与 `fastTitleInput`；§2.4.10 完整复测（1.17.0-dev.1）：240k 冷读 **31.4 → 5.14 s**、91k Web 首行 **8.81 → 3.88 s**、5×91k 缓存预算 **653.6 → 539.2 / 310.3 MiB**。`npm test` 19/19、440 断言 |

**未验证的版本**：`0.1.3` 正式版、`0.1.4`、`0.1.6` 从未实测（现已不在支持范围内）；
`0.2.2` 的更高小版本出现时，先跑 `node tests/verify_compat.mjs` 与
`npm test`，再决定是否登记。

## 0.3.0（alpha.1 / rc.1）：Session/data 分层

### 结构变化

| 0.2.2-rc.5 | 0.3.0-alpha.1 |
|---|---|
| `dsh-session` 导出 `Session` / `SessionStore` | `Session` / `SessionStore` 在 `dsh-session-store`；`dsh-session` 只保留类型、日志校验与 `buildForkSeed` |
| `SessionStore.fork(source, boundary, childId)`（同步） | `SessionData.fork(childId, options)`（异步，数据层）；`SessionStore` 只负责 `prepare` / `enter` / `announce` |
| projection fold 由 `sessionProjections.registrations` 的 `def.apply` 驱动 | fold 由 `sessionData.states`（`SessionStateRegistry`）驱动；定义在 `states.entries`，用 `entry.def.apply` |
| 投影缓存 `hydratePrepared`，`coldSnapshot` 无生产调用者 | 自动 write-behind：session 创建 / `turn/end` / disposal 三个 mandatory checkpoint；冷读由 `checkpointRowsFor` 供给 |
| `SessionStore.fork` 是零拷贝 fork 的唯一挂载点 | 挂载点消失；新数据层 fork 复用已冻结前缀 |
| `turnOutline` 的 O(n²) `def.apply` | 仍是 O(n²)，但 fold 入口改为 `states.buildCell` |

### 插件作用链路矩阵

| 能力 | 0.3 状态 | 处理 |
|---|---|---|
| `fastTurnOutline` | **active（重挂）** | 只替换 `sessionData.states.buildCell` 的冷读构建，用线性 fold；live `def.apply` 保持上游，避免 0.3 的 `Object.is` 视图门控漏推送 |
| `fastMessageFeedback` | **active（rc.1 起新增）** | 同一 `buildCell` 机制：`assistant/message` 的 `targets.includes()` + 整数组复制换成 `Set` + 一次 push；feedback put/delete 仍委托上游。完整复测组件 **682 → 12 ms**；与 turnOutline / titleInput 共同把 91k 冷读 5.48 → 3.33 s、Web 首行 8.81 → 3.88 s（§2.4.10） |
| `fastTitleInput` | **active（rc.1 起新增）** | 第一条 eligible 消息后不再拼接全文/跑 5 组正则，逐 block 码点状态机判空；控制/ESC/方向字符回退上游。组件 **296 → 10 ms**；状态 `{first,count,lastSeq}` 逐字节相等（§2.4.10） |
| `memoryBudget` | active | `sessionQuery._observations.cache`、`coldLogMemo`、`refs` 判据未变 |
| `chunkedMaterialize` | active | `encodeMaterialization(meta, inheritedEventCount, events)` 未变 |
| `renderTiming` / `historyBudget` | active（默认关，按需开） | controller 分页 / 投影入口未变 |
| client containment | active | 上游行 wrapper 仍无 `content-visibility` |
| `zeroCopyFork` | **retired** | `SessionStore.fork` 消失；新 fork 在数据层，上游已复用冻结前缀 |
| `coldWriteBack` | **retired（默认 off）** | 上游自动 checkpoint 写回；插件不再挂 `hydratePrepared` |
| backfill | 默认关；0.3 上仍按旧路径工作 | 冷读缓存语义变了，开启前先复核 |

### 数据与测试

- `SESSION_FORMAT_VERSION` 仍为 v4；`dsh-session-persistence-*` 新增
  v0→v1→v2→v3→v4 迁移链。
- 0.2.2 的合成 fixture 有两类不兼容：`invalid persisted inbox splice at session seq N`
  与 `Cannot read properties of undefined (reading 'length')`。它们是 fixture / 校验
  问题，不是插件回归；小型会话与 91k fixture（`session-mem-probe-91k-1`）可读。
- 91k / 11,376 turn 的三个 fold（同一份 91,074 事件、单进程、5 次中位）：
  turnOutline 上游 **772.2 ms** → 插件 **26.5 ms**；messageFeedback 上游
  **681.8 ms** → 插件 **11.8 ms**；titleInput 上游 **296.2 ms** → 插件
  **10.0 ms**；输出/状态 JSON 序列化逐字节相等。
- 完整实测（插件默认 vs 无插件，§2.4.10）：240k 冷读 **31.4 → 5.14 s**
  （−83.7%），91k 冷读 **5.48 → 3.33 s**（−39.2%），91k Web 首行
  **8.81 → 3.88 s**（−56.0%），返回字节一致。更早的定向 A/B 见 §2.4.9。
- 5 × 91k passive read 的字节预算复核：无预算 5 条 / **653.6 MiB**；512 MiB
  保留 4 条 / **539.2 MiB**（估算 510.1 MiB，淘汰 1 次）；256 MiB 保留 2 条 /
  **310.3 MiB**（估算 255.1 MiB，淘汰 3 次）。
- 真实 0.3 JSONL materialize（60k 事件）：原生 2 帧 / 69,877 B → 分片 3 帧 /
  71,215 B，逐帧解压字节完全一致。
- `verify_compat` 102 断言；`npm test` 19/19、440 断言；`smoke_fork` 与
  `e2e_real_components` 在 0.3 上跳过（legacy fork / registry 测试）。

### 0.3.0-rc.1 复核

- **源码**：上节列出的 15 个插件作用点包在 rc.1 与 alpha.1 之间 `src` 逐字节
  一致；`lib` 仅 `dsh-api-session-controller/lib/typert.host.js` 删除了
  `rewind/in-flight` 错误项（插件不使用该表）。rc.1 的其余差异是 rewind 残留
  清理、`HoverCard` 重入、CUA `blockAnimations`，以及把 cordis / schemastery
  固定到 4.2.0 / 3.20.0（两者内容与 alpha 版一致）。
- **运行时**：隔离 home 以本地打包件启动，0.3 分支全部命中：
  `fastTurnOutline=active`、`fastMessageFeedback=active`、
  `fastTitleInput=active`、`memoryBudget=active`、
  `chunkedMaterialize=active`、`zeroCopyFork=retired`、`coldWriteBack=off`。
- **客户端**：headless Chrome 加载 rc.1 的 Web app，client bundle 的 `apply`
  执行（`__dshPerfClient=true` / `__dshPerf` 出现）→ `config.get` 返回 →
  containment 样式注入；`renderTiming` 默认关闭时诊断入口按设计拆除，
  containment 保留。全程无页面异常。
- **测试**：`npm test` 19/19、440 断言；`verify_compat` 102 断言；`0.3.0-rc.1` 已登记
  进 `KNOWN_DSH_VERSIONS` 与 `verify_compat`。
- **性能**：完整实测（§2.4.10）组件级 fold 中位 turnOutline 772.2 → 26.5 ms、
  messageFeedback 681.8 → 11.8 ms、titleInput 296.2 → 10.0 ms（输出均逐字节
  相等）；240k 冷读 31.4 → 5.14 s，91k 冷读 5.48 → 3.33 s；5×91k 缓存预算
  最终 Host 堆 653.6 → 539.2 / 310.3 MiB。
- **浏览器**：91k 会话 fresh Chrome 两序各 2 轮：首行 **8.81 → 3.88 s（−56.0%）**，
  打开峰值 Host 堆增量 +181.0 → +156.9 MiB（−13.3%，n=2 波动大），稳态持平；
  批量翻页（同 1,000 行）阻塞 **1 589 → 705 ms（−55.6%）**，最长任务无稳定改善。
  主图见 README 的 [plugin-vs-none.svg](../docs/assets/plugin-vs-none.svg) 与
  MEASUREMENTS §2.4.10。冷读逐包拆解与剩余优化排序见
  [OPTIMIZATION-ANALYSIS.md](OPTIMIZATION-ANALYSIS.md)。

## 0.1.3-alpha.2：persistence 重写

破坏面最大的一次，四个作用点全部需要重新适配：

- `dsh-session-persistence` 变为 contract 层（`SessionPersistence` 基类 + 错误 +
  校验），`PersistenceCoordinator` / `initFor` / `SessionPreparations` 移除；JSONL
  实现移入 `dsh-session-persistence-jsonl`。
- 格式 v0→v1→v2 迁移链；物理 header 移除 `seedLength`，seed cut 改由事件流尾
  `session/end-seed {inherited:true}` marker 表达（`cut == marker.seq`）；文件名变
  `session.vN.jsonl[.zstd]`。
- `encodeMaterialization(meta, events)` → `(meta, inheritedEventCount, events)`。
- 事件词汇收紧：`assistant/message` 需 `data.stream`，消息需 `id/source/role` 校验。

对本插件：`chunkedMaterialize` 换到新签名分支，`zeroCopyFork` 换到 `eventState`
分支。（`preparedCacheTrim` 曾依赖此时消失的 `coordinator`，该能力已于 v1.10.0
移除。）

## 0.2.2-rc.1：五处变更

### 1. append 生命周期（`dsh-session`）

store 拥有的 Session 在 `session/created` 派发完成前**禁止 append**：

```js
// dsh-session 的 publicationEntry()
const entry = attachments.get(this)
if (entry === null) throw new Error(`session "${this.id}" cannot append outside a SessionStore`)
if (entry !== void 0 && entry.announcement !== 'complete')
  throw new Error(`session "${this.id}" cannot append before session/created completes`)
```

`prepare()` / `create()` 会把会话登记为 `null`（只读），`enter()` 后是 `pending`，
`announce()` 成功才转 `complete`；`announce()` 抛错则转 `failed` 且不可重试。

**对本插件：无影响。** 零拷贝 fork 走 `create(childId, {...})`，其内部
`prepare → enter → announce` 在同一次同步调用里完成，`create()` 返回时已是
`complete`。只有「先 prepare、跨 await 再 announce」的写法才会踩到。

### 2. 原生 fork 不再写 `parentSession`

```js
// 0.1.7 – 0.2.1
meta: { cwd, parentSession: liveSource.id, isSeeded: true }
// 0.2.2+
meta: { cwd, isSeeded: true }
```

字段本身在 header 类型里仍存在，只是原生 fork 不再自动设置。

**对本插件：已适配，两处受影响：**

- `lib/patches/zero-copy-fork.js` 原本无条件写 `parentSession`，导致同一版本内
  「走零拷贝」与「回退原生」产出的 header 不同。现按原生源码探测
  `nativeSetsParentSession = String(originalFork).includes('parentSession: liveSource.id')`。
- `lib/warmup.js`（**已于 v1.10.0 删除**）当年用 `header.parentSession !== undefined`
  判断 fork 子会话以触发缓存回填；该判断在 0.2.2 下恒假，回填会静默失效。当时的修法
  是 `parentSession !== undefined || inheritedEventCount > 0`。warmup 整体移除后，
  这条适配只作为历史记录保留。

### 3. 投影注册与读路径（`dsh-session-projection`）

| 变化 | 说明 |
|---|---|
| `register()` 变异步 | 返回 thenable + disposer，内部读 `ctx.fiber.assertActive()` |
| 新增 `refs === 0` 语义 | 最后一个使用者释放后 key 仍留在 `registrations` 里，但**不参与** drive / snapshot / restore / checkpoint |
| `snapshot()` 不再全量物化 | 只 `cellFor()` 被请求的 key，Host-only 单元不再被附带折叠 |
| 新增 `summaryKeys()` / `onEventChanged()` | 摘要 key 集合、事件级变更订阅；`wire.summary !== false` 决定是否进摘要 |
| `cachedSnapshot()` 标记废弃 | 只返回别处已算过的值，不得用于决策 |

**对本插件：无破坏。**

我们不调用 `register()`（只用内部 `registrations` / `cells` / `buildCell`），
异步化不影响。`refs === 0` 的语义变化只有「自己折投影」的实现才需要关心——该实现
（分片预热）已于 v1.10.0 移除，原因见下。

**运行时实测（[MEASUREMENTS.md](MEASUREMENTS.md) 附录 A.1）**：
`dsh-api-session-controller` 在 `session/created` 的同步广播里调
`snapshot(session)`（不带 keys），`cellFor()` 随即对全部 29 个单元执行
`buildCell()` 一次性折完并写入 `registration.cells`。任何注册更晚的
`session/created` 监听器都会发现 cell 已全部存在——这正是分片预热在 0.2.2 上
失效的根因，不能靠调整监听器顺序解决（顺序由 bundle 加载次序决定）。
v1.10.0 因此删除了该能力。

### 4. 平台门禁（`dsh-app-boot`）

新增可选声明 `dsh.bundle.platforms`（Node `process.platform` 名数组）。声明后，
运行平台不在列表内会抛 `UnsupportedBundlePlatformError` 并跳过该 bundle。

**对本插件：不声明。** 本插件是纯 JS、无平台限定，不声明即所有平台均可加载。

### 5. `session/fork` RPC 不再经过 `SessionStore.fork`

`dsh-api-session-controller` 的 `session/fork` 自己构建 seed 后直接调
`agents.create`（`lib/index.js:775-806`）：

```js
const seed = buildForkSeed(source.events, boundary);
await this.ctx.agents.create({
  sessionId: childId,
  seed,
  inheritedEventCount: SessionLogOffset(boundary + 1),
  meta: { ...source.header.cwd === void 0 ? {} : { cwd: source.header.cwd },
          isSeeded: true, ... },
  ...
});
```

全安装包内服务端已无任何 `sessions.fork(` 调用方（只有浏览器端
`dsh-client-ui-chat` / `dsh-client-ui-workspace` 的 client.js 里有同名前端方法）。

**对本插件：零拷贝 fork 补丁在 UI 链路上失效。** 补丁挂在
`SessionStore.prototype.fork` 上，而这条 RPC 不调用它。运行时实测
（[MEASUREMENTS.md](MEASUREMENTS.md) §1.4）：真实 fork 后
`stats.forks = 0`。补丁本身仍可工作（§1.4 用 `debug.fork` 直测：24 万事件 20.1s → 15.8s），但没有真实调用方。

注意：把补丁改挂到 `sessions.prepare({seed})` 覆盖这条路径**是负收益**——实测
会让 fork 从 25.8s 涨到 48.4s（深冻结 24 万事件的开销超过它省下的拷贝）。
因此当前版本选择保持补丁原状并如实标注，而非扩展覆盖。

## 插件清单规范

dsh 从插件 `package.json` 读两类信息，缺一不可：

| 用途 | 字段 | 说明 |
|---|---|---|
| **加载** | `dsh.bundle.patch` | patch 文件路径（或路径数组），profile 加载时按序应用；缺它插件不会被当作 bundle |
| **门禁** | `engines.dsh` | 版本范围。声明后 `peerDependencies` 里的 dsh 项被完全忽略 |
| **展示** | `icon` + `locale/*.json` | 插件管理器与设置页的标题、描述、图标；缺了会退化为裸包名 |

本插件的实际声明以 `package.json` 为准，不要照抄本文——复制会漂移。关键点：

- `exports` 必须显式暴露 `./locale/*.json` 与 `./cordis.patch.yml`。宿主用
  `optionalResourcePath(specifier, parentURL)` 走 Node 解析读取这两类子路径，
  未导出的子路径读不到。
- `icon` 用相对路径（须在包目录内、≤256 KiB、支持 SVG/PNG/JPEG/WebP），也可改用
  `exports` 暴露的 `./icon` 资源。本插件用前者。
- `locale/en.json` 与 `locale/zh.json` 的结构与官方 bundle 一致：
  `{ "meta": { "title": "…", "description": "…" } }`。
- `files` 白名单必须包含 `docs`（README 里链到它）、`locale/*.json`、`icon.svg`、
  `cordis.patch.yml`。`tests/` 与 `tools/` 不在白名单内，因此不随包发布。

`engines.dsh` 若声明为非字符串，宿主会**抛错**而不是跳过——这与「范围不满足被跳过」
是两种不同失败模式，改这一项时注意类型。

## 升级 dsh 后的检查清单

1. 启动日志确认 `dsh version: x.y.z (verified)`，且没有 `signature mismatch` 与
   `skipping profile bundle`。
2. `node tests/verify_compat.mjs` 全通过（依赖 `scripts/link-deps.ps1` 先建好 junction）。
3. `npm test` 全通过（含真实组件 e2e），记下运行器打印的断言总数。
4. 若新版本不在 `KNOWN_DSH_VERSIONS`，在 `lib/runtime.js` 与
   `tests/verify_compat.mjs` 两处登记（两处必须保持一致）。
5. 实机启动 web profile，用 `stats.get` 确认各点位状态符合预期。常开补丁是
   `chunkedMaterialize`、`fastTurnOutline`、`memoryBudget`；`zeroCopyFork` 在
   0.2.x 为 `active`、0.3.x 为 `retired`。外加默认关的能力：`coldWriteBack`
   （0.3.x 启用时 `retired`）、`renderTiming`、`historyBudget`（关闭时值为 `off`）。
   heap 检查不在其中。（`warmup` / `fastInitFor` / `preparedCacheTrim` 已于
   v1.10.0 移除。）
6. v1.12 起插件带浏览器端 bundle。升级后除了服务端日志，还要确认浏览器控制台没有
   `client-modules` 装载错误——清单声明与文件不一致会让整个 `clientModules`
   服务启动失败（`tests/verify_compat.mjs` 有断言，但实机验证仍需做一次）。
7. 如果这次升级需要更新 `engines.dsh`（例如跨到 0.4.x），同步更新 README 的支持
   版本一行与 `docs/ARCHITECTURE.md` 顶部的验证边界。
8. 如果适配目标是 dsh 的测试版（alpha / beta / rc / dev），插件必须发预发布
   （`X.Y.Z-dev.N` / `-rc.N`）并挂 `next`，`latest` 保持在最后一个稳定版 dsh
   兼容版本；上游稳定且完整链路复核后再转稳定版。规则见
   [VERSIONING.md](VERSIONING.md) §4.1。
