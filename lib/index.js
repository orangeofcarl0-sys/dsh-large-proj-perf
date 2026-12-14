// dsh-large-proj-perf — host half（编排层）
//
// DSH 大会话性能插件（dsh 0.3）：消除投影冷读、历史加载、落盘对超大会话的
// 事件循环阻塞与内存膨胀。实测数据见 docs/MEASUREMENTS.md 与
// docs/RENDER-ANALYSIS.md。
//
// 当前能力：
//   turnOutline / messageFeedback / titleInput 冷读 fold 加速（统一 buildCell 分发器）
//   事件缓存字节预算
//   分片 materialize
//   历史窗口预算（默认关）
//   渲染耗时诊断（默认关）
//   冷会话补行（默认关）
//   V8 heap 上限告警
//
// 安全性：所有补丁带源码特征校验或运行时等价探针（不符自动跳过并告警，绝不盲补）；
// 三层回退（能力探测 / try-catch / 配置开关）；dispose 完整还原。
//
// 本文件只做装配与生命周期；各能力实现见 lib/ 下的模块。

import { getHeapStatistics } from 'node:v8'

import { createDeps, createRuntime } from './context.js'
import { KNOWN_DSH_VERSIONS, makeLogger, probeDshVersion, safeGet, sessionLogOffset } from './runtime.js'
import { makeYieldLoop } from './yield.js'
import { Config, createConfig, installSettingsBridge } from './config.js'
import { makeCacheIdentity } from './cache-identity.js'
import { createStats } from './stats.js'
import { install as installChunkedMaterialize } from './patches/chunked-materialize.js'
import { createBackfill } from './backfill.js'
import { installFastFolds } from './fast-folds.js'
import { installMemoryBudget } from './memory-budget.js'
import { installRenderTiming } from './render-timing.js'
import { installHistoryBudget } from './history-budget.js'
import { installApi } from './api.js'

export { Config }

export const name = 'dsh-large-proj-perf'
export const inject = ['sessions']

export function apply(ctx, pluginConfig) {
  let disposed = false
  const disposers = []
  const { config, setConfigValue } = createConfig(pluginConfig)
  const stats = createStats()
  const { log, logErr } = makeLogger(ctx)
  const setPatchStatus = (name, status) => { stats.patches[name] = status }
  const settingsBridge = installSettingsBridge(
    ctx, config, setConfigValue, pluginConfig, { log, logErr }, disposers,
  )

  // 装配上下文：`deps` 是构造时全部就绪的只读依赖（各模块拿它）；
  // `runtime` 是晚绑定槽（只有 api.js 需要，且在**调用时**取值）。
  // 详见 context.js 里记录的晚绑定 bug。
  const deps = createDeps({
    ctx, config, stats, log, logErr, disposers,
    safeGet, sessionLogOffset,
    cacheIdentityOf: makeCacheIdentity(sessionLogOffset),
    yieldLoop: makeYieldLoop(config),
    setConfigValue, setPatchStatus,
    isDisposed: () => disposed,
    settingsBridge,
  })
  const runtime = createRuntime()

  // 版本探针：启动即探测 dsh 版本。列表内 → 确认日志；列表外 → 告警提示
  // 跑 verify_compat（补丁特征校验会自动跳过优化，但会静默失效）。
  const dshVersion = probeDshVersion()
  stats.dshVersion = dshVersion ?? null
  if (dshVersion === void 0) {
    log('dsh version: unknown (probe failed; patches rely on source-signature checks)')
  } else if (KNOWN_DSH_VERSIONS.includes(dshVersion)) {
    log(`dsh version: ${dshVersion} (verified)`)
  } else {
    logErr(`dsh version: ${dshVersion} NOT in verified list (${KNOWN_DSH_VERSIONS.join('/')}); run tests/verify_compat.mjs and check startup logs for signature mismatch`)
  }

  // heap 上限检测：--max-old-space-size 是 V8 启动期参数，进程内无法改；低于
  // 阈值时告警，引导用 scripts/start-dsh.ps1（内置 8192MB）或加参数重启。
  try {
    const limit = getHeapStatistics().heap_size_limit
    if (limit > 0 && limit < config.heapWarnBytes) {
      log(`WARNING: V8 heap limit is ${(limit / 1048576).toFixed(0)}MB (< ${(config.heapWarnBytes / 1048576).toFixed(0)}MB). Large sessions may OOM. Restart with: node --max-old-space-size=8192 .../bin.js web`)
    } else if (limit > 0) {
      log(`V8 heap limit: ${(limit / 1048576).toFixed(0)}MB (ok)`)
    }
  } catch { /* 忽略 */ }

  // ---------- 补丁安装 ----------
  // sessionPersistence / webServer / 各投影服务都是懒装配：已就绪直接装，
  // 未就绪经 ctx.inject 等就绪后再装。所有回调在插件已 dispose 后直接忽略。
  const guard = (fn) => (...args) => {
    if (disposed) return
    return fn(...args)
  }
  const installPersistenceSide = (sub) => {
    const subDeps = withCtx(deps, sub)
    const before = disposers.length
    Promise.resolve(installChunkedMaterialize(subDeps))
      .then(() => {
        if (!disposed) return
        // 异步安装完成时插件已卸载：立刻撤销它新增的补丁。
        for (const dispose of disposers.splice(before)) {
          try { dispose() } catch (error) { logErr('async install rollback failed:', String(error?.message ?? error)) }
        }
      })
      .catch((e) => logErr(`chunked materialize install failed: ${String(e?.message ?? e)}`))
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionPersistence'], guard(installPersistenceSide))
    // api.js 拿 runtime 以便在调用时取 backfill 句柄（晚绑定）。
    ctx.inject(['webServer'], guard((sub) => installApi(withCtx(deps, sub), runtime)))
    // 三个 fast fold 走同一个 buildCell 分发器，必须只包装一次。
    ctx.inject(['sessionData'], guard((sub) => installFastFolds(withCtx(deps, sub))))
    // 内存预算：需要 sessionQuery（事件缓存）与 sessionPersistence（coldLogMemo）。
    ctx.inject(['sessionQuery', 'sessionPersistence'], guard((sub) => installMemoryBudget(withCtx(deps, sub))))
    // 渲染诊断与窗口预算：都挂在 sessionController 的分页入口上。
    // **顺序有意义**：先装计时（内层），再装预算（外层）——这样计时记录到的是
    // 截断之后的真实请求，而不是客户端原始请求。两者必须在同一个 inject
    // 回调里按序安装；拆成两个 inject 无法保证回调先后。
    ctx.inject(['sessionController', 'sessionProjections'], guard((sub) => {
      const subDeps = withCtx(deps, sub)
      installRenderTiming(subDeps)
      installHistoryBudget(subDeps)
    }))
  } else {
    installPersistenceSide(ctx)
    installApi(deps, runtime)
    installFastFolds(deps)
    installMemoryBudget(deps)
    installRenderTiming(deps)
    installHistoryBudget(deps)
  }

  // ---------- 冷会话补行（默认关）----------
  const backfill = createBackfill(deps)
  const cancelBackfill = backfill.schedule()
  disposers.push(cancelBackfill)
  // 登记到 runtime：api.js 的 config.set 在**调用时**取它（晚绑定），
  // 这样「启动 15 秒后才打开 backfillOnBoot」也能补跑一次扫描。
  runtime.backfill.set({
    backfillColdSessions: backfill.backfillColdSessions,
    isFired: backfill.isFired,
  })

  log(`installed (chunkedMaterialize=${config.chunkedMaterialize}, fastTurnOutline=${config.fastTurnOutline}, fastMessageFeedback=${config.fastMessageFeedback}, fastTitleInput=${config.fastTitleInput}, memoryBudget=${config.memoryBudgetBytes > 0 ? `${(config.memoryBudgetBytes / 1048576).toFixed(0)}MB` : 'off'})`)

  return () => {
    disposed = true
    runtime.backfill.clear()
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { logErr('dispose failed:', String(error?.message ?? error)) }
    }
    log('disposed')
  }
}

// 把一个懒装配得到的子上下文套进现有 deps，其余字段保持不变。
// 只替换 `ctx`——因为懒装配回调给的 `sub` 才能 get 到目标服务。
function withCtx(deps, sub) {
  return Object.freeze({ ...deps, ctx: sub })
}
