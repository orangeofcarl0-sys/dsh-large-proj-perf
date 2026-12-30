// dsh-large-proj-perf — 配置：默认值、下限钳制、宿主配置桥接
//
// 支持范围是 dsh 0.3 / 0.4：宿主通过 Cordis 的插件 Config schema 读取配置，
// settings 服务（SettingsForms）用 `.volatile()` 字段生成表单并持久化到
// profile。旧的 register/get API 在 0.3 起已不存在，不再使用。

import { DEFAULT_MEMORY_BUDGET_BYTES } from './constants.js'

export const NS = 'dsh-large-proj-perf'

export const DEFAULT_CONFIG = {
  // ---- 分片遍历的通用参数（backfill 与分片 materialize 共用）----
  chunkSize: 5000,      // 每片处理的事件数（片间让出事件循环）
  chunkYieldMs: 0,      // 让出方式：0=setImmediate；>0 则 setTimeout 该毫秒数
  keepRecent: 50,       // 内存保留的最近统计记录数
  // ---- 冷会话缓存补行（默认关）----
  // 解码按 zstd frame 逐帧异步、帧间让出；折叠按 chunkSize 让出。仍是「读全量
  // 日志 + 折全部单元」的重活，默认关闭，需要时经 config.set 打开。
  backfillOnBoot: false,
  backfillMaxSessions: 8,
  backfillMinBytes: 1048576,
  backfillMaxBytes: 33554432,
  // ---- 分片 materialize ----
  chunkedMaterialize: true,    // fork 子会话落盘分片序列化，消除 500MB 单字符串/OOM
  materializeChunkEvents: 50000, // 每帧的事件数
  // ---- 内存治理 ----
  // dsh 的事件缓存全部按「会话条数」限容（ObservationCache 5 条、coldLogMemo
  // 2 条），没有一处按字节。实测一份 24 万事件树占 87.7 MB，连开 6 个 18 MB
  // 会话 RSS 涨 821 MB。这里给它们加一个字节预算，超出时淘汰最旧的未 pin 条目。
  // 0 = 关闭。默认 512 MiB。估算按内容采样（见 lib/event-bytes.js）：
  // 小消息会话仍按 400 B/事件下限，4 KB 消息会话按 JSON 采样放大。
  memoryBudgetBytes: DEFAULT_MEMORY_BUDGET_BYTES,
  heapWarnBytes: 6442450944,   // heap 上限低于此值（6GB）打警告，提示 --max-old-space-size
  // ---- 折叠加速（dsh 0.3 sessionData.states.buildCell 冷读路径）----
  // turnOutline：上游每次 turn 都整数组复制，O(n²) -> O(n)。
  fastTurnOutline: true,
  // messageFeedback：上游对每条 assistant/message 做 targets.includes() +
  // 整数组复制，O(n²) -> Set + push；其余事件委托上游。
  fastMessageFeedback: true,
  // titleInput：第一条 eligible 消息后不再拼接全文/跑 5 组正则，逐 block 找
  // 非空白字符；含控制/ESC/方向字符的消息回退上游。
  fastTitleInput: true,
  // ---- 渲染链路（浏览器侧）----
  // 打开会话时，服务端只发一个「消息对齐的窗口」，之后解析/组装/挂载全在浏览器。
  // renderTiming：开启服务端分页/投影计时与浏览器样本采集（诊断模式）。
  // 关闭时 render-timing.js 完全不安装，零开销。
  renderTiming: false,
  // clientContainment：长转录（>80 行）给第 30 行之后的离屏行加
  // content-visibility:auto，削减布局与绘制（2026-12-14 0.3.0-rc.1 复测：
  // 同 1,000 行批量翻页阻塞 1,589 -> 705 ms）。
  clientContainment: true,
  // clientIntrinsicHeightPx：content-visibility:auto 离屏行的初始/回退估算行高
  // （px，CSS contain-intrinsic-size: auto var(--dsh-perf-row-estimate, <n>px)；
  // 实际渲染过的行会记住真实高度）。默认 120。富 markdown 会话可调高，
  // 纯短行会话可调低；浏览器页面启动时读取，改完刷新页面。
  clientIntrinsicHeightPx: 120,
  // clientAutoIntrinsicHeight：true 时在首屏两次 rAF 后采样前 30 个未跳过行的
  // 平均实际高度，写入 flow 的 --dsh-perf-row-estimate，覆盖上述固定估算；
  // 采样不足（<6 行）或超范围时回退到 clientIntrinsicHeightPx。false 时始终
  // 固定使用 clientIntrinsicHeightPx。浏览器页面启动时读取，改完刷新页面。
  clientAutoIntrinsicHeight: true,
  // maxInitialMessages：首屏窗口的消息上限（客户端自己请求 500）。0 = 不限制。
  maxInitialMessages: 0,
  // maxPageBytes：单页的估算字节上限（JSON 文本长度）。0 = 不限制。
  maxPageBytes: 0,
  // ---- 调试观测面（默认关）----
  // debugApi 打开后额外的只读观测端点：debug.sessions / debug.heap /
  // debug.projectionCache。默认关。
  debugApi: false,
}

// 数值配置下限：settings / config.set 两条入口都过这道闸。
// materializeChunkEvents<=0 会让分片循环永不前进；chunkSize<=0 会让分片循环空转。
export const CONFIG_MIN = {
  chunkSize: 1,
  clientIntrinsicHeightPx: 16,
  chunkYieldMs: 0,
  keepRecent: 0,
  backfillMaxSessions: 0,
  backfillMinBytes: 0,
  backfillMaxBytes: 0,
  materializeChunkEvents: 1000,
  memoryBudgetBytes: 0,
  heapWarnBytes: 0,
}

// 安装时只读一次的键（改后需重启进程；见 docs/ARCHITECTURE.md 与 README）。
export const INSTALL_TIME_KEYS = Object.freeze([
  'fastTurnOutline',
  'fastMessageFeedback',
  'fastTitleInput',
  'chunkedMaterialize',
  'memoryBudgetBytes',
  'renderTiming',
  'maxInitialMessages',
  'maxPageBytes',
  'heapWarnBytes',
])

// 浏览器页面启动时读取一次的键（改后需刷新页面）。
export const CLIENT_RELOAD_KEYS = Object.freeze(['clientContainment', 'clientIntrinsicHeightPx', 'clientAutoIntrinsicHeight'])

const unwrapValue = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function'
  ? value.get()
  : value)

export function createConfig(pluginConfig) {
  const config = { ...DEFAULT_CONFIG }

  // 配置唯一写入口：未知键忽略、类型不符忽略、数值做下限钳制（拒绝 NaN/Infinity）。
  const setConfigValue = (key, value) => {
    if (!(key in DEFAULT_CONFIG)) return
    if (typeof value !== typeof DEFAULT_CONFIG[key]) return
    const min = CONFIG_MIN[key]
    if (min !== void 0) {
      if (!Number.isFinite(value)) return
      value = Math.max(value, min)
    }
    config[key] = value
  }

  // 宿主（Cordis）解析后的插件配置：volatile 字段是带 .get() 的引用对象，
  // 普通字段是原始值。先把它们灌进可变的本地 config。
  if (pluginConfig !== null && typeof pluginConfig === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (!(key in pluginConfig)) continue
      const raw = unwrapValue(pluginConfig[key])
      if (raw !== void 0) setConfigValue(key, raw)
    }
  }

  // 启动期环境变量覆盖：仅用于离线测量与排障（优先级最高：宿主 schema 会给
  // 未配置键填默认值，不能让默认值盖掉显式的 DSH_PERF_* 覆盖）。
  // 变量名统一前缀 DSH_PERF_，值按 DEFAULT_CONFIG 的类型解析；非法值忽略。
  const env = globalThis.process?.env ?? {}
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const raw = env[`DSH_PERF_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`]
    if (raw === undefined || raw === '') continue
    const def = DEFAULT_CONFIG[key]
    if (typeof def === 'boolean') {
      if (raw === '1' || raw === 'true') setConfigValue(key, true)
      else if (raw === '0' || raw === 'false') setConfigValue(key, false)
    } else if (typeof def === 'number') {
      const n = Number(raw)
      if (Number.isFinite(n)) setConfigValue(key, n)
    }
  }

  return { config, setConfigValue }
}

// schemastery 由宿主运行期经 peer 解析提供（不能写进 dependencies，否则 profile
// 会装出副本遮蔽宿主）：顶层 await 加载，缺失时 Config 为 undefined（宿主不会
// 生成 Settings 表单，但 config.set / 环境变量仍然有效）。
let schemaLib = null
try { schemaLib = (await import('@deepseek-ai/schemastery')).default ?? null } catch { schemaLib = null }

const buildSchema = (z) => z.object(Object.fromEntries(Object.entries(DEFAULT_CONFIG).map(([key, def]) => {
  const base = typeof def === 'boolean' ? z.boolean().default(def) : z.number().default(def)
  return [key, base.volatile()]
})))

// Cordis 插件静态 Config：SettingsForms 通过 `entry.fiber.runtime.Config` 读取它，
// 只有 `.volatile()` 字段会进入 Settings 卡片（且可热更新引用）。
export const Config = schemaLib === null ? undefined : buildSchema(schemaLib)

/**
 * dsh 0.3 SettingsForms 桥接。
 *
 * - 监听 `loader/volatile-update`：Settings 卡片改动 volatile 字段后，把新值
 *   同步进本地 `config`（安装期键会额外提示需要重启）。
 * - `persist(patch)`：通过 `settings.describe()` 找到本插件 entry 的 ns，
 *   调用 `settings.update(ns, patch)` 持久化；失败时返回原因，绝不静默吞掉。
 *
 * @returns `{ persist(patch): Promise<{persisted: boolean, ns?: string, reason?: string}> }`
 */
export function installSettingsBridge(ctx, config, setConfigValue, pluginConfig, { log, logErr }, disposers) {
  const applyPluginConfig = () => {
    if (pluginConfig === null || typeof pluginConfig !== 'object') return []
    const changed = []
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (!(key in pluginConfig)) continue
      const raw = unwrapValue(pluginConfig[key])
      if (raw === void 0) continue
      const before = config[key]
      setConfigValue(key, raw)
      if (config[key] !== before) changed.push(key)
    }
    return changed
  }

  if (typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('loader/volatile-update', () => {
        const changed = applyPluginConfig()
        if (changed.length === 0) return
        const restart = changed.filter((key) => INSTALL_TIME_KEYS.includes(key))
        if (restart.length > 0) log(`config changed at runtime via Settings: ${restart.join(', ')} (requires restart to take effect)`)
      })
      if (typeof off === 'function') disposers.push(off)
    } catch (error) {
      logErr('settings volatile listener failed:', String(error?.message ?? error))
    }
  }

  const resolveEntryNs = async (settings, patchKeys) => {
    const fiberEntryId = ctx?.fiber?.entry?.options?.id
      ?? ctx?.fiber?.entry?.id
      ?? ctx?.fiber?.id
    if (typeof settings.describe === 'function') {
      let rows
      try { rows = await settings.describe() } catch (error) {
        return { ns: null, reason: `settings.describe failed: ${String(error?.message ?? error)}` }
      }
      if (Array.isArray(rows)) {
        if (typeof fiberEntryId === 'string' && fiberEntryId !== '') {
          const matched = rows.find((row) => row?.ns === fiberEntryId)
          if (matched !== void 0) return { ns: matched.ns }
        }
        const keys = patchKeys.length > 0 ? patchKeys : Object.keys(DEFAULT_CONFIG)
        const candidates = rows.filter((row) => {
          const dict = row?.schema?.dict
          return dict !== null && typeof dict === 'object' && keys.every((key) => key in dict)
        })
        if (candidates.length === 1) return { ns: candidates[0].ns }
        if (typeof fiberEntryId === 'string' && fiberEntryId !== '') {
          return { ns: null, reason: `settings form not found for plugin entry "${fiberEntryId}"` }
        }
        return { ns: null, reason: 'settings form not found (no matching entry)' }
      }
    }
    if (typeof fiberEntryId === 'string' && fiberEntryId !== '') return { ns: fiberEntryId }
    return { ns: null, reason: 'settings entry id is unavailable' }
  }

  const persist = async (patch) => {
    if (patch === null || typeof patch !== 'object' || Object.keys(patch).length === 0) {
      return { persisted: false, reason: 'nothing to persist' }
    }
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
    if (settings === void 0 || settings === null) {
      return { persisted: false, reason: 'settings service unavailable' }
    }
    if (typeof settings.update !== 'function') {
      return { persisted: false, reason: 'settings.update unavailable' }
    }
    const resolved = await resolveEntryNs(settings, Object.keys(patch))
    if (resolved.ns === null) return { persisted: false, reason: resolved.reason }
    try {
      await settings.update(resolved.ns, patch)
      return { persisted: true, ns: resolved.ns }
    } catch (error) {
      return { persisted: false, ns: resolved.ns, reason: String(error?.message ?? error) }
    }
  }

  return { persist, syncFromPluginConfig: applyPluginConfig }
}
