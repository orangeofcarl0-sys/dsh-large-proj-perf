# 优化潜力分析（dsh 0.3.0-rc.1）

> **数字说明**：本文是 2026-12-13 的 profile/分析快照；2026-12-14 的完整复测
> 与主图数字见 [MEASUREMENTS §2.4.10](MEASUREMENTS.md#2410-dsh-030-rc1-完整实测)。

> **问题**：91k / 11,376 turn 会话在 rc.1 上的浏览器首行约 6.7 s，与无插件基本持平；
> 打开峰值/稳态内存也没有可复现的下降。哪些项还有优化空间，应该往哪里投？
>
> **结论先说**：turnOutline 折叠已经不再是瓶颈；**`messageFeedback` 与
> `titleInput` 的冷读 fold 都已落地**（messageFeedback 562 → 11 ms、首行
> 6,368 → 4,808 ms；titleInput 253.7 → 6.2 ms、首行 4,694 → 3,893 ms）。
> 浏览器侧最大的剩余载荷是 turnOutline 的 2.59 MB（占投影载荷 99.96%），
> 但本机只值约 90 ms，收益主要在远端带宽，需要上游/客户端配合。并行 JSONL
> 解码是 no-go；其余能力没有新的插件侧提速空间。

## 1. 测量方法

- 环境：dsh 0.3.0-rc.1、隔离 home `F:/dsh-rt/030-home`，插件为工作树打包件。
- 会话：`session-rc1-bench-91k`，91,055 事件 / 11,376 turn，cwd
  `F:/dsh-rt/probe-workspace`，带 `agentPreset: standard` 以便出现在 Web 侧栏。
- 冷读：启动前清空 `storages/session_projcache/sessions/*.json`，每个进程只读一次。
- 服务端：Node inspector `Profiler.start/stop` 包住一次 `session/projections`，
  按 self time 聚合到函数与包；同一份事件再用单进程 fold 基准交叉验证。
- 浏览器：`tools/runtime-probe/mem-open.mjs`，fresh Chrome profile，点击侧栏会话，
  200 ms 采样，首行 = click → 第一行 `[data-chat-flow-key]`。
- 所有数字都标注了样本数与边界；单轮浏览器数据不当收益声明。

## 2. 冷投影读的耗时构成

同一进程、清空投影缓存后第一次 `session/projections`：

| 指标 | 值 |
|---|---:|
| 墙钟（带 profiler） | **4,376 ms** |
| 墙钟（无 profiler，缓存仍冷） | 2,788 ms |
| 返回字节 | 2,595,306 B（2.59 MB） |
| turnOutline 条目 | 11,376 |

CPU profile 按最内层包聚合（self time，总计 4,376 ms）：

| 包/来源 | self time | 说明 |
|---|---:|---|
| `dsh-message-feedback` | **911 ms** | `messageFeedback` 投影 apply：`targets.includes()` + 每事件数组复制 |
| native / empty | 899 ms | GC、RegExp、V8 内建；其中 GC 176 ms、RegExp ≈241 ms |
| `dsh-session-persistence-jsonl` | 686 ms | zstd 解码 + JSON 行解析 + 事件冻结 |
| `node` | 601 ms | 流/EventEmitter/Buffer；`emit @ node:events` 425 ms |
| `dsh-session-data` | 220 ms | `buildCell` 调度与状态注册 |
| `dsh-session` | 203 ms | 事件校验、surface 折叠 |
| `dsh-session-format-v3-to-v4` | 163 ms | 逐行 admission 校验 |
| `dsh-session-title` | 94 ms | 每个 user/message 的标题清洗 |
| `lib/fast-turn-outline.js`（本插件） | 57 ms | turnOutline 线性 fold |
| `dsh-token-meter` | 55 ms | token 统计 |
| `lib/event-bytes.js`（本插件） | 45 ms | 缓存预算的内容采样 |
| `dsh-util-values` | 42 ms | `deepFreeze` |

按函数 self time 的头部：

| 函数 | self time | 归属 |
|---|---:|---|
| `apply @ dsh-message-feedback` | **911.2 ms** | 投影 fold |
| `consumeEventLine @ jsonl` | 557.6 ms | 日志解码/解析 |
| `emit @ node:events` | 424.7 ms | zlib/流事件 |
| `(garbage collector)` | 176.1 ms | GC |
| `writeSync @ :0` | 149.9 ms | zstd `_handle.writeSync`（解码，不是磁盘） |
| `buildCell @ dsh-session-data` | 121.8 ms | 状态单元构建 |
| `RegExp`（三组） | ≈241 ms | 标题/控制字符清洗 |
| `cleanTitleText @ dsh-session-title` | 73.3 ms | 标题清洗 |
| `patchedBuildCell @ fast-turn-outline.js` | 25.4 ms | turnOutline 线性 fold |
| `bytesPerEvent @ event-bytes.js` | 25.3 ms | 预算估算 |

关键结论：

1. **turnOutline 折叠已从 1.0 s 级降到 25 ms，不再是瓶颈。**
2. **`messageFeedback` 是新的最大单项**：`assistant/message` 分支对
   `state.targets` 做 `includes()`，targets 随 assistant 消息增长到 11,376，
   11k² 量级的字符串比较 + 每事件 `[...targets, id]` 复制。
3. JSONL 解码/解析 + 校验（jsonl、session、format）合计约 1.1 s，是上游路径。
4. 标题清洗（`cleanTitleText` + 5 组全局正则）每个 user/message 都跑一遍，
   合计 ≈0.3 s，是第二块可摘的低风险收益。

## 3. 浏览器首行与载荷

> 下面是 **messageFeedback 优化前**的对照，用来说明当时的首行与载荷构成；
> 优化落地后的相邻两轮复测见 §6。

rc.1、91k、fresh Chrome、单轮：

| 配置 | 首行 | 打开峰值 Host 堆增量 | 稳态 Host 堆增量 | 页面堆稳态 |
|---|---:|---:|---:|---:|
| 插件默认 | 6,695 ms | +173.6 MiB | +86.0 MiB | 51.8 MiB |
| 能力全关 | 6,644 ms | +158.1 MiB | +85.0 MiB | 66.7 MiB |
| 仅 fold 关 | 8,326 ms | +199.0 MiB | +84.7 MiB | 64.2 MiB |

单轮波动 1.7 s，首行/内存差异在噪声内。首行的服务端部分对应上面的
`session/projections` 冷读（4.4 s，带 profiler；无 profiler 2.8 s），
其余约 2–3 s 是响应序列化/deflate/浏览器解析与挂载。

投影载荷按 key 拆分（同一会话）：

| key | 字节 | 占比 |
|---|---:|---:|
| `turnOutline` | **2,594,386** | **99.96%** |
| 其余 24 个投影合计 | 920 | 0.04% |

`session/events` 初始页只有 **243,586 B / 254 条 / 28 ms**，不是首行瓶颈。
所以浏览器侧真正的大头是 **turnOutline 的 2.59 MB 预览文本**：11,376 条
`{turn, seq, prompt, response}`。它同时压着服务端序列化、WS deflate、浏览器
JSON 解析和首屏挂载。

## 4. 逐项评估

| 能力/项 | 0.3 现状 | 实测 | 剩余潜力 | 归属 | 风险 |
|---|---|---|---|---|---|
| `fastTurnOutline` | active | 折叠 1,030 → 26 ms | 已接近上限 | 插件（已完成） | — |
| `messageFeedback` 线性 fold | **active（已落地）** | 562 → 11 ms；冷读 3,904 → 2,822 ms；首行 6,368 → 4,808 ms | 已拿到主要收益 | 插件（已完成） | 低：只改冷 `buildCell`，输出逐字节相等 |
| `titleInput` fast path | **active（已落地）** | 253.7 → 6.2 ms；冷读 2,642 → 2,223 ms；首行 4,694 → 3,893 ms | 已拿到 | 插件（已完成） | 低：状态逐字节相等，可疑字符回退上游 |
| JSONL 解码/解析 | 上游 | ≈1.0–1.5 s | 并行帧解码/二进制缓存，理论 −0.5～1 s | 上游或大插件特性 | 高：worker、内存、顺序 |
| turnOutline 载荷 | 上游 | 2.59 MB / 99.96% | 紧凑数组/懒加载/分页，理论 −50%～90% 载荷 | 上游 + 客户端 | 高：改 wire schema 与 rail |
| `memoryBudget` | active | 5 → 4 / 2 条，510.1 / 255.1 MiB | 只治缓存，不治 live 树 | 插件（已够） | — |
| `clientContainment` | active | 批量翻页阻塞同 1,000 行 1,589 → 705 ms（§2.4.10） | 已复核；最长任务无稳定改善 | 插件 | 低 |
| `chunkedMaterialize` | active | 2 → 3 帧，字节 +1.9% | 无提速，只有 RangeError 安全 | 插件 | — |
| `zeroCopyFork` / `coldWriteBack` | 已移除（2.0） | — | 0.3 上游已吸收；2.0 删除 0.2 专属能力 | — | — |
| `backfill` / `historyBudget` / `renderTiming` | 默认关 | 单测通过 | 0.3 上没有收益证据 | 插件 | 保持关 |
| live 会话驱逐/窗口化 | 无安全公开路径 | — | 需上游 refcount/API | 上游 | 高 |

## 5. 建议排序

1. **`messageFeedback` 线性 fold（已完成）**。配置 `fastMessageFeedback`（默认
   开，仅 0.3），只替换 `sessionData.states.buildCell` 的冷读构建；
   `assistant/message` 用 `Set` + push 数组，其余事件委托上游 `def.apply`，
   输出与上游 JSON 序列化逐字节相等。真实进程 A/B：冷读 3,904 → 2,822 ms，
   首行 6,368 → 4,808 ms。
2. **推动 turnOutline 载荷瘦身（收益最大，但不能插件单独做）**。2.59 MB 占
   投影载荷 99.96%；紧凑数组、只发 `{turn, seq}` + 按需预览、或按窗口分页，
   都能直接砍掉序列化/deflate/解析/挂载成本。需要上游 wire schema 或客户端
   配合，不应由插件私自改 shape。字段拆分、编码/deflate 对比与轨道虚拟化证据见
   [OPTIMIZATION-DEEP-DIVE.md](OPTIMIZATION-DEEP-DIVE.md) §1（无预览版
   147 KB / deflate 53 KB）。
3. **`titleInput` fast path（已完成）**。首条 eligible 消息之后不再拼接全文，
   逐 block 码点状态机判空；组件 **253.7 → 6.2 ms**，冷读 **2,642 → 2,223 ms**、
   首行 **4,694 → 3,893 ms**，状态逐字节相等。详见
   [OPTIMIZATION-DEEP-DIVE.md](OPTIMIZATION-DEEP-DIVE.md) §2。
4. **并行 JSONL 解码（no-go）**。31 帧 / 105 MB：私有 zstd 解码约 150 ms，
   worker ×8 仍要 158.7 ms；并行 parse 的 v8 传输 294 ms + 460 ms，已超过
   顺序 parse 的 315–481 ms。当前对象跨线程模型下没有 break-even，详见
   [OPTIMIZATION-DEEP-DIVE.md](OPTIMIZATION-DEEP-DIVE.md) §3。
5. **保持 containment / budget**。containment 的页面堆信号是正向的，但批量
   翻页阻塞需要在 rc.1 上重测后再写收益；budget 的 5→4/2 条是确定的。
6. **不再在 live 会话内存上投入插件侧工作**。上一轮
   [LIVE-SESSION-ANALYSIS.md](LIVE-SESSION-ANALYSIS.md) 已证明没有安全的公开
   驱逐/窗口化路径；0.3 也没有新增。

## 6. `messageFeedback` 落地与验证

用同一份 91,055 事件，在单进程里对比上游 `def.apply` 与 push 版线性 fold，
各 3 次（`--expose-gc`，取中位）：

| fold | wall | CPU | targets | 输出 |
|---|---:|---:|---:|---|
| 上游 `def.apply` | 562 ms | 594 ms | 11,376 | — |
| push 版线性 fold | **11 ms** | 77 ms | 11,376 | JSON 序列化逐字节相等 |

原型的关键点：

```js
const targets = []
const seen = new Set()
for (const event of events) {
  if (event.type !== 'assistant/message') {
    state = def.apply(state, event)      // feedback put/delete 等仍走上游校验
    continue
  }
  if (!isAppendSurfaceEvent(event)) continue
  const id = deriveEventMessage(event)?.id
  if (id === undefined || seen.has(id)) continue
  seen.add(id)
  targets.push(id)                        // 不在每个事件上复制整个数组
}
return { ...state, targets }              // 只在 buildCell 结束时暴露一次
```

为什么能保持等价：

- `assistant/message` 分支上游只做三件事：`isAppendSurfaceEvent` 过滤、
  `deriveEventMessage` 取 id、`targets.includes` 去重后追加。原型逐条镜像，
  只把 `includes` 换成 `Set`、把每事件数组复制换成一次 push。
- 其他事件（`feedback/message-put` / `delete` 等）原样委托上游 `def.apply`，
  zod 校验、items 更新与插入顺序都不变。
- 冷 `buildCell` 期间没有任何观察者能看到中间 state；数组只在返回时暴露一次，
  因此不再需要每步不可变复制。

profile 里的 911 ms 包含 profiler 开销与同进程其他工作；单测的 562 → 11 ms
是干净的组件级收益。

落地后真实进程 A/B（每次清空投影缓存、全新进程，仅
`DSH_PERF_FAST_MESSAGE_FEEDBACK` 不同）：

| 配置 | 冷投影读 | 返回字节 |
|---|---:|---:|
| off | 4,052 / 3,756 ms（中位 **3,904**） | 2,595,711 |
| on | 2,758 / 2,886 ms（中位 **2,822**） | 2,595,711 |

中位 **−27.7%**（−1,082 ms），返回内容逐字节相同。浏览器相邻两轮、仅该开关
不同：首行 **6,368 → 4,808 ms（−24.5%）**，打开峰值 Host 堆
**+157.5 → +148.7 MiB**，稳态 217.3 → 215.6 MiB（噪声内）。这比落地前的
“预计 −0.5 s”更好：投影 fold 的分配减少也降低了 GC 与后续挂载的成本。

## 7. 边界

- 只测了 91k 均匀消息 fixture；工具输出主导的重会话、200k+ 会话未重测。
- 浏览器首行/内存是相邻两轮 fresh Chrome（仅 `fastMessageFeedback` 不同），
  单轮差仍可能混入噪声；冷投影读 A/B 是更干净的证据。
- 未取得浏览器五段归因（侧栏行选择在 headless 下不稳定），首行的
  “服务端 4.4 s + 其余 2–3 s”是从服务端读数与载荷推断的区间，不是精确拆分。
- profile 带 inspector 开销；组件级 fold 基准是主证据，profile 用于排序。
- `messageFeedback` 已挂载到真实 `states.buildCell` 并在隔离 profile 完整
  冷读 A/B；等价性由单测、运行时探针与真实返回字节数共同验证。
