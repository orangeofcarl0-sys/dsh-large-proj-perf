# 兼容性与插件规范

> **验证边界**：本文的当前基准是 **dsh 0.4.0-alpha.1**（插件作用点与 0.3.0-alpha.1 /
> rc.1 / rc.2 / rc.3 / rc.5 一致）。2.0 起支持 dsh 0.3 与 0.4；1.x 对 0.2.2 的适配记录保留在历史 CHANGELOG 中。

本文面向维护者：记录 0.3/0.4 的作用点、版本语义与插件清单规范。

## 版本语义

| 概念 | 位置 | 含义 |
|---|---|---|
| **声明范围（允许）** | `package.json` 的 `engines.dsh` | `>=0.3.0-alpha.1 <0.5.0-0`。dsh 的加载门禁只读这一项（按 `includePrerelease` 判定，0.4.0-alpha.1 在范围内） |
| **实测验证过** | `lib/runtime.js` 的 `KNOWN_DSH_VERSIONS` | 逐个版本跑过全量测试的清单；不在其中会启动 WARNING |
| **门禁拒绝** | 同上 `engines.dsh` | 超出声明范围 → 日志 `skipping profile bundle`，插件不加载 |

两者必须相容：`KNOWN_DSH_VERSIONS` 中的每个版本都必须落在 `engines.dsh` 内。
`tests/verify_compat.mjs` 有断言锁住这条，并要求两处清单逐项相同。

升级 dsh 到新的 0.3.x / 0.4.x 时先跑 `verify_compat` 与 `npm test`；跨到 0.5.x 时门禁会
拒绝——需要新版本插件并重新验证作用点。

## 0.3 / 0.4：Session/data 分层

| 0.2.x（1.x 历史） | 0.3.x / 0.4.x（2.0 当前） |
|---|---|
| `dsh-session` 导出 `Session` / `SessionStore` | `Session` / `SessionStore` 在 `dsh-session-store`；`dsh-session` 保留类型、日志校验与 `buildForkSeed` |
| `SessionStore.fork(source, boundary, childId)`（同步） | `SessionData.fork(childId, options)`（异步，数据层）；`SessionStore` 只负责 `prepare` / `enter` / `announce` |
| projection fold 由 `sessionProjections.registrations` 的 `def.apply` 驱动 | fold 由 `sessionData.states`（`SessionStateRegistry`）驱动；定义在 `states.entries`，用 `entry.def.apply` |
| 投影缓存 `hydratePrepared`，冷读无回写 | 自动 write-behind：session 创建 / `turn/end` / disposal 三个 mandatory checkpoint；冷读由 `checkpointRowsFor` 供给 |
| `SessionStore.fork` 是零拷贝 fork 的挂载点 | 挂载点消失；新数据层 fork 复用已冻结前缀（插件能力已删除） |
| `turnOutline` 的 O(n²) `def.apply` | 仍是 O(n²)，但 fold 入口改为 `states.buildCell` |
| 事件缓存按条数限容 | 插件在观察缓存与 `coldLogMemo` 上补字节预算 |

**0.4.0-alpha.1 的相对变化（2026-12-24 复核）**：仍延续 0.3 的 Session/data 分层。
cordis 升级到 4.2.2-alpha.3（associated service key 改用 `:`，旧 `.` 暂时静默归一化；
`ctx.on/once` 第三参数改为 EventOptions 对象，不再接受布尔简写），schemastery
3.20.2-alpha.3 源码不变。`dsh-session` 新增 `environment/change` 与退役 workflow
事件类型；fork 改为从父会话已存前缀读取（`parentSource.continuation`）并支持取消 /
删除预留；`sessionProjections.snapshot` 标为 deprecated（仍委托 `getProjections`）；
`dsh-base` / `dsh-web-app` 增加 auxiliary-model、session-environment、
ui-code-viewer 等行，启动必需项增加 `credentials`。插件作用点（`states.buildCell`、
`sessionQuery._observations`、jsonl `encodeMaterialization` / `decodeStoredLog` /
`coldLogMemo`、projection `getProjections`、settings `describe/update`、chat flow
DOM）在 0.4.0-alpha.1 均保持不变；差异与验证范围见 CHANGELOG 的 0.4.0-alpha.1 复核条目。

### 插件作用链路矩阵（2.0）

| 能力 | 0.3/0.4 状态 | 处理 |
|---|---|---|
| `fastTurnOutline` / `fastMessageFeedback` / `fastTitleInput` | active | 单个 `buildCell` 分发器；只替换冷读构建，live `def.apply` 保持上游（避免破坏 `Object.is` 视图门控）。等价探针失败只禁用对应 key |
| `memoryBudget` | active | `sessionQuery._observations.cache` + `coldLogMemo`；`wrapMethod` 包装，dispose 还原/删除自有属性 |
| `chunkedMaterialize` | active | `encodeMaterialization(meta, inheritedEventCount, events)`；头帧复用原方法 |
| `renderTiming` / `historyBudget` | 默认关 | controller 分页 / `sessionProjections.getProjections` 入口（`snapshot` 仅作缺少 `getProjections` 时的回退） |
| `clientContainment` | active | 上游行 wrapper 仍无 `content-visibility`；配置确认后才安装 |
| `backfillOnBoot` | 默认关 | 通过 `sessionData.states.entries` 折叠磁盘冷日志 → `cache.put`；sessions 根经 app-boot 的 `dshHomePath('sessions')` 解析 |
| 配置 | `Config` schema + `SettingsForms` | 字段全部 `.volatile()`；`config.set` 通过 `settings.update(entryId, patch)` 持久化，失败显式返回 |
| 已移除 | 2.0 破坏性 | 零拷贝 fork、冷读回写、`turnOutline.index/previews` 实验 API、`debugAgentHandles` 分析探针、0.2 legacy 协议分支 |

### 数据与测试

- `SESSION_FORMAT_VERSION` 为 v4；`dsh-session-persistence-*` 有 v0→v1→v2→v3→v4
  迁移链。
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
- 真实 0.3/0.4 JSONL materialize（60k 事件）：原生 2 帧 → 分片 3 帧，逐帧解压字节完全
  一致。
- 测试：`verify_compat` 只读 0.3/0.4 上游源码；`e2e_dsh030` 用真实
  SessionDataService / SessionProjectionRegistry / 三个真实 projection 插件 /
  SessionQueryEngine / jsonl 后端验证行为与生效性（fast fold 对真实上游的耗时
  断言、观测缓存与 `coldLogMemo` 被字节预算真实裁剪、分片帧数、backfill 写入
  真实 cache 行）；运行器把 SKIP 单独统计，不计作 PASS。

## 插件清单规范

- `engines.node >= 22.15.0`（`node:zlib` zstd 接口）。
- `engines.dsh >=0.3.0-alpha.1 <0.5.0-0`；`peerDependencies` 的 dsh 范围与之一致。
- `@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 是宿主运行期提供的共享包，放
  `peerDependencies`（`cordis ^4.1.0 || ^4.2.2-alpha.3`——覆盖 0.3 的 4.2.x 稳定版
  与 0.4 的 4.2.2-alpha.3；`schemastery ^3.20.0-alpha.4 || ^3.20.2-alpha.3`，并标
  `peerDependenciesMeta.optional`、在 `devDependencies` 镜像供独立测试；`||` 的
  第二段必须带与宿主同 tuple 的预发布号，严格 semver 才接受 `-alpha` 版本）。
  **不要写进 `dependencies`**：dsh profile 用 pnpm hoisted 链接器安装，依赖里的
  `@deepseek-ai/*` 会在 profile 根生成物理副本（连带传递依赖 `@deepseek-ai/cosmokit`），
  解析序上比宿主自带副本更近，遮蔽宿主版本（`undo_doctor` 报 shadow）；peer 位置由
  dsh 的 runtime resolution 指向宿主副本，linked checkout 同样生效。
- `dsh.bundle.patch` 指向 `./cordis.patch.yml`；`dsh.client.platform = "web"`；
  `exports["./client"]` 指向 `lib/client.js`（文件缺失会导致 clientModules 启动失败）。
- `locale/en.json` / `locale/zh.json` 是双语展示元数据，`tests/verify_docs.mjs`
  检查两者结构对齐与描述非空；`tests/verify_compat.mjs` 检查宿主的
  `readPluginMeta` 可解析。
