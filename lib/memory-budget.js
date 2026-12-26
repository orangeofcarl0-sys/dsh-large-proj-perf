// 事件缓存按**字节**限容（sessionQuery observation cache + coldLogMemo）
//
// ## 为什么
//
// dsh 的事件缓存按「会话条数」限容（ObservationCache 5 条、coldLogMemo 2 条），
// 没有一处按字节。一份 91k 事件 / 4 KB 消息的会话在堆里约 115 MB；5 份就是
// 约 575 MB。上游只看条数，5 个大会话与 5 个小会话一视同仁。
//
// ## 做什么
//
// 给两处缓存加一个**字节预算**：超过预算时从最旧的、未被 pin 的条目开始淘汰，
// 直到回到预算内。条数上限保持原样（两者取先触发者）。字节估算由
// lib/event-bytes.js 做内容采样（小消息会话 400 B/事件下限，4 KB 消息会话按
// JSON 采样放大）。
//
// ## 为什么这样安全
//
// - 只删**未被 pin**（`refs === 0`）的条目，与上游 `evictPastCapacity` 同一判据；
// - **保护刚插入的条目**：单条就超预算时保留它并计 overBudget，避免 store 后
//   立刻淘汰、每次打开都重新解码的抖动；
// - 缓存 miss 的后果只是下次重新解码 + 折叠（冷读路径），不丢数据、不改语义；
// - observation cache 与 coldLogMemo 两个目标独立安装：一处服务形状不符不会
//   连带关掉另一处。
//
// 方法替换统一走 lib/patch-target.js 的 wrapMethod（还原时按 hadOwn 写回或
// delete，避免在实例上留下遮蔽原型的自有属性）。

import { BYTES_PER_EVENT } from './constants.js'
import { estimateEntryBytes } from './event-bytes.js'
import { wrapMethod } from './patch-target.js'

export function installMemoryBudget(deps) {
  const { ctx, config, stats, log, logErr, safeGet, disposers, setPatchStatus } = deps
  const budget = config.memoryBudgetBytes
  if (!budget || budget <= 0) {
    setPatchStatus('memoryBudget', 'off')
    return
  }

  // ---- 目标发现（分别探测，互不 early-return）----
  const query = safeGet(ctx, 'sessionQuery')
  const reader = query?._observations
  const hasReader = reader !== undefined && reader !== null && reader.cache instanceof Map
  const persistence = safeGet(ctx, 'sessionPersistence')
  const memo = persistence?.coldLogMemo
  const memoMap = memo instanceof Map ? memo : null
  const persistenceProto = persistence !== undefined && persistence !== null ? Object.getPrototypeOf(persistence) : null
  const canMemo = memoMap !== null && persistenceProto !== null && typeof persistenceProto.decodeStoredLog === 'function'

  stats.memoryBudget = {
    budgetBytes: budget,
    cachedEntries: 0, cachedEvents: 0, estimatedBytes: 0,
    memoEntries: 0, memoBytes: 0,
  }

  // 唯一快照入口：observation cache + coldLogMemo 都汇总到 stats.memoryBudget。
  const refreshStats = () => {
    let entries = 0
    let events = 0
    let bytes = 0
    if (hasReader) {
      for (const entry of reader.cache.values()) {
        entries += 1
        events += entry?.events?.length ?? 0
        bytes += estimateEntryBytes(entry)
      }
    }
    stats.memoryBudget.cachedEntries = entries
    stats.memoryBudget.cachedEvents = events
    stats.memoryBudget.estimatedBytes = bytes

    if (memoMap instanceof Map) {
      stats.memoryBudget.memoEntries = memoMap.size
      let memoBytes = 0
      for (const value of memoMap.values()) memoBytes += estimateEntryBytes(value)
      stats.memoryBudget.memoBytes = memoBytes
    } else {
      stats.memoryBudget.memoEntries = 0
      stats.memoryBudget.memoBytes = 0
    }
  }

  let observationInstalled = false
  let memoInstalled = false

  // ---- 目标 1：sessionQuery prepared 事件缓存 ----
  if (hasReader) {
    const enforceBudget = (keepId) => {
      if (reader.cache.size === 0) return
      let total = 0
      for (const entry of reader.cache.values()) total += estimateEntryBytes(entry)
      if (total <= budget) return

      for (const [id, candidate] of [...reader.cache]) {
        if (total <= budget) break
        if (id === keepId) continue
        // 与上游 `candidate === keep` 同义的保守判据：条目没有 `refs` 字段时按
        // 「已 pin」处理。原先写 `candidate?.refs > 0`，`undefined > 0` 恒为 false，
        // 缺字段的条目一律不跳过 → 正是这条 continue 想保护的对象被删掉（issue #2）。
        if (!Number.isFinite(candidate?.refs) || candidate.refs > 0) continue
        const freed = estimateEntryBytes(candidate)
        reader.cache.delete(id)
        total -= freed
        stats.memoryBudgetTrimmed += 1
        stats.memoryBudgetFreedBytes += freed
      }
      if (total > budget) {
        // 全部被 pin（或只剩刚插入的条目）时允许暂时超预算，lease 释放后再试。
        stats.memoryBudgetOverBudget += 1
      }
    }

    // 上游 store 内部会调用 evictPastCapacity（已被下面的包装接管）；用
    // evictRan 标记避免同一次 store 重复检查、重复累加 overBudget。
    let evictRan = false
    const storeResult = wrapMethod(reader, 'store', (originalStore) => function (sessionId, entry) {
      evictRan = false
      const result = originalStore.call(this, sessionId, entry)
      if (!evictRan) {
        try { enforceBudget(sessionId) } catch (error) {
          logErr(`memory budget check failed: ${String(error?.message ?? error)}`)
        }
      }
      try { refreshStats() } catch { /* 观测失败不影响主流程 */ }
      return result
    }, disposers)

    const evictResult = wrapMethod(reader, 'evictPastCapacity', (originalEvict) => function (keep) {
      evictRan = true
      const result = originalEvict.call(this, keep)
      const keepId = keep?.session?.header?.id
        ?? (keep === void 0 ? void 0 : [...this.cache].find(([, value]) => value === keep)?.[0])
      try { enforceBudget(keepId) } catch (error) {
        logErr(`memory budget release check failed: ${String(error?.message ?? error)}`)
      }
      try { refreshStats() } catch { /* 观测失败不影响主流程 */ }
      return result
    }, disposers)

    observationInstalled = storeResult.installed || evictResult.installed
    if (!observationInstalled) log('memory budget: observation cache store/evictPastCapacity unwrap failed')
  } else {
    log('memory budget: observation cache unavailable (sessionQuery._observations.cache); observation target skipped')
  }

  // ---- 目标 2：jsonl 持久化的 coldLogMemo ----
  // 挂在 `decodeStoredLog`（原型方法）上——`memoizeStoredLog` 由它内部调用。
  if (canMemo) {
    const result = wrapMethod(persistenceProto, 'decodeStoredLog', (originalDecode) => async function (...args) {
      const decoded = await originalDecode.apply(this, args)
      try {
        const cache = this.coldLogMemo
        if (cache instanceof Map && cache.size > 0) {
          let total = 0
          for (const value of cache.values()) total += estimateEntryBytes(value)
          // 至少保留最新一条（Map 插入序最后一条；上游 memoizeStoredLog 用
          // delete+set 提升 MRU）。删空会让紧接着的 read 立刻重新解码。
          const entries = [...cache]
          for (let i = 0; i < entries.length - 1 && total > budget; i++) {
            const [id, value] = entries[i]
            const freed = estimateEntryBytes(value)
            cache.delete(id)
            total -= freed
            stats.memoryBudgetTrimmed += 1
            stats.memoryBudgetFreedBytes += freed
          }
          if (total > budget) stats.memoryBudgetOverBudget += 1
        }
        refreshStats()
      } catch (error) {
        logErr(`memory budget memo trim failed: ${String(error?.message ?? error)}`)
      }
      return decoded
    }, disposers)
    memoInstalled = result.installed
    if (!memoInstalled) log('memory budget: coldLogMemo decodeStoredLog unwrap failed')
  } else {
    log('memory budget: coldLogMemo unavailable (sessionPersistence.coldLogMemo/decodeStoredLog); memo target skipped')
  }

  if (!observationInstalled && !memoInstalled) {
    setPatchStatus('memoryBudget', 'inactive')
    logErr('memory budget: no cache target could be installed')
    return
  }
  setPatchStatus('memoryBudget', 'active')
  log(`memory budget installed (${(budget / 1048576).toFixed(0)} MB, content-aware, floor ${BYTES_PER_EVENT} B/event; observation=${observationInstalled ? 'on' : 'off'}, memo=${memoInstalled ? 'on' : 'off'})`)
  refreshStats()
}
