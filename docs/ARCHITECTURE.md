# 架构与实现

> **验证边界**：本文对 dsh 内部实现的描述以 **dsh 0.4.0-rc.1** 为准（其插件作用点
> 与 0.3.0-alpha.1 / rc.1 / rc.2 / rc.3 / rc.5 及 0.4.0-alpha.1 一致）。dsh 每升一个版本，方法名与结构都可能变化——升级后请以
> `tests/verify_compat.mjs` 的断言结果和实际 `stats.get` 为准，不要默认本文仍然
> 成立。2.0 起支持 dsh 0.3 与 0.4；0.2.2 的历史适配记录见 CHANGELOG 与 COMPATIBILITY。

本文面向维护者：说明每个能力针对的具体阻塞点、如何探测宿主结构、装上之后改变了
什么、探测失败时会发生什么，以及如何新增一个能力。

性能数字见 [MEASUREMENTS.md](MEASUREMENTS.md)；版本矩阵见
[COMPATIBILITY.md](COMPATIBILITY.md)。

## 1. 问题分类

大会话的代价可以分成四侧：

| 侧 | 环节 | 症状 |
|---|---|---|
| **写入** | `encodeMaterialization` 把整个 seed 拼成一个字符串 | 超大会话单串触及 V8 上限（`RangeError`） |
| **读取** | 打开时整份 zstd 日志解码为事件数组，再对投影单元逐个 `def.apply` 折叠 | 首次打开慢，投影 fold 中存在 O(n²) 单元 |
| **驻留** | 事件缓存（observation cache / `coldLogMemo`）按「会话条数」限容，不按字节 | 稳态堆内存随会话数线性增长 |
| **渲染** | 浏览器全量挂载窗口（上游没有虚拟滚动） | 批量翻页/跳转阻塞主线程 |

对应能力（数字由 MEASUREMENTS / RENDER-ANALYSIS 持有，本文不重复）：

| 侧 | 能力 | 效果 |
|---|---|---|
| 读取 | `fastTurnOutline` / `fastMessageFeedback` / `fastTitleInput` | 统一冷读 `buildCell` 分发器；三个 fold 组件 772→27 / 682→12 / 296→10 ms（MEASUREMENTS §2.4.10） |
| 驻留 | `memoryBudget` | 观测缓存与 `coldLogMemo` 按字节限容；live Agent 不在预算内 |
| 写入 | `chunkedMaterialize` | 分片 zstd 帧，消除单巨字符串 / `RangeError` |
| 渲染 | `clientContainment` | 离屏行 `content-visibility`；批量翻页阻塞约 −56%（RENDER-ANALYSIS §7） |
| 渲染 | `renderTiming`（诊断） | 首行/稳定/长任务 + 服务端分页耗时与字节 |
| 渲染 | `historyBudget`（默认关） | 首屏条数 / 单页字节上限 |
| 读取 | `backfillOnBoot`（默认关） | 磁盘冷会话补写投影缓存行（0.3/0.4 `sessionData.states.entries`） |

## 2. 装配契约：`deps` 与 `runtime`

所有模块入口是 `install(deps)` 或 `createXxx(deps)`。`deps` 由 `lib/context.js` 的
`createDeps()` 构造，**构造时全部就绪且 `Object.freeze`**：

```js
createDeps({ ctx, config, stats, log, logErr, disposers,
             safeGet, sessionLogOffset, cacheIdentityOf, yieldLoop,
             setConfigValue, setPatchStatus, isDisposed, settingsBridge })
```

约定：

- **`disposers`**：模块把还原动作 push 进来，`apply` 返回的函数按**逆序**执行并逐个
  try-catch。`isDisposed()` 供异步安装路径在 await 后检查插件是否已卸载。
- **`setPatchStatus(key, status)`**：写入 `stats.patches[key]`，是 `stats.get` 里
  `patches` 的唯一来源；当前状态为 `active` / `inactive` / `off`。
- **`safeGet(ctx, name)`**：包一层 try。cordis 下取不存在的服务可能抛错。
- **`settingsBridge`**：见 §2.2。
- **懒装配**：`sessionPersistence` / `webServer` / `sessionData` /
  `sessionQuery` / `sessionController` 都不是启动即就绪的。`apply` 用
  `ctx.inject([...], cb)` 等它们出现；回调里把 `deps.ctx` 换成子上下文
  （`withCtx(deps, sub)`），其余字段原样复用。已 dispose 的回调会被 `guard` 忽略。

### 2.1 `runtime`：晚绑定槽

`deps` 是只读的，但 `backfill` 句柄在 `index.js` 调度后才存在，而 `api.js` 的
`config.set` 要判断「启动定时器是否已触发」。因此：

| 对象 | 何时就绪 | 谁能用 | 用法 |
|---|---|---|---|
| `deps` | 构造时 | 所有模块 | 直接解构 |
| `runtime` | 运行期逐步登记 | **只有 `api.js`** | **每次用时** `runtime.backfill.get()` |

新增模块只拿 `deps`；确实需要晚绑定状态时登记进 `runtime`，使用时取值。

### 2.2 配置与 dsh 0.3/0.4 SettingsForms

- `lib/config.js` 的 `DEFAULT_CONFIG` / `CONFIG_MIN` / `DSH_PERF_*` 环境变量覆盖是
  配置源；`INSTALL_TIME_KEYS` 与 `CLIENT_RELOAD_KEYS` 标出不能热改的键。
- 插件导出静态 schemastery `Config`（每个字段 `.volatile()`），由 `lib/index.js`
  再导出。Cordis 解析后作为 `apply(ctx, pluginConfig)` 的第二个参数传入，字段是
  带 `.get()` 的 volatile 引用；`createConfig` 负责解包并做类型/下限校验。
- `installSettingsBridge` 监听 `loader/volatile-update`，把 Settings 卡片改动同步
  进本地 `config`（安装期键额外日志提示需要重启）。
- `config.set` 持久化时通过 `settings.describe()` 找到本插件 profile entry 的 `ns`
  （`ctx.fiber.entry.options.id`，通常来自 `cordis.patch.yml` 的 `id`），调用
  `settings.update(ns, patch)`；失败返回 `settingsPersistence: { persisted: false,
  reason }`，不静默吞错。

## 3. 实现要点

### 3.1 投影 fast fold 统一分发器（`lib/fast-folds.js`）

- 只包装一次 `sessionData.states.buildCell`，按 `cellDef.key` 分发到
  `turnOutline` / `messageFeedback` / `titleInput`。
- **只改冷读 buildCell，live `def.apply` 保持上游**：0.3/0.4 的 projection change feed
  用 `wire.view(state)` 的 `Object.is` 门控；若 live apply 原地修改 `turns` 数组，
  视图引用不变，新 turn 不会推送。
- 每个 fold 独立运行时等价探针（安装时已存在的 def 立即跑，晚注册的 `titleInput`
  在首次 build 跑），探针按 `WeakMap<def, state>` 缓存；失败只禁用对应 key 并标
  `inactive`，其余 key 继续。
- 返回 `{ state, observedSeq: events.length === 0 ? -1 : events.at(-1).seq }`；
  fold 抛错时回退上一个 `buildCell`（通常是上游，保留 failure cell 语义）。
- 纯 fold 与探针分别在 `lib/fast-turn-outline.js`、`lib/fast-message-feedback.js`、
  `lib/fast-title-input.js`；三个模块都只导出纯函数/探针，不再各自安装包装。

### 3.2 事件缓存字节预算（`lib/memory-budget.js` + `lib/event-bytes.js`）

两个目标独立探测/安装：

| 目标 | 手法 |
|---|---|
| `sessionQuery._observations.store` | `wrapMethod` 包装实例方法，插入后按估算字节总量淘汰；`keepId` 保护刚插入条目 |
| `_observations.evictPastCapacity` | `wrapMethod` 包装实例方法；上游在 store 与 lease 释放两处调用它，释放后立即复查 |
| `persistence` 原型的 `decodeStoredLog` | `wrapMethod` 包装原型方法，解码后裁剪 `coldLogMemo`（至少保留最新一条） |

- 只删 `refs === 0`（未 pin）的条目；单条超预算时保留并计 `overBudget`；全部被 pin
  时允许暂时超预算，lease 释放后复查。
- 方法替换统一走 `lib/patch-target.js` 的 `wrapMethod`：原始来自原型时 dispose
  `delete` 自有属性，原始自有属性时写回，避免遮蔽原型。
- `lib/event-bytes.js` 按事件类型分层：类型内 ≤1024 个全量 stringify，大类型每种
  采样 128 个；估算 `JSON 字节 × 1.15 + 字符串值个数 × 40`，下限 400 B/事件。
- 观测：`stats.memoryBudget = { budgetBytes, cachedEntries, cachedEvents,
  estimatedBytes, memoEntries, memoBytes }`。
- 边界：live Agent 的事件树不在这两处缓存内；Web 打开会话会 promote 成 live
  Agent，缓存淘汰不释放 live 树（见 LIVE-SESSION-ANALYSIS）。

### 3.3 分片 materialize（`lib/patches/chunked-materialize.js`）

- 只支持 0.3/0.4 形态（两版一致）：`encodeMaterialization(meta, inheritedEventCount, events)`，
  签名标记校验 `const body = eventLines(events)`。
- 头帧直接复用原方法 `original(meta, inheritedEventCount, [])`；body 每
  `materializeChunkEvents` 个事件一个 zstd frame，帧间 `yieldLoop()`。
- 低于阈值或 `compression === 'none'` 时走原方法；插件已 dispose 时回退原方法。
- 探测失败：方法不存在/签名不匹配 → `inactive` 并打日志。

### 3.4 冷会话补行（`lib/backfill.js`，默认关）

- 读取 `sessionData.states.entries`：活跃（`refs !== 0`）且有持久化形式
  （`stateVersion`、`stateSchema`）的单元参与折叠。
- 直读磁盘 JSONL（普通或 `.zstd` 多帧，逐帧异步解压、按 `chunkSize` 让出），
  先扫描 inherited end-seed marker 求 cut，再流式 `def.init/apply`，最后用
  `sessionProjectionCache.put(id, identity, rows)` 写缓存行。
- `cacheIdentityOf` 与 0.3/0.4 `identityOf` 字段一致（formatVersion/createdAt/cwd/
  isSeeded/inheritedEventCount）；已有行水位 ≥ 日志末 seq 时跳过。
- 启动延迟通过 `schedule(delayMs)` 调度，默认 `BACKFILL_DELAY_MS`（15 s），测试可
  直接调用 `backfillColdSessions()` 或传短延迟。
- sessions 根解析：优先调用 app-boot 在根上下文提供的 `dshHomePath('sessions')`
  （与 `session-persistence-jsonl` 的 `root` 同源），其次兼容 `dshHomePaths`
  服务替身，最后回退 `$DSH_HOME/sessions` / `~/.dsh/sessions`。

### 3.5 渲染链路：诊断、窗口预算、客户端 containment

**`lib/render-timing.js`（默认关）** 包装 `sessionProjections.getProjections`（0.3/0.4
的主入口；0.4 起 `snapshot` / `snapshotData` 标为 deprecated 并委托给它，因此
直接包装 getProjections 同时覆盖两条入口且只计一次；缺少 getProjections 的旧实现
才回退包装 `snapshot`）与 `sessionController` 的
`webController.follow` / `historyController.events`，记录首帧耗时、事件数、
序列化字节估计与 jump burst 聚合；`lib/ws-timing.js` 包装 `ws` 的
`WebSocket.prototype.send` 记录 ≥64 KiB 帧的写队列/deflate 耗时。

**`lib/history-budget.js`（默认关）** 收紧 `maxInitialMessages`（同时压
`turnWindow.minMessages`）与 `maxPageBytes`（按 JSON 长度估算，最多重试 3 次）。

**`lib/client.js`** 由 dsh 客户端模块表按经典脚本加载（`__ModuleLoader__.load`），
`inject: ['remote']`：

- 配置确认前不创建任何诊断设施：带超时 `config.get` 返回后，仅
  `clientContainment===true` 装 CSS/observer，仅 `renderTiming===true` 创建
  collector/windows/`$stream` socket 钩子/highlighter 并暴露 `window.__dshPerf`。
- `streams.current` 形状始终完整（`frames: null | []`），`closeOpen` 用
  `Array.isArray` 守卫；`config.get` 失败/超时后延迟 300 ms 重试 1 次，仍失败或
  `pagehide` 时清理并复位幂等标志，迟到的配置响应不得再安装。
- containment：行数 >80 时给 flow 打 `data-dsh-perf-dense`（`MutationObserver`
  回调微任务内同步判断，属性状态不变时不重写，避免首屏二次重排/重绘），第 30 行
  之后 `content-visibility:auto; contain-intrinsic-size:auto var(--dsh-perf-row-estimate, <n>px)`，
  `<n>` 来自 `clientIntrinsicHeightPx`（默认 120，范围下限 16）。`clientAutoIntrinsicHeight`
  默认开启：首次变为 dense 后的两次 `requestAnimationFrame` 采样前 30 个未跳过行的
  平均实际高度，写入 flow 的 `--dsh-perf-row-estimate`；样本不足或越界时保留回退值，
  dense 取消/卸载时清除变量。
- 诊断采集：LoAF（`blockingDuration`）→ 退回 `longtask`；100 ms 心跳；
  `$stream` 名称追踪；`remote.streams.socket` 的 `event.timeStamp` 帧到达；
  首屏/跳转/滚动窗口；`perf.report` 独立 64 KiB body 上限。

### 3.6 heap 上限告警

`lib/index.js` 在 `apply` 时读一次 `getHeapStatistics().heap_size_limit`，低于
`heapWarnBytes`（默认 6 GiB）打告警；不属于补丁，无 install/dispose 状态。

## 4. 补丁基础设施

`lib/patch-target.js` 提供：

| 原语 | 作用 |
|---|---|
| `resolveMethod(target, name)` | 取原始方法并判断它是原型还是自有属性 |
| `wrapMethod(target, name, factory, disposers)` | 替换 + 登记还原（原型方法还原时 `delete` 自有属性） |
| `sourceOf(target, name)` | 取沿原型链的未 bind 源码，用于特征校验 |

三层回退：能力探测 → 源码特征校验或运行时等价探针 → 运行时 try-catch 回退。
每个跳过分支都要 `setPatchStatus(key, 'inactive')` 并打日志，避免静默失效。

## 5. 如何新增一个能力

1. 在 `lib/` 建模块，导出 `install(deps)` 或 `createXxx(deps)`。
2. 开头读 `deps.config.<开关>`；关闭时 `setPatchStatus(key, 'off')` 后 return。
3. 取服务用 `deps.safeGet(deps.ctx, name)`。
4. 替换方法用 `wrapMethod`，不要手写 `hasOwnProperty + 替换 + delete`。
5. 特征校验用 `sourceOf`；拿不到源码时用运行时等价探针（参考 `fast-folds.js`）。
6. 每一条跳过分支都要 `setPatchStatus(key, 'inactive')` 并打日志。
7. 新配置键进 `lib/config.js` 的 `DEFAULT_CONFIG`；数值项进 `CONFIG_MIN`；若安装期
   只读，加入 `INSTALL_TIME_KEYS` 并同步 README。
8. 测试：`tests/verify_compat.mjs` 加上游契约断言，`tests/e2e_dsh030.mjs` 加真实
   0.3/0.4 组件行为断言，必要时新增独立套件；跑 `npm test`。
9. 能测真实进程时把数字写进 [MEASUREMENTS.md](MEASUREMENTS.md) 并标明条件与边界。

## 6. 代码结构

```
lib/index.js              编排层：版本探针/补丁装配/定时器/生命周期/导出 Config
lib/context.js            装配契约：deps（冻结、只读）与 runtime（晚绑定槽）
lib/runtime.js            dsh 兼容垫片：日志、safeGet、版本探针、SessionLogOffset
lib/yield.js              分片遍历之间的让出原语
lib/constants.js          跨模块共享的具名常量
lib/config.js             默认值、下限钳制、Config schema、SettingsForms 桥接
lib/stats.js              统计与补丁生命周期状态
lib/api.js                HTTP 端点（回环 + 同源校验）
lib/cache-identity.js     投影缓存行 identity 的唯一构造器
lib/patch-target.js       方法替换样板：resolveMethod / wrapMethod / sourceOf
lib/dsh-root.js           dsh 安装根解析（版本探针 + ws 解析共用）
lib/event-bytes.js        内容感知事件字节估算
lib/fast-folds.js         三个投影 fast fold 的统一 buildCell 分发器
lib/fast-turn-outline.js  turnOutline 线性 fold + 等价探针
lib/fast-message-feedback.js messageFeedback 线性 fold + 等价探针
lib/fast-title-input.js   titleInput 清洗 fast path + 等价探针
lib/memory-budget.js      事件缓存字节预算（observation cache + coldLogMemo）
lib/render-timing.js      渲染链路计时（服务端分页/投影 + 浏览器样本）
lib/ws-timing.js          ws.send 写队列/deflate 计时
lib/history-budget.js     首屏消息上限与单页字节上限（默认关）
lib/backfill.js           冷会话补行（默认关，0.3/0.4 sessionData.states）
lib/client.js             浏览器端：离屏行 containment + 渲染计时采集
lib/patches/chunked-materialize.js 分片 materialize（0.3/0.4）
tests/                    不随 npm 包发布
tools/                    开发者脚本，不随包发布
```

## 7. 依赖声明

| 包 | 声明位置 | 理由 |
|---|---|---|
| `@deepseek-ai/cordis` | `peerDependencies`（`^4.1.0 || ^4.2.2-alpha.3`） | 宿主提供的单例运行时（0.3 的 4.2.x 稳定版与 0.4 的 4.2.2-alpha.3 / 4.3.0，后者由 caret 范围覆盖） |
| `@deepseek-ai/schemastery` | `peerDependencies`（`^3.20.0-alpha.4 || ^3.20.2-alpha.3`，optional）+ `devDependencies` | 宿主运行期提供的共享包（覆盖 0.3 的 3.20.x 与 0.4 的 3.20.2-alpha.3 / 3.21.0，后者由 caret 范围覆盖）；`lib/config.js` 顶层 `await import()` 用于 `Config` schema。**不能写进 `dependencies`**：profile 的 pnpm hoisted 安装会生成副本（含 `cosmokit`）遮蔽宿主（shadow） |
| `@deepseek-ai/dsh` / `@deepseek-ai/dsh-session` | `peerDependencies`（`>=0.3.0-alpha.1 <0.5.0-0`，可选） | 宿主门禁读 `engines.dsh`，peer 范围保持一致 |
