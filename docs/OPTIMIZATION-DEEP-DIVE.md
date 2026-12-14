# 三项优化机会：深入研究

> **数字说明**：本文是 2026-12-13 的研究快照；2026-12-14 的完整复测与主图数字
> 见 [MEASUREMENTS §2.4.10](MEASUREMENTS.md#2410-dsh-030-rc1-完整实测)。

> 对象：`turnOutline` 载荷 2.59 MB、标题清洗约 0.3 s、并行 JSONL 解码。
> 环境：dsh 0.3.0-rc.1、91k / 11,376 turn fixture、隔离 home；数字来自
> `session-rc1-bench-91k` 与同一份真实事件。标题 fast path 已落地为
> `fastTitleInput`；turnOutline 载荷与并行解码仍是研究结论。

## 0. 结论速览

| 项 | 实测 | 可行方案 | 预期收益 | 归属 | 结论 |
|---|---|---|---|---|---|
| turnOutline 载荷 | 2.59 MB，deflate 1.25 MB；无预览数组 147 KB / 53 KB；API 索引对象 295 KB / 57 KB；本机 deflate+inflate+parse ≈90 ms | wire 只发 `{turn,seq}` + 可见窗口按需取预览 | 索引 deflate −95.4%，首行本机约 −0.1 s，客户端内存约 −2.45 MB；远端网络收益更大 | 上游 + 客户端（服务端 API 已落地） | **值得做；客户端 hook 待上游** |
| 标题清洗 | 11,376 条 user 消息 / 4,550 万字符；上游 253.7–298.3 ms，fast 6.2–8.1 ms | 首条之后不拼接全文，逐 block 码点状态机；可疑字符回退 | 冷读 **2,642 → 2,223 ms**，首行 **4,694 → 3,893 ms** | 插件 | **已落地（fastTitleInput）** |
| 并行 JSONL 解码 | 31 帧 / 105 MB；私有解码 ≈150 ms，worker ×8 = 158.7 ms；parse 315–481 ms，v8 传输 294+460 ms | 按帧 worker 解码 / parse+serialize | zstd 无净收益；parse 传输 > 顺序 parse | 上游（格式层） | **no-go：收益为负或打平** |

## 1. turnOutline 载荷：2.59 MB 里是什么

### 1.1 字段构成

`turnOutline` 共 11,376 条，原始 JSON 2,594,386 B：

| 字段 | 字节 | 占比 | 说明 |
|---|---:|---:|---|
| `turn` | 45,774 | 1.8% | 11,376 个整数 |
| `seq` | 55,490 | 2.1% | 11,376 个整数 |
| `prompt` | 621,339 | 23.9% | 全部非空，平均 50.0 字符（上游上限 50） |
| `response` | 1,428,118 | 55.0% | 全部非空，平均 120.0 字符（上游上限 120） |
| 结构开销 | 443,665 | 17.1% | 键名、引号、逗号、括号 |

**79.0% 的字节是 prompt + response 预览文本**，而预览正是轨道的悬浮/可见提示，
不是导航定位的必需字段。

### 1.2 编码与压缩

同一份数据换几种 wire 形态（JSON 字节 / 原始 deflate / `JSON.parse` 中位）：

| 形态 | JSON | deflate | 压缩比 | parse |
|---|---:|---:|---:|---:|
| 当前对象 `{turn,seq,prompt,response}` | 2,594,386 | 1,246,063 | 0.480 | 12.9 ms |
| 数组 `[turn,seq,prompt,response]` | 2,218,978 | 1,232,183 | 0.555 | 14.2 ms |
| 短键 `{t,s,p,r}` | 2,400,994 | 1,237,388 | 0.515 | 10.9 ms |
| 拆成 `turns:[[turn,seq]] + previews:[[p,r]]` | 2,241,753 | 1,217,357 | 0.543 | 10.7 ms |
| **只发 `[turn,seq]`（无预览）** | **146,769** | **52,876** | 0.360 | **1.5 ms** |

关键结论：

- **紧凑键/数组几乎没用**：原始 JSON 省 14%，deflate 后只省 1%——键名高度重复，
  deflate 已经把它们压掉了。
- **砍掉预览才是数量级收益**：raw −94.3%，deflate −95.8%，parse 快 8.6 倍。
- 当前整包 deflate 约 1.25 MB；服务端 deflate 约 88 ms，客户端 inflate/parse
  再加约 20–30 ms。本机 localhost 的传输成本小，远端网络下 1.25 MB 才是大头。

### 1.3 客户端真的需要全部预览吗

`dsh-client-ui-chat` 的 `TurnNavigator` 是 **`@tanstack/react-virtual` 虚拟轨道**：

- 只为可见的 `virtualItems` 渲染 `TurnMark`；
- 悬浮/聚焦时才渲染一个 `preview`，取 `items[previewIndex].prompt/response`；
- `mergeTurnRailItems` 已明确把预览当装饰：`prompt`/`response` 缺失或为空时，
  轨道用 turn 号兜底（`preview.prompt || t('chat.turnNavigation.turn', ...)`）。

所以 11,376 条预览里，**同一时刻只有可见窗口 + 一个悬浮项**会被显示。把全部预览
一次性发给客户端，是为“滚到任意位置都不再请求”付出的 2.45 MB 代价。

### 1.4 方案与收益

**上游 + 客户端方案（推荐）**：

1. `turnOutline` wire 改为 `{turn, seq}`（或 `[turn, seq]`），2.59 MB → 147 KB；
2. 新增 `session/turnPreviews`（或一个窗口投影）按 turn 区间返回
   `{turn,prompt,response}`，轨道在可见窗口/悬浮时取 ±N 条；
3. 客户端缓存已取窗口；缺失预览时继续用 turn 号兜底。

预期：

- 投影载荷 deflate **−95.8%**（1.25 MB → 53 KB）；
- 本机实测：deflate 78.4 → 6.8 ms、客户端 inflate 10.5 → 0.5 ms、parse
  12.9 → 1.5 ms，合计约 **−90 ms**；轨道 `merge` 约 2 ms，几乎不变。本机
  首行预期约 **−0.1 s**，远端网络按带宽另算；
- 客户端载荷内存约 **−2.45 MB/长会话**（字符串对象本身另计）；100k turn 会话
  从约 23 MB 降到约 1.3 MB；
- 服务端 fold 仍会生成预览（除非把预览也移出投影状态）；若要再省 fold 的
  26 ms 线性成本，可把预览改成按需从已加载事件计算。

**不可行的插件单独方案**：

- 只改服务端 wire、不改客户端，会让 `outlineEntry` 的 `prompt/response` 变空，
  轨道预览全部退化（虽然不崩）；这是可见行为变化，不能静默做。
- 插件客户端 shim 可以在收到投影后把紧凑数组还原成对象，但需要拦截
  `session/projections` 的响应、处理 25 个投影与多代模块装载，耦合面远大于收益。
- 因此这项应作为上游 issue/PR，而不是插件补丁。

### 1.5 上游/客户端落地方案

保持现有 `turnOutline` projection 与 wire 不变（兼容旧客户端），新增两个
增量接口。**服务端契约已在插件 API 落地**：

1. `turnOutline.index({ sessionId })` → `{ asOfSeq, turns: [{ turn, seq }] }`
   （`lib/api.js` + `lib/turn-outline-slice.js`）。
2. `turnOutline.previews({ sessionId, fromTurn, toTurn })` →
   `{ asOfSeq, previews: [{ turn, prompt, response }] }`；服务端从
   `sessionQuery.observeSession` 的已折好 `turnOutline` 值切片，不重新扫日志；
   单次最多 `MAX_PREVIEW_TURNS = 500` 条。

实测（91k / 11,376 turn，冷观察）：

| 端点 | 返回字节 | 耗时 |
|---|---:|---:|
| `turnOutline.index` | 294,683 原始 / **57,242 deflate**（较 1.25 MB **−95.4%**） | 首次 1,218 ms（含冷投影读），缓存后约几十 ms |
| `turnOutline.previews`（21 turn） | 4,533 | 26 ms（观察缓存命中） |

客户端（`dsh-client-ui-chat`，**仍待上游**）：

- `mergeTurnRailItems` 已接受空 `prompt`/`response`（用 turn 号兜底），索引可
  直接构成 items；
- `TurnNavigator` 增加 `useTurnPreviews`：按可见 `virtualItems` 的 turn 范围
  取 ±N，LRU 缓存；滚动/悬浮时补取，失败回退 turn 号；
- 已加载窗口的 turn 继续用 `turnNavigationItems` 的预览，不需要 RPC。

兼容矩阵：

| 服务端 | 客户端 | 行为 |
|---|---|---|
| 旧 | 新 | 新客户端探测不到 RPC → 回退现有 full projection |
| 新 | 旧 | 旧客户端继续用 full projection；新 RPC 闲置 |
| 新 | 新 | 索引 + 按需预览 |

收益：索引 deflate **57 KB（−95.4%）**，本机约 −90 ms，客户端内存约
−2.45 MB/会话；远端网络按 1.19 MB 的差值另算。服务端 fold 不变（state 仍保留
预览，供切片）。风险：多一次 RPC、预览窗口缓存、滚动时请求节流；都局限在
客户端，可回退。

## 2. 标题清洗：0.3 s 的构成与 fast path

### 2.1 真实成本

`dsh-session-title` 的 `titleInput` 投影对**每条** user/message 调用
`sessionTitleUserMessageOf` → `extractTextContent` + `normalizeSessionTitle`
（`cleanTitleText` 连跑 5 组全局正则 + 空白压缩）。

fixture 实测（逐步优化）：

| 指标 | 值 |
|---|---:|
| user/message 条数 | 11,376 |
| 文本总字符 | 45,504,000（约 4,550 万） |
| 含控制/ESC/方向字符的消息 | **0** |
| 上游完整清洗 | **253.7–298.3 ms** |
| 第一版 fast（仍全文拼接 + 一条可疑正则） | 78.5–116.5 ms |
| **最终 fast（首条之后不拼接，逐 block 码点状态机）** | **6.2–8.1 ms** |
| 节省 | **约 250–290 ms（−98%）** |

全部 11,376 条消息的 `titleInput` 状态 `{first, count, lastSeq}` 与上游
JSON 逐字节相等（count=11,376、firstSeq=2、lastSeq=91,002）。

### 2.2 为什么能等价

`sessionTitleUserMessageOf` 只用 `normalizeSessionTitle(text).length === 0`
判断“这条消息是否可作为标题输入”；它把**原始 text** 存进 `first`，清洗发生在
后续标题生成/展示，不在 eligibility 这一步。

因此：

- 只有**第一条 eligible** 消息需要 `extractTextContent` 拼接全文并保存；
- 之后的消息只需要 eligibility：逐 text block 扫码点，
  - 遇到会被 `cleanTitleText` 保留下来的非空白字符 → eligible；
  - 遇到控制/ESC/方向字符 → 无法安全判定，整条交给上游 `def.apply`；
  - 全部是空白/可删除字符 → ineligible；
- 正常消息的第一个码点就命中，不再拼接 4 KB、不再跑 5 组全局正则；
- 控制/ESC/方向字符的消息在真实语料里占比极低，回退成本可忽略。

码点判定与 `cleanTitleText` 的删除集一致：C0/C1 控制、ESC、方向/零宽字符
都会被清洗移除；`\s` 空白集按 JS 定义处理。这样“有非空白字符”才等于
“清洗后非空”。

### 2.3 已落地实现

`lib/fast-title-input.js`（配置 `fastTitleInput`，默认开，仅 0.3）：

- 只替换 `sessionData.states.buildCell` 的 `titleInput` 冷读构建，live
  `def.apply` 不动；
- 第一条 eligible 消息用本地 `textOf()`（等价于 `extractTextContent` +
  `separator:'\n'`）拼接并保存；之后逐 block 走码点状态机；
- 含控制/ESC/方向字符的消息委托上游 `def.apply`，保持真实清洗语义；
- `titleInput` 由 `dsh-session-title` 的 Service.init 注册，可能晚于插件安装，
  因此 wrapper 在第一次真正构建时对传入的 def 跑等价探针，失败则 `inactive`
  并永久交回上游；
- 状态进 `stats.patches.fastTitleInput`（active / inactive / off）。

真实进程 A/B（清缓存、全新进程，仅该开关不同）：

| 配置 | 冷投影读 | 首行 |
|---|---:|---:|
| fastTitleInput off | 2,668 / 2,616 ms（中位 **2,642**） | 4,721 / 4,667 ms（中位 **4,694**） |
| fastTitleInput on | 2,172 / 2,274 ms（中位 **2,223**） | 3,868 / 3,917 ms（中位 **3,893**） |

冷读 **−15.9%**，首行 **−17.1%**（两序四轮）。组件级只省 0.25 s，端到端多出来
的部分来自 4,550 万字符拼接/清洗被省掉后减少的分配与 GC。

## 3. 并行 JSONL 解码：复杂度、风险与 break-even

### 3.1 解码管线与可并行边界

`JsonlSessionPersistence.decodeStoredLog` 的当前路径：

```
readStableJsonlFile (Bytes)
  → scanZstdFrames (31 个 frame 边界)
  → createZstdFrameDecoder().decode(buffer, frames)   // 逐帧解压，产出 plaintext
      → SessionLogScanner.write(plaintext)            // 跨帧保留半行
          → JSON.parse(line)                          // 每行
          → assertV4RowAdmission(row)                 // 每行
          → restore.decodeRow(row)                    // 格式解码/迁移，行序状态
  → scanner.finish()                                  // 事件数组
  → assertStoredIdentity / validateStoredEvents
  → freezeStoredEvents(events)
```

可并行的边界只有两类：

1. **zstd 解压**：frame 相互独立，可按 frame 分片到 worker；
2. **行解析/校验**：每行独立，但结果要么是 91k 个嵌套对象（需要跨线程传输），
   要么只是一串 JSON 字符串（主线程还得再 parse）。

`decodeRow` 还包含格式解码/迁移与 run 聚合（`emitRun`）状态，跨行顺序不能随意
打乱；把它并行化需要复刻整个 scanner 的 issue/torn-tail/committedBytes 语义，
复杂度远高于单纯 decode。

### 3.2 实测：worker 解压打不过现有私有解码

fixture：37,371,550 B、31 frame、解码后 105,315,280 B。worker 原型用
`SharedArrayBuffer` 共享文件、每个 worker 连续解一段 frame、plaintext 用
transferable ArrayBuffer 回传（零拷贝），主线程按 worker 顺序拼接：

| 方案 | wall（中位） | 与私有解码比 |
|---|---:|---:|
| 逐帧 `zstdDecompressSync`（单线程） | 267.6–326.4 ms | 慢 |
| 整缓冲合帧 `zstdDecompressSync` | 238.6 ms | 慢 |
| **dsh 私有流式解码（profile `writeSync`）** | **≈150 ms** | 基准 |
| worker ×2 | 338.0 ms | 更慢（启动占主导） |
| worker ×4 | 205.6 ms | 慢 55 ms |
| worker ×8 | 158.7 ms | 仍慢 ~9 ms |

worker 只能用公开的 `zstdDecompressSync`，拿不到 dsh 的私有 `_handle.writeSync`
快路径；31 个 frame 的并行度也不足以摊掉 worker 启动（约 30–50 ms/批）与
`SharedArrayBuffer` 拷贝（37 MB，约 20 ms）。**8 worker 才勉强追平私有单线程，
没有净收益。**

### 3.3 实测：并行 parse 被跨线程传输成本否决

如果让 worker 解析并返回事件对象，最省成本的跨线程方式是 `v8.serialize` +
transfer（比 structured clone 更快）：

| 阶段 | 时间 / 大小 |
|---|---:|
| 顺序 `JSON.parse` 91,067 行 | 315.3–481.2 ms（GC 波动） |
| `v8.serialize(91,067 events)` | 294.4 ms / **97.8 MiB** |
| `v8.deserialize` | **460.3 ms** |
| 顺序 parse + 校验/format 解码（profile） | 约 0.7–1.0 s |

传输账本：

- 即使 4 worker 把 parse 压到约 80–120 ms，主线程仍要付 **294 ms serialize +
  460 ms deserialize = 754 ms**，已经超过顺序 parse 的全部时间；
- 91k 事件约 8.3 µs/事件的序列化+反序列化，而顺序 parse 约 4–5 µs/事件；
- structured clone 只会更慢；返回 JSON 字符串再让主线程 parse 则没有并行收益。

**结论：当前“对象跨线程”模型下，并行 parse 在任何规模都不划算**——传输成本
随事件数线性增长，且比 parse 本身更贵。只有当事件以**共享的二进制/列式布局**
存在（worker 写 SharedArrayBuffer，主线程零拷贝读取），才可能打破这个账本；
那是存储格式变更，不是插件补丁。

### 3.4 如果一定要做：最小风险设计（zstd-only）

若未来 zstd 解码占比上升（例如硬件解压变慢、会话更大），可只并行解压，
scanner/parse/validate 完全不动：

```
主线程：read file → scanZstdFrames → SharedArrayBuffer(file)
worker：连续 frame 区间 → zstdDecompressSync → transfer plaintext ArrayBuffer
主线程：按 frame 顺序拼接 plaintext → 现有 SessionLogScanner.write(...) → 原路径
```

这个设计保留了所有语义（半行跨帧、torn tail、issue、decodeRow、冻结），风险
限于：

| 风险 | 处理 |
|---|---|
| worker 启动/销毁 | 仅大文件启用（如 >64 MB / >8 帧）；池化复用 |
| 顺序 | 按 frame 索引连续分片，主线程按索引拼接；不按完成顺序 |
| 取消 | AbortSignal → 终止并 await 所有 worker；不泄漏 |
| 错误映射 | worker 错误带上 frame 起始字节，包成与 `readZstdPrefix` 相同的 corruption error |
| 内存峰值 | SAB 37 MB + plaintext 105 MB + worker 临时输出；比现有路径多约 37 MB |
| 私有解码不可用 | worker 只能用公开 sync API，吞吐低于 dsh 私有路径（见 §3.2） |
| 打包 | worker 文件必须进 `files`，ESM/Windows 路径需测试 |
| 收益 | **实测为负或打平**（8 worker 158.7 ms vs 私有 150 ms） |

即使把复杂度全部解决，**收益也不存在**；这是不建议实现的根本原因，而不是
工程难度。

### 3.5 break-even 与结论

- zstd 只占冷读约 150 ms / 2.8 s（5%）；即使解压降到 0，收益上限也只有 5%。
- 并行 parse 的传输成本是顺序 parse 的 1.6–2 倍；除非事件布局变成共享二进制，
  否则永远为负。
- 当前格式下 **no-go**；重开条件：
  1. 上游日志格式改为二进制/列式（v5），事件可在 SharedArrayBuffer 中零拷贝读取；
  2. 或 zstd 解码成为主耗时（例如 500 MB+ 会话、解压吞吐下降）；
  3. 或 Node 提供可共享的结构化对象，不再需要 serialize/deserialize。

在那之前，同样的工程预算放在 turnOutline 载荷（上游/客户端，deflate −95.8%）
和标题 fast path（插件，−0.18 s）上回报更高。

## 4. 排序建议

1. **turnOutline 载荷**：deflate −95.8%（1.25 MB → 53 KB）、客户端内存约
   −2.45 MB/会话，但本机 deflate+inflate+parse 只约 90 ms（轨道 CPU ≈2 ms），
   收益主要在远端带宽；必须上游 + 客户端配合。建议整理成上游 issue/PR。
2. **标题 fast path（已完成）**：插件侧、低风险；组件 253.7 → 6.2 ms，
   冷读 2,642 → 2,223 ms，首行 4,694 → 3,893 ms。已实现为 `fastTitleInput`。
3. **并行 JSONL 解码**：no-go。zstd 只占冷读 5%，8 worker 才追平私有单线程；
   parse 的跨线程传输成本是顺序 parse 的 1.6–2 倍。等上游二进制/列式格式（v5）
   再重开，详见 §3。

三项都不改变“live 会话事件树无法被插件削减”的结论；内存侧仍以缓存预算和
上游驱逐/窗口化为准。
