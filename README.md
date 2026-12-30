# DSH Large Project Performance

[![npm version](https://img.shields.io/npm/v/dsh-large-proj-perf.svg)](https://www.npmjs.com/package/dsh-large-proj-perf)
[![npm downloads](https://img.shields.io/npm/dm/dsh-large-proj-perf.svg?label=npm%20monthly)](https://www.npmjs.com/package/dsh-large-proj-perf)
[![npm total downloads](https://img.shields.io/npm/d18m/dsh-large-proj-perf.svg?label=npm%20total)](https://www.npmjs.com/package/dsh-large-proj-perf)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--alpha.1-green)]()
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **⚠️ 2.0 破坏性变更**
>
> - 支持 **dsh 0.3 与 0.4**（`engines.dsh: >=0.3.0-alpha.1 <0.5.0-0`）；移除 0.2 专属
>   能力与配置：零拷贝 fork、冷读回写、0.2 legacy 协议分支，以及分析用探针
>   `debugAgentHandles`。配置键从 24 个减到 19 个。
> - 三个投影 fast fold（`turnOutline` / `messageFeedback` / `titleInput`）合并为
>   单个 `buildCell` 分发器；`backfillOnBoot` 迁移到 0.3 的
>   `sessionData.states.entries`；配置接入 0.3/0.4 `SettingsForms`（导出 `Config`
>   schema + volatile 字段）。
> - 修复客户端在 `config.get` 慢/失败或 streams 不可用时的崩溃；修复
>   `memory-budget` dispose 后遗留自有属性遮蔽原型的问题。
> - dsh 0.3.0-rc.1 完整实测：240k 冷读 **31.4 → 5.14 s**、91k Web 首行
>   **8.81 → 3.88 s**、批量翻页阻塞 **1,589 → 705 ms**。
> - 历史 1.x 版本与 dsh 0.2.2 记录见
>   [CHANGELOG 的重要版本速览](CHANGELOG.md#重要版本速览)。当前稳定版包含全部
>   2.0 变更；上游 dsh 0.3.0-rc.5、0.4.0-alpha.1 与 0.4.0-rc.1 兼容性复核通过，性能数字沿用
>   0.3.0-rc.1 完整实测（0.3.0-rc.2 起至 0.4.0-rc.1 热路径上游包未变）。

DeepSeek Harness（dsh）**大会话**性能插件。针对数十万事件的长会话，降低打开时的
延迟与内存占用。

> 包名里的 "large-proj" 是历史遗留；它优化的对象是**会话规模**，与项目大小无关。

每项能力都带**源码特征校验 + 协议探测 + 三层回退**（能力探测 / try-catch / 配置
开关）。dsh 内部结构变化时对应补丁会自动跳过并告警，功能回退到官方实现，不会出错。

## 能力与效果

![有插件 vs 无插件：dsh 0.3.0-rc.1 实测 · 冷读 240k 31.4→5.14 秒（−84%），91k 冷读 5.48→3.33 秒，Web 首行 8.81→3.88 秒（−56%），批量翻页阻塞 1 589→705 毫秒（−56%）；投影 fold 772→27 / 682→12 / 296→10 毫秒；打开峰值 Host 堆增量 +181→+156.9 MiB，稳态持平；缓存预算无预算 653.6 MiB → 512 MiB 4 条 539.2 MiB / 256 MiB 2 条 310.3 MiB](docs/assets/plugin-vs-none.svg)

*图为 dsh 0.3.0-rc.1 完整实测（2026-12-14，[MEASUREMENTS §2.4.10](docs/MEASUREMENTS.md#2410-dsh-030-rc1-完整实测)）：240k 冷读 31.4 → 5.14 s、91k 冷读 5.48 → 3.33 s、Web 首行 8.81 → 3.88 s、三个 fold 772 → 27 / 682 → 12 / 296 → 10 ms、批量翻页阻塞 1 589 → 705 ms、缓存预算 653.6 → 539.2 / 310.3 MiB。0.2.2-rc.5 的旧基线（冷读 21.2 → 3.0 s、首行 5.03 → 3.63 s）保留在 MEASUREMENTS §1–§2.4.7。*

- **turnOutline 折叠加速**（默认开）：0.3.0-rc.1 完整复测 240k 冷读 **31.4 → 5.14 s（−84%）**，91k / 11,376 turn 的 fold 组件 **772 → 27 ms（−97%，输出逐字节相等）**。
- **messageFeedback 折叠加速**（默认开）：把 `targets.includes()` + 每事件数组复制换成 Set + 一次 push；组件级 fold **682 → 12 ms（−98%）**。与 turnOutline / titleInput 一起把 91k 冷读 **5.48 → 3.33 s**、Web 首行 **8.81 → 3.88 s（−56%）**。
- **titleInput 清洗加速**（默认开）：第一条 eligible 消息之后不再拼接全文、不再跑 5 组正则，逐 block 找第一个非空白字符；组件级 **296 → 10 ms（−97%，状态逐字节相等）**。
- **事件缓存字节预算**（默认开，512 MiB）：5 个 91k 会话 passive read，无预算 5 条 653.6 MiB → 512 MiB 4 条 539.2 MiB（−17.5%）/ 256 MiB 2 条 310.3 MiB（−52.5%，GC 后 Host 堆）；按内容估算，真实会话的条目数随消息分布变化。
- **离屏行 containment**（默认开）：批量翻页阻塞（同 1,000 行）**1,589 → 705 ms（−56%，0.3.0-rc.1 复测）**；最长任务无稳定改善。
- **分片 materialize**（默认开）：落盘多帧，消除超大会话的 `RangeError`。
- **渲染耗时诊断**（默认关）：五段归因、`ws.send` 拆写队列与 deflate、LoAF 脚本归属；只采集，不改变渲染行为。
- **历史窗口预算 / 冷会话补行**（默认关）：按需收紧页字节；补行通过 0.3/0.4 `sessionData.states.entries` 折叠磁盘冷日志并写缓存行，启动 15 s 后批量执行。
- **V8 heap 上限告警**：启动时检查，过低时提示 `--max-old-space-size`。

数字来源与测量边界见 [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md)（时间/空间）与
[docs/RENDER-ANALYSIS.md](docs/RENDER-ANALYSIS.md)（浏览器渲染）。

> 浏览器侧唯一有实测收益的**优化**是 `clientContainment`；`renderTiming` 只采集
> 数据，不改变渲染行为。两者的测量条件与边界见
> [docs/RENDER-ANALYSIS.md](docs/RENDER-ANALYSIS.md) §7/§9。
>
> 上面 91k 的数字来自均匀 4 KB 消息 fixture，**不能直接外推到真实对话**。用 6 个
> 真实会话只读复制 + 等长伪文本同结构合成复核：512 MiB 保留 5 份、665.8 MiB；
> 256 MiB 保留 3 份、352.1 MiB（−47%）。另按 16 个真实会话的中值生成 230 turn
> 类真会话：512 MiB 保留 3 份、256 MiB 保留 2 份，估算误差 −4.6%~+2.3%。结构
> 统计与估算误差见 [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md) §2.4.1/§2.4.6/§2.4.7。

### 三条必须知道的限制

**① `stats.patches` 显示 `active` 不等于本轮被调用。**

`active` 只表示补丁已安装并通过了特征校验/等价探针，不代表一定命中；晚注册的
`titleInput` 在首次冷读 `buildCell` 前会保持 `inactive`，首次探针通过后转
`active`。判断某能力是否真的在起作用请看 `stats` 里的命中计数（如
`memoryBudgetTrimmed`、`backfilled`、`render.pages`）；`debugApi` 端点默认关闭，
需要时再开。

**② 插件日志在默认配置下不可见。**

正常日志走 `ctx.logger.info`，dsh 默认日志级别会过滤掉它——隔离实例里
`[dsh-perf]` 行数为 0，尽管插件已正常装载。排错请用 `stats.get`，不要靠 grep 日志。

**③ 事件缓存预算不覆盖 live Agent。**

Web 打开会话会把它 promote 成 live Agent。实测关闭标签页后强制 GC 只释放
0.6–3.2 MiB，4 个 91k 会话的 Host 堆仍有 689 MiB——缓存条目被淘汰了，但 live
Session 自己仍持有事件树。缓存预算只对 passive read（会话列表/预览/RPC 读）的
缓存条目生效；live Session 的驱逐需要上游接口，插件不能安全介入。完整的
所有权/不变量分析见 [docs/LIVE-SESSION-ANALYSIS.md](docs/LIVE-SESSION-ANALYSIS.md)。

## 安装

要求 Node **≥ 22.15.0**（需要 `node:zlib` 的 zstd 接口）与 **dsh ≥ 0.3.0-alpha.1（< 0.5.0；支持 0.3.x 与 0.4.x）**。

```sh
# 从 npm 安装（推荐）
dsh plugin --profile web add dsh-large-proj-perf

# 从 GitHub 安装
dsh plugin --profile web add github:orangeofcarl0-sys/dsh-large-proj-perf

# 本地开发（指向工作副本）
dsh plugin --profile web add file:<本仓库路径>

# 卸载
dsh plugin --profile web remove dsh-large-proj-perf
```

重启 `dsh web` 后，用 `stats.get` 确认装载成功（日志默认不可见，见上）：

```sh
curl -X POST http://127.0.0.1:3080/dsh-large-proj-perf/api/stats.get
```

`file:` 安装是拷贝而非链接，不跟随源码改动。改完代码需要重新
`dsh plugin --profile web add file:<路径>`，或手动同步 `lib/`、`cordis.patch.yml`、
`package.json`、`icon.svg`、`locale/` 到
`<dsh home>/profiles/web/node_modules/dsh-large-proj-perf/`（dsh home 默认 `~/.dsh`）。

### 建议同时调高 V8 heap 上限

多个大会话并存时，每个 live 事件树可达数百 MB（实测 24 万事件 = 87.7 MB 堆对象，
首次读的 RSS 增量可达 242 MB）。heap 上限是**启动期参数**，进程内改不了：

```powershell
# 仓库自带脚本，内置 --max-old-space-size=8192
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-dsh.ps1

# 或自己加参数
node --max-old-space-size=8192 <dsh 入口> web
```

插件会在上限低于 6 GiB 时打告警，但不会代为修改。

## 配置

可经 dsh 0.3/0.4 的 Settings 卡片（插件导出 `Config` schema，全部字段 volatile）、
`config.set` API 或 profile 持久化修改。数值项带下限钳制（非法值被收敛到下限），
NaN / Infinity 直接拒绝。

| 键 | 默认 | 单位 | 说明 |
|---|---|---|---|
| `fastTurnOutline` | `true` | — | `turnOutline` 的 O(n²) → O(n) |
| `fastMessageFeedback` | `true` | — | `messageFeedback` 的 O(n²) → O(n) |
| `fastTitleInput` | `true` | — | `titleInput` 全文清洗的 fast path |
| `memoryBudgetBytes` | `536870912` | 字节 | 事件缓存总预算（512 MiB，按内容估算）；`0` 关闭 |
| `clientContainment` | `true` | — | 长转录离屏行 `content-visibility`（批量翻页阻塞 1,589 → 705 ms） |
| `clientIntrinsicHeightPx` | `120` | px | `content-visibility` 离屏行的初始/回退估算行高（`contain-intrinsic-size: auto var(--dsh-perf-row-estimate, <n>px)`，下限 16）；改完刷新页面 |
| `clientAutoIntrinsicHeight` | `true` | — | 首屏绘制后采样前 30 个未跳过行的平均高度写入 `--dsh-perf-row-estimate`；`false` 时固定使用 `clientIntrinsicHeightPx`。改完刷新页面 |
| `heapWarnBytes` | `6442450944` | 字节 | heap 上限告警阈值（6 GiB） |
| `chunkedMaterialize` | `true` | — | 分片落盘（dsh 0.3/0.4 协议） |
| `materializeChunkEvents` | `50000` | 事件 | 每帧事件数（下限 1000） |
| `chunkSize` | `5000` | 事件 | 补行折叠每片的事件数（下限 1） |
| `chunkYieldMs` | `0` | ms | 让出方式：0 = `setImmediate`，>0 = `setTimeout` |
| `keepRecent` | `50` | 条 | 内存保留的最近统计记录数 |
| `renderTiming` | `false` | — | 渲染诊断：服务端分页/投影计时 + 浏览器首行/长任务 |
| `maxInitialMessages` | `0` | 条 | 首屏消息上限（同时压 `turnWindow.minMessages`）；`0` 不限制 |
| `maxPageBytes` | `0` | 字节 | 单页估算字节上限；`0` 不限制 |
| `backfillOnBoot` | `false` | — | 启动后补写磁盘冷会话的投影缓存行（0.3/0.4 sessionData.states） |
| `backfillMaxSessions` | `8` | 个 | 补行扫描会话数上限 |
| `backfillMinBytes` | `1048576` | 字节 | 补行的最小文件大小（1 MiB） |
| `backfillMaxBytes` | `33554432` | 字节 | 补行的最大文件大小（32 MiB） |
| `debugApi` | `false` | — | 暴露 `debug.sessions` / `debug.heap` / `debug.projectionCache`（仅用于测量） |

**哪些键运行期改得动**：以下键只在**安装时**读一次，改了要重启（或用启动期环境
变量，见下）：`fastTurnOutline` / `fastMessageFeedback` / `fastTitleInput` /
`chunkedMaterialize` / `memoryBudgetBytes` / `renderTiming` /
`maxInitialMessages` / `maxPageBytes` / `heapWarnBytes`；
`clientContainment`、`clientIntrinsicHeightPx` 与 `clientAutoIntrinsicHeight` 由浏览器在页面启动时取一次，改完刷新页面。其余键在下次使用时重读。
`config.set` 会为这些键返回 `restartRequired` / `reloadRequired`，并在
`settingsPersistence` 中报告 profile 持久化是否成功（失败时带 `reason`，不再静默）。

启动期还可用环境变量覆盖任意配置键（仅用于离线测量）：键名是大写蛇形加
`DSH_PERF_` 前缀，例如 `DSH_PERF_CHUNKED_MATERIALIZE=false`。

## 验证与排错

### HTTP API

`POST http://127.0.0.1:<dsh 端口>/dsh-large-proj-perf/api/<method>`，仅接受回环地址
且校验同源。端口由 dsh 的 web app 决定（默认 3080）：

| 端点 | 说明 |
|---|---|
| `stats.get` | 版本探针、各补丁状态与命中计数 |
| `stats.reset` | 清零计数（保留 `patches` 与 `dshVersion`） |
| `config.get` / `config.set` | 读取/修改运行时开关；`set` 返回 `restartRequired` / `reloadRequired` / `settingsPersistence`，并尝试通过 dsh 0.3/0.4 `settings.update(entryId, patch)` 持久化 |
| `debug.sessions` | 仅当 `debugApi=true` 时存在：只读列出 live agents/sessions、observation cache、coldLogMemo |
| `debug.heap` | 仅当 `debugApi=true` 时存在：只读返回 `process.memoryUsage()` 与 v8 heap 统计 |
| `debug.projectionCache` | 仅当 `debugApi=true` 时存在：只读汇总投影缓存行的 rows/bytes（测量用） |
| `perf.report` | 仅当计时点已安装时存在：浏览器回传首行/稳定/长任务样本 |

```sh
curl -X POST http://127.0.0.1:3080/dsh-large-proj-perf/api/stats.get

# config.set 提交「键 → 值」扁平对象，可一次改多个键
curl -X POST http://127.0.0.1:3080/dsh-large-proj-perf/api/config.set \
  -H 'Content-Type: application/json' -d '{"backfillOnBoot":true}'
```

请求体是扁平对象（如 `{"chunkSize":5000,"backfillOnBoot":true}`），**不是**
`{"key":...,"value":...}`——后者会被静默忽略：接口仍返回 200 和当前配置，
但一个键都没改。

### `stats.get` 怎么读

```jsonc
{
  "dshVersion": "0.4.0-rc.1",
  "patches": { "fastTurnOutline": "active", "fastMessageFeedback": "active", "fastTitleInput": "active", ... },
  "memoryBudget": { "budgetBytes": 536870912, "cachedEntries": 0, "cachedEvents": 0, "estimatedBytes": 0, "memoEntries": 0, "memoBytes": 0 }, // 关闭时恒为 null
  "memoryBudgetTrimmed": 0, "memoryBudgetFreedBytes": 0, "memoryBudgetOverBudget": 0,
  "backfilled": 0, "backfillSkipped": 0,
  "render": {
    "snapshotCount": 0, "snapshotMs": 0, "snapshotMaxMs": 0, "lastUnits": 0,
    "pages": [], "sends": [], "jumps": 0,
    "clients": [], "reports": 0, "dropped": 0
  }
}
```

`memoryBudget` 在预算关闭/不适用时恒为 `null`——字段始终存在，消费端不必判断键是否
存在。`cachedEvents` 是缓存条目里的事件总数（用于对照实际 bytes/event），
`memoEntries` / `memoBytes` 是 `coldLogMemo` 的条目与估算字节（原先不可见）。
`render` 只在 `renderTiming=true` 时有值：`pages` 是服务端每页的
`{kind, ms, startedAt, records, bytes}`（jump 条目用 `recordsTotal` / `bytesTotal`，
表示跨页合计）；`sends` 是 `ws.send` 的 `{t, sentAt, bytes}`；`clients` 是浏览器回传的
`{kind, rows, firstRowMs, firstFrameMs, settleMs, longTasks, blockingMs, maxTaskMs,
heartbeatMaxLagMs, streams, timeline}`；`jumps` 是服务端识别出的回合跳转次数
（连续分页聚合）。读法与实测见 [docs/RENDER-ANALYSIS.md](docs/RENDER-ANALYSIS.md)。

诊断模式还会暴露 `window.__dshPerf`：`state()` 看流表、WS 帧与最近样本，
`jumpToTurn(n)` / `scrollTest({rounds})` / `benchMarkdown({text, iterations})`
驱动固定动作，`stop()` 停采集并还原 `$stream` / `socket.send`（`pagehide` 也会调用）。

判断某能力是否真的在起作用，看命中计数而不是 `patches`：

| 想知道 | 看 |
|---|---|
| 内存预算有没有在淘汰 | `memoryBudgetTrimmed`（>0 说明生效） |
| 补行有没有跑 | `backfilled` / `backfillSkipped` |
| 有没有发生回合跳转 | `render.jumps` / `render.pages` 里的 `kind:'jump'` |

### 常见问题

**看不到任何 `[dsh-perf]` 日志**
这是**默认配置下的常态**，不是故障（见上文「三条必须知道的限制」）。用 `stats.get`
判断插件状态。

**`stats.patches` 显示 `active`，但好像没效果**
`active` 只表示装上了，不表示被调用。用上表的命中计数判断。

**日志出现 `signature mismatch`**
dsh 内部结构已变，对应补丁已自动跳过（功能回退到官方实现，不影响正确性）。升级本
插件到与新 dsh 匹配的版本即可。注意 `tests/` 不随 npm 包发布，从 npm 安装的情况下
无法在安装目录里跑兼容性检查——升级插件是唯一正解。

**日志出现 `skipping profile bundle`**
插件被 dsh 的版本门禁拦下了。门禁读插件 `package.json` 的 `engines.dsh`；本插件
声明 `>=0.3.0-alpha.1 <0.5.0-0`。dsh 超出该范围时，要么升级插件，
要么用 `dsh plugin allow-version <pkg>@<ver> --profile web` 做精确版本豁免（有风险）。

**API 请求 404 或连不上**
端口可能不是 3080。看 `dsh web` 启动日志里打印的 URL，或 `dsh web --help` 确认。

**改完配置没反应**
`config.set` 会返回 `restartRequired` / `reloadRequired`：`fastTurnOutline` /
`fastMessageFeedback` / `fastTitleInput` / `chunkedMaterialize` / `memoryBudgetBytes` /
`renderTiming` / `maxInitialMessages` / `maxPageBytes` / `heapWarnBytes` 只在安装时
读一次，改了要重启；`clientContainment` / `clientIntrinsicHeightPx` / `clientAutoIntrinsicHeight` 由浏览器在页面启动时取一次，改完刷新页面；
`backfillOnBoot` 相关的补行任务在启动 15 秒后才跑；其余开关即时生效。
`settingsPersistence.persisted === false` 表示 profile 持久化没有成功，`reason` 给出
原因（例如 settings 服务不可用或找不到本插件 entry）。

**没有任何 `[dsh-perf]` 日志且 `stats.get` 也连不上**
插件没被加载。检查 `dsh --profile web --dump-config` 里是否有 `large-proj-perf`
条目，以及启动日志有无 `skipping profile bundle`。

## 已知限制

- **这是被动优化**，削减不了正在使用的 live 事件树（每会话数百 MB 是物理成本）。
  建议配合 [dsh-fresh-start](https://github.com/orangeofcarl0-sys/dsh-fresh-start)
  主动控制会话规模。
- **2.0 支持 dsh 0.3 与 0.4**：验证过 `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.5`、`0.4.0-alpha.1` 与 `0.4.0-rc.1`，`engines.dsh`
  声明为 `>=0.3.0-alpha.1 <0.5.0-0`。0.2.x / 0.5.x 会被门禁拒绝；1.x 版本继续
  服务 dsh 0.2.2（见历史 CHANGELOG）。
- **打开一个会话的字节大头取决于会话类型**：长会话（30 000 turn）是投影主导——
  实测 74 KB 消息 + **6.76 MB 投影**（`turnOutline` 装着全部 turn）；重会话
  （300 turn / 620 次工具调用）反过来，**1.73 MB 消息 + 68 KB 投影**。两种都不是
  插件能削减的部分，诊断数据与上游建议见
  [docs/RENDER-ANALYSIS.md](docs/RENDER-ANALYSIS.md) §5。
- **浏览器侧没有虚拟滚动**（上游 `ChatFlow` 直接 `entries.map()`）。插件只能用
  `content-visibility` 减轻离屏行的布局代价，不能减少挂载数量；向上翻页会持续
  累积 DOM 与堆（实测 600 行区间约 73 KiB/行）。**回合跳转是最极端的路径**：一次
  跳到早期 turn 会挂载上千行（实测 +1 375 行、主线程阻塞 1.7 秒）。
  离屏行的初始/回退估算行高为 `clientIntrinsicHeightPx`（默认 120 px）；
  `clientAutoIntrinsicHeight`（默认 `true`）会在首屏绘制后采样前 30 个未跳过行的
  平均高度，自动校准会话级估算（`--dsh-perf-row-estimate`）以减少滚动高度漂移；
  设为 `false` 则固定使用 `clientIntrinsicHeightPx`，可按会话内容手工调高/调低。

## 开发

```sh
# 前置：把全局 dsh 的嵌套依赖 junction 到仓库（仓库本身不含 node_modules）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\link-deps.ps1

# 全套套件（通过/跳过/失败与断言总数以运行器末行输出为准，不要手写）
npm test
```

测试分三层：`verify_compat` 对真实安装的 dsh 源码做特征断言并实算版本门禁；
`e2e_dsh030` 用真实 0.3/0.4 组件（三个真实 projection 插件、SessionQueryEngine、
jsonl 后端）验证补丁不只是装上且结果等价，还**真的产生效果**——fast fold
相对真实上游的耗时断言（探针失败退回上游会失败）、真实缓存条目被字节预算裁剪、
分片帧数增加、backfill 写入真实 cache 行；其余套件覆盖逻辑与边界。运行器把
`SKIP` 单独统计，不会把跳过的套件算作 PASS。

**版本号只在发布时决定**：开发轮次的变更先记入 `CHANGELOG.md` 的 `[Unreleased]`，
不逐次改 `package.json`。选号规则与发布清单见
[`docs/VERSIONING.md`](docs/VERSIONING.md)；`tests/verify_docs.mjs` 会断言
`package.json` 与 CHANGELOG 首条版本一致。

这三层都**不验证真实 dsh 进程里的调用链**。那需要起一个隔离实例并驱动 HTTP RPC，
工具在 [`tools/runtime-probe/`](tools/runtime-probe/README.md)：

```sh
node tools/runtime-probe/run.mjs --home <隔离 home> --agents <agents home> \
  --port 3190 --scenario all --out <输出目录>
```

## 文档

| 文档 | 读者 | 内容 |
|---|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 维护者 | 问题分类、各能力的探测与实现、装配契约、如何新增能力 |
| [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md) | 维护者 | 时间/空间两维度的实测数据、测量边界、已移除能力的记录 |
| [docs/RENDER-ANALYSIS.md](docs/RENDER-ANALYSIS.md) | 维护者 | 浏览器渲染链路：静态机制、真实浏览器实测、瓶颈排序与上游建议 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | 维护者 | dsh 0.3/0.4 作用点、版本语义与插件清单规范 |
| [docs/HARNESS-COMPARISON.md](docs/HARNESS-COMPARISON.md) | 参考 | 其他 coding agent harness 怎么处理长会话 |
| [docs/PUBLISHING.md](docs/PUBLISHING.md) | 发布者 | 发布流程与约定 |
| [CHANGELOG.md](CHANGELOG.md) | — | 版本变更记录 |
