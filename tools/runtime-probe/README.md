# runtime-probe

在**隔离的 dsh home** 里起一个真实 dsh 实例，用 HTTP RPC 驱动真实链路，测量
`dsh-large-proj-perf` 各能力是否真的生效、值多少。

结果见 [`docs/MEASUREMENTS.md`](../../docs/MEASUREMENTS.md)。

## 为什么需要它

`npm test` 的 e2e 用真实实现类（原型链驱动）验证「补丁装上后的行为」，但它
不验证「真实 dsh 进程里谁会调用这个补丁点」。两者的差距是实质性的：

- 插件作用点是上游私有结构（`sessionData.states.buildCell`、`sessionQuery` 缓存、
  `sessionController` 分页入口等），mock 单元测试无法证明真实进程里的装配顺序、
  SettingsForms entry id 与 `stats.patches` 状态；
- 冷读、缓存预算、materialize 帧数等数字必须在完整 dsh 进程与隔离 home 上测。

这些只有起真实进程才能验证。

## 一次性准备

```bash
# 1) 隔离根（所有写入都在这里，不碰 ~/.dsh）
export RT=/f/dsh-rt/$(date +%Y%m%d-%H%M%S)
mkdir -p "$RT/home/profiles/rt" "$RT/agents" "$RT/out"

# 2) profile：只挂 base + web-app + 被测插件
#    见下文「profile 模板」

# 3) 把插件复制进去（不是 junction：dsh 会按包解析，junction 在某些路径下失败）
cp -r lib package.json cordis.patch.yml icon.svg locale \
  "$RT/home/profiles/rt/node_modules/dsh-large-proj-perf/"

# 4) 生成一个 24 万事件的 v4 长会话（走真实 SessionStore + 真实 jsonl 后端）
node tools/runtime-probe/make-session-cli.mjs \
  --home "$RT/home" --events 240000 --pad 700 \
  --id session-probe-long --cwd 'F:\dsh-rt\probe-workspace'
```

### profile 模板

`$RT/home/profiles/rt/package.json`：

```json
{
  "name": "dsh-profile-rt",
  "private": true,
  "dependencies": { "dsh-large-proj-perf": "file:./node_modules/dsh-large-proj-perf" },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "dsh-large-proj-perf"
  ] } }
}
```

`$RT/home/profiles/rt/cordis.patch.yml`：关遥测、**关 `session-title-llm`**
（否则任何 resume 都会发真实模型请求）、保持会话搜索索引为 `never`。

## 运行

```bash
node tools/runtime-probe/run.mjs \
  --home "$RT/home" --agents "$RT/agents" --port 3190 \
  --scenario all --out "$RT/out"
```

`--scenario` 可接受 `A,B,C` 子集；未知名字直接 exit 1。报告写到
`<out>/report.json` 与 `report.md`，多次调用**累积合并**（不会互相覆盖）。

> **turn 1 的停止条件**：`__dshPerf.jumpToTurn(1)` 在 30k turn 会话上会先让服务端
> 传 300 页 / 239 800 事件 / 83.4 MB，随后客户端可能 OOM 重载。测到
> `rows > 20 000` 就停，不要继续加码（RENDER-ANALYSIS §8）。

## 场景（2.0 清理后保留 8 个）

| 场景 | 驱动 | 回答什么问题 |
|---|---|---|
| A | `stats.get` + 启动日志 | 补丁真实状态是什么？日志可见吗？ |
| B | 清空投影缓存后冷读 | 不预热时打开大会话要多久、卡多久、吃多少内存？ |
| C | `session/rename`（触发 resume → 冷读） | resume 冷读要多久？之后的投影热读多快？ |
| D | `session/fork` RPC | UI 的分支会话数据层 fork 是否走当前路径？ |
| F | 两次独立进程 + 环境变量定值 | 分片 materialize 的帧数/字节/耗时差异？ |
| H | `session/events` 的 500 条窗口 + `session/projections` | 长会话（投影主导）的字节构成与截断效果 |
| I | 重会话的首屏/翻页 + 各会话投影求和 | 消息主导型会话的页字节（1.7 MB/页）与 control 基线量级 |
| J | 连续 `beforeSeq` 回翻 | 服务端是否把 `loadThrough` 的连续分页聚合成一次 jump |

> 2.0 已删除零拷贝 fork、冷读回写与 `debug.fork`，对应旧场景 E/G 一并移除；
> 已移除分析探针，`mem-live` 的 `dispose/detach/trim` 动作现在会返回
> `probe-unavailable`（只读 `control` 仍可用）。
>
> **只有服务端**。浏览器侧的分段计时、回合跳转窗口与滚动跳变由
> `lib/client.js` 采集（`renderTiming=true`），通过 `window.__dshPerf` 驱动，
> 见 `docs/RENDER-ANALYSIS.md` §6/§8/§9——本工具不驱动浏览器。
> I/J 在 `report.md` 里由通用兜底段输出。

## 素材生成

```sh
# 长会话：30 000 turn、小消息（投影主导）
node tools/runtime-probe/make-session-cli.mjs --home "$RT/home" \
  --id session-probe-long --events 240000 --pad 700 --cwd 'F:\dsh-rt\probe-workspace'

# 重会话：300 turn、620 次工具调用（消息主导）
node tools/runtime-probe/make-session-cli.mjs --home "$RT/home" \
  --id session-probe-heavy --turns 300 --profile tools --tool-bytes 30000 --seed 42 \
  --cwd 'F:\dsh-rt\probe-workspace'

# 内容 A/B：markdown + 公式 vs 纯文本（同为 300 turn）
node tools/runtime-probe/make-session-cli.mjs --home "$RT/home" \
  --id session-probe-md --turns 300 --profile markdown --seed 42
node tools/runtime-probe/make-session-cli.mjs --home "$RT/home" \
  --id plain300 --turns 300 --profile plain --seed 42
```

`--profile` 三档：`plain`（单行随机文本）、`markdown`（标题/列表/表格/围栏代码/
公式/CJK）、`tools`（追加 bash 日志、文件读、unified diff 的 `tool/call` +
`tool/result`）。生成后用真实后端**读回自检**（事件数、turn 数、工具配对），
失败直接退出 1，不打印路径。`--events` 必须是 8 的倍数（每个 turn 固定 8 个事件）。

## 多会话内存探针（Unreleased）

两个工具回答的是不同问题，不能混用：

| 工具 | 路径 | 会不会 promote live Agent | 量什么 |
|---|---|---|---|
| `mem-open.mjs` | Web 点击打开 | 会 | 打开峰值/首行/关页后释放；**live Agent 仍持有事件树** |
| `mem-read.mjs` | `session/projections` + `session/events` | 不会 | 观察缓存条目本身的内存与淘汰效果 |

```sh
# Web 打开 5 个会话，512 MiB 预算，最后重开第 1 个
node tools/runtime-probe/mem-open.mjs --home "$RT/home" --agents "$RT/agents" \
  --sessions session-mem-probe-91k-1,...,session-mem-probe-91k-5 \
  --events 91008 --budget-bytes 536870912 --label web-512 --reopen first \
  --out "$RT/mem-open/web-512" --gc

# 只读 5 个会话（不 promote），量缓存淘汰
node tools/runtime-probe/mem-read.mjs --home "$RT/home" --agents "$RT/agents" \
  --sessions session-mem-probe-91k-1,...,session-mem-probe-91k-5 \
  --events 91008 --budget-bytes 268435456 --label read-256 --reopen first \
  --out "$RT/mem-read/read-256"

# 校准内容感知估算（JSON 字节 vs 插件估算）
node --max-old-space-size=8192 tools/runtime-probe/event-bytes.mjs \
  --home "$RT/home" --session session-mem-probe-91k-1

# 汇总多个 arm
node tools/runtime-probe/compare-mem.mjs --out "$RT/compare" \
  "$RT/mem-read/read-512/report.json" "$RT/mem-read/read-256/report.json"
```

`mem-open` 每个会话用全新 Chrome profile（保证进入时没有已打开会话），关页后
再 GC 并取 `stats.get`。`mem-read` 不启动浏览器；读完 RPC 后 lease 立即释放，
预算可以在同一轮淘汰。两者都支持 `--budget-bytes` 注入
`DSH_PERF_MEMORY_BUDGET_BYTES`，`--reopen first|<id>` 量被淘汰会话的冷读成本。
投影缓存行由 `debug.projectionCache` 只读汇总（需 `DSH_PERF_DEBUG_API=true`）。

### live Session 状态机与快照归属

```sh
# cache-only → Web live → 关页 → 动作 → 重开；动作 control|dispose|detach|trim
node tools/runtime-probe/mem-live.mjs --home "$RT/home" --agents "$RT/agents" \
  --session session-mem-probe-91k-1 --action dispose --clear-cache \
  --out "$RT/mem-live/dispose" --duration-ms 18000

# 只在 live 状态取一张快照，再用 analyzer 看 retained size / retainer path
node tools/runtime-probe/mem-live.mjs ... --action control \
  --snapshot-dir "$RT/mem-live/snapshots" --snapshot-states live
node --max-old-space-size=8192 tools/runtime-probe/analyze-heap.mjs \
  "$RT/mem-live/snapshots/snapshot-live.heapsnapshot" \
  --target session:session-mem-probe-91k-1
```

- `mem-live` 需要 `DSH_PERF_DEBUG_API=true`（脚本自动注入）。2.0 已移除
  `debugAgentHandles` 分析探针；只有 `--action control` 的只读状态采集可用，
  `dispose`/`detach`/`trim` 会显式返回 `probe-unavailable`。
- 旧分析快照的 retainer path 可能经过 `__dshPerfProbe.handles`（探针强引用），
  这是历史分析工件；Agent 同时被 `AgentRegistry.store` 持有。
- `debug.sessions` 只读计数/长度，不调用 `snapshotEvents()`；`debug.heap` 只读
  v8 统计。两者都受 `debugApi` 门禁。
- 快照会强制 GC 并临时分配大量内存：不要用它前后的 heap 数字做结论，快照只用于
  retained size/共享关系。

> **GC 很慢**：850 MiB 堆上的 `HeapProfiler.collectGarbage` 可能跑几分钟；CDP
> 命令统一带 60 s 超时，超时只告警不挂死。别把 GC 放进高频采样循环。

### 真实会话结构统计 / 同结构合成

```sh
# 只输出聚合：事件类型、events/turn、JSON/文本字节分位、tool 配对、节点/字符串数
node --max-old-space-size=8192 tools/runtime-probe/session-stats.mjs \
  --home "$RT/real-in/home" --session session-<id> --json

# 同结构合成：事件类型/seq/turn/step/tool 配对/内容块保留；
# 正文替换为等长伪文本（长内容与 CONTENT_KEYS 字段），生成可直接被 dsh 读取的会话
node --max-old-space-size=8192 tools/runtime-probe/session-stats.mjs \
  --home "$RT/real-in/home" --session session-<id> \
  --synth-out "$RT/real-synth/home" --synth-id session-real-1 --seed 42
```

真实会话可能是 fork/seeded：脚本会保留 `isSeeded` 与 inherited cut，并在
`service.create(..., { inheritedEventCount })` 时使用真实切点。合成只用于内存/字节
分布校准，不保证 surface/渲染语义；统计与报告不输出对话文本。短枚举/ID/版本/
`policyKey`/`mode` 等结构字符串会保留以通过格式校验，长正文与 `content`/
`text`/`command` 等字段替换为等长伪文本。

### 中值行为 profile（类真合成）

```sh
# 汇总一批 session-stats JSON 的分布中值
node tools/runtime-probe/corpus-stats.mjs --stats-dir "$RT/real-sample/stats"

# 按 real-profile.json 的中值参数生成 230 turn 类真会话
node --max-old-space-size=8192 tools/runtime-probe/make-realistic.mjs \
  --home "$RT/realmed/home" --id session-realmed-1 --turns 230 --seed 42
```

`real-profile.json` 来自 16 个真实会话 / 103,184 事件的中值：JSON 2,116 B/事件、
字符串 53/事件、tool result p50 1,038、events/turn 大样本 112–198。生成器保留
tool 调用配对、assistant stream 片段、请求头 tool schema 与长尾大小分布；
不是复制某一个真实会话。校准结果见 MEASUREMENTS §2.4.7。

## 响应腿编码基准

```sh
node tools/runtime-probe/bench-encode.mjs \
  --home "$RT/home" --agents "$RT/agents" --port 3300 --session session-probe-long
```

按 `stream-server` 的真实帧形状（字符串 `streamId`、完整 `SessionWireHeader`）量
`JSON.stringify` + `deflate(level 1)` + `inflate`，输出 UTF-8 字节。它只覆盖
「服务端产出之后」的编码段；写队列等待与网络要配合 `stats.render.sends` 与客户端
`event.timeStamp` 才有完整链路（见 RENDER-ANALYSIS §6）。

## 关键约束

- **不碰 `~/.dsh`**：home 与 agents home 都指向 `$RT`。
- **不发 LLM 请求**：profile 关掉 `session-title-llm`；只用
  `list`/`events`/`projections`/`rename`/`fork` 这些不触发模型调用的端点。
- **端口必须空闲**：dsh 不重试也不自动换端口，占用时整个启动失败。`startDsh`
  会先探测并在 `stop()` 里用 `taskkill /T /F` 收掉子进程树（Windows 上
  `child.kill('SIGTERM')` 不会让 node 退出）。
- **RSS 用异步采样**：同步 `execFileSync` 会堵住探测器自己的事件循环，导致正在
  await 的 RPC promise 无法推进（实测踩过）。
- **环境变量名不能写字符串字面量**：home 覆盖变量名由码点构造
  （`server.mjs` 的 `HOME_ENV`），因为本机文本处理链会改写 `DSH_` 前缀的字面量。

## 观测面

| 来源 | 能给什么 | 不能给什么 |
|---|---|---|
| `stats.get` | 补丁状态、`memoryBudget` / `backfill` 计数、`stats.render` | 冷折叠耗时、materialize 帧数与耗时、堆用量 |
| `stats.patches` | 补丁是否装上 | **是否被真实链路调用** |
| 外部墙钟 | RPC 端到端 | 纯折叠成本（含序列化/网络） |
| pinger | 事件循环阻塞的**代理**指标 | 真实峰值（受采样间隔限制） |
| `WorkingSetSize` | 进程总内存 | V8 heapUsed（含映射文件与未回收页） |
| zstd 帧计数 | 分片是否发生 | 分片的收益 |

## 已知会踩的坑

- `session/list` 的参数名是 `_request` 而不是 `request`（descriptor 用了定义名）；
  传错会得到 `args fields do not match the descriptor`。
- `chunkedMaterialize` / `renderTiming` / `memoryBudgetBytes` / fast fold 开关只在
  install 时读一次配置，运行期 `config.set` 改不动（返回 `restartRequired`）→ 用
  `DSH_PERF_*` 环境变量在启动时定值或重启。
- 合成会话的事件类型必须来自 `KNOWN_SESSION_EVENT_TYPES`，`request/header` 不能带
  空的 `tools` / `adapterDefaults`，`tool/call` 必须先在同一个 header 里声明工具
  生命周期。`make-session.mjs` 已按这些约束构造（纯文本 turn，无工具调用）。
- 高重复度填充文本会被 zstd 压到 0.5% 以下，测不出真实量级；`make-session.mjs`
  用伪随机文本，24 万事件约 18 MB。
