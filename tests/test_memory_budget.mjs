// v1.9 测试：事件缓存按字节限容（memory-budget.js）
//
// 契约要点：
//   1. 只在总估算字节超预算时淘汰，未超不动；
//   2. 只删 `refs === 0`（未被 lease 钉住）的条目；
//   3. 从最旧（Map 插入序）开始删；
//   4. 全部被 pin 时允许暂时超预算并计数，不抛错；
//   5. 预算为 0 / 服务缺失时静默 inactive，不抛；
//   6. 估算用 `events.length × BYTES_PER_EVENT`，不依赖真实堆。

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const { installMemoryBudget } = await import('../lib/memory-budget.js')
// BYTES_PER_EVENT 在 v1.10.0 移到了 constants.js（原先从 memory-budget 导出）
const { BYTES_PER_EVENT } = await import('../lib/constants.js')
const { estimateEntryBytes } = await import('../lib/event-bytes.js')

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))

function makeHarness({ eventsPerSession = 100000, cacheSessions = 5, budget = 200 * 1048576, pins = [] } = {}) {
  const stats = {
    memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0,
  }
  const cache = new Map()
  for (let i = 0; i < cacheSessions; i++) {
    const id = `session-${i}`
    cache.set(id, {
      session: { header: { id }, inheritedEventCount: 0 },
      events: new Array(eventsPerSession).fill(null),
      revision: `rev-${i}`,
      refs: pins.includes(i) ? 1 : 0,
    })
  }
  // 复刻上游的 store：delete+set 提升 MRU，然后按条数淘汰
  const reader = {
    cache,
    cacheCapacity: 5,
    store(sessionId, entry) {
      cache.delete(sessionId)
      cache.set(sessionId, entry)
      this.evictPastCapacity(entry)
    },
    evictPastCapacity(keep) {
      if (cache.size <= this.cacheCapacity) return
      for (const [id, c] of cache) {
        if (c === keep || c.refs > 0) continue
        cache.delete(id)
        if (cache.size <= this.cacheCapacity) return
      }
    },
  }

  const logs = []
  const ctx = {
    get: (n) => {
      if (n === 'sessionQuery') return { _observations: reader }
      if (n === 'sessionPersistence') return { coldLogMemo: new Map() }
      return void 0
    },
    on: () => () => {},
    sessions: { get: () => void 0, list: () => [] },
    logger: { warn() {}, info() {}, error() {} },
  }
  const pc = {
    ctx, config: { memoryBudgetBytes: budget }, stats, disposers: [],
    safeGet: (c, n) => c.get?.(n),
    log: (...a) => logs.push(a.join(' ')),
    logErr: (...a) => logs.push('ERR ' + a.join(' ')),
    setPatchStatus: (n, s) => { pc.__status = s },
  }
  return { pc, reader, cache, stats, logs, eventsPerSession }
}

// ---- 常量 ----
check('bytes-per-event is a sane estimate (300-500)', BYTES_PER_EVENT >= 300 && BYTES_PER_EVENT <= 500, String(BYTES_PER_EVENT))

// ---- 未超预算不动 ----
{
  const h = makeHarness({ eventsPerSession: 10000, cacheSessions: 5, budget: 1024 * 1048576 })
  installMemoryBudget(h.pc, h.pc.ctx)
  check('install: active', h.pc.__status === 'active')
  const before = h.cache.size
  // 触发一次 store 让它检查
  h.reader.store('session-0', h.cache.get('session-0'))
  check('under budget: nothing evicted', h.cache.size === before, `size=${h.cache.size}`)
  check('under budget: no trim counter', h.stats.memoryBudgetTrimmed === 0)
}

// ---- 超预算时按字节淘汰 ----
{
  // 10 万事件 × 400B = 40 MB/会话；5 个 = 200 MB；预算 100 MB → 应淘汰到只剩 2 个
  const h = makeHarness({ eventsPerSession: 100000, cacheSessions: 5, budget: 100 * 1048576 })
  installMemoryBudget(h.pc, h.pc.ctx)
  // 触发 check：store 一个已有条目（会 delete+set 提升为 MRU）
  const mruEntry = h.cache.get('session-0')
  h.reader.store('session-0', mruEntry)
  const remaining = [...h.cache.keys()]
  check('over budget: evicted down to 2 entries', h.cache.size === 2, `kept=${remaining.join(',')}`)
  check('over budget: MRU entry kept', h.cache.has('session-0'), remaining.join(','))
  check('over budget: evicted oldest first', !h.cache.has('session-1') && !h.cache.has('session-2'), remaining.join(','))
  check('over budget: counter reflects evictions', h.stats.memoryBudgetTrimmed === 3, String(h.stats.memoryBudgetTrimmed))
  check('over budget: freed bytes counted',
    h.stats.memoryBudgetFreedBytes === 3 * 100000 * BYTES_PER_EVENT, String(h.stats.memoryBudgetFreedBytes))
}

// ---- 被 pin 的条目不删 ----
{
  // 5 个会话，预算只够 1 个；但前 4 个被 pin
  const h = makeHarness({ eventsPerSession: 100000, cacheSessions: 5, budget: 50 * 1048576, pins: [0, 1, 2, 3] })
  installMemoryBudget(h.pc, h.pc.ctx)
  h.reader.store('session-4', h.cache.get('session-4'))
  // 只有 session-4 可删，但它就是 keep → 上游不删；我们的字节淘汰也不该删 pin 的
  const pinnedAll = [0, 1, 2, 3].every((i) => h.cache.has(`session-${i}`))
  check('pinned entries survive', pinnedAll, [...h.cache.keys()].join(','))
  check('over-budget event counted when all pinned',
    h.stats.memoryBudgetOverBudget >= 1, String(h.stats.memoryBudgetOverBudget))
}

// ---- `refs` 字段缺失时按「已 pin」处理（issue #2） ----
{
  // 文件头写的契约是「只删未被 pin（`refs === 0`）的条目」，但实现写的是
  // `candidate?.refs > 0`：`undefined > 0` 恒为 false，于是条目**没有** `refs`
  // 字段时全被当成未 pin 直接淘汰。上游把 lease 换了个名字或挪一层，这里不会
  // 报错，只会让缓存永不命中（冷读重新解码），是最难查的那种退化。
  const h = makeHarness({ eventsPerSession: 100000, cacheSessions: 5, budget: 100 * 1048576 })
  for (const entry of h.cache.values()) delete entry.refs
  installMemoryBudget(h.pc, h.pc.ctx)
  h.reader.store('session-0', h.cache.get('session-0'))
  check('refs 缺失: 不删任何条目', h.cache.size === 5, `size=${h.cache.size}`)
  check('refs 缺失: 淘汰计数为 0', h.stats.memoryBudgetTrimmed === 0, String(h.stats.memoryBudgetTrimmed))
  check('refs 缺失: 记为超预算而不是静默清空', h.stats.memoryBudgetOverBudget >= 1, String(h.stats.memoryBudgetOverBudget))
}


// ---- 预算为 0 = 关闭 ----
{
  const h = makeHarness({ budget: 0 })
  installMemoryBudget(h.pc, h.pc.ctx)
  check('budget=0: status off', h.pc.__status === 'off')
}

// ---- 服务缺失不抛 ----
{
  const pc = {
    ctx: { get: () => void 0, on: () => () => {}, sessions: { get() {}, list: () => [] } },
    config: { memoryBudgetBytes: 1048576 },
    stats: { memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0 },
    disposers: [], safeGet: (c, n) => c.get?.(n),
    log: () => {}, logErr: () => {}, setPatchStatus: (n, s) => { pc.__status = s },
  }
  let threw = false
  try { installMemoryBudget(pc, pc.ctx) } catch { threw = true }
  check('missing sessionQuery: does not throw', threw === false)
  check('missing sessionQuery: inactive', pc.__status === 'inactive')
}

// ---- dispose 还原 ----
{
  const h = makeHarness({ eventsPerSession: 10000, budget: 1024 * 1048576 })
  const before = h.reader.store
  installMemoryBudget(h.pc, h.pc.ctx)
  check('install: store wrapped', h.reader.store !== before)
  for (const d of h.pc.disposers.splice(0)) d()
  check('dispose: store restored', h.reader.store === before)
}

// ---- 统计接口 ----
// v1.10.0 起快照挂在 `stats.memoryBudget`（statt.get 可读），不再挂 pc 下的函数。
{
  const h = makeHarness({ eventsPerSession: 50000, cacheSessions: 3, budget: 1024 * 1048576 })
  installMemoryBudget(h.pc, h.pc.ctx)
  const s = h.stats.memoryBudget
  check('stats: snapshot exposed on stats', s !== undefined)
  check('stats: reports budget', s?.budgetBytes === 1024 * 1048576)
  check('stats: reports estimated bytes', s?.estimatedBytes === 3 * 50000 * BYTES_PER_EVENT, String(s?.estimatedBytes))
  check('stats: reports cached entries', s?.cachedEntries === 3)
  check('stats: reports cached events', s?.cachedEvents === 150000, String(s?.cachedEvents))
  check('stats: memo fields present', s?.memoEntries === 0 && s?.memoBytes === 0)
}

// ---- 内容感知：大消息条目显著高于 400 B/事件 ----
{
  const bigEvents = Array.from({ length: 1000 }, () => ({ type: 'user/message', data: { content: 'x'.repeat(4000) } }))
  const estimate = estimateEntryBytes({ events: bigEvents })
  check('content estimate: above the flat floor', estimate > bigEvents.length * BYTES_PER_EVENT, String(estimate))
  check('content estimate: ~4 KB per event', estimate / bigEvents.length > 3000, String(Math.round(estimate / bigEvents.length)))
  check('content estimate: cached per events array', estimateEntryBytes({ events: bigEvents }) === estimate)
  check('content estimate: empty entry is 0', estimateEntryBytes({ events: [] }) === 0 && estimateEntryBytes(null) === 0)
}

// ---- 单条超预算：保留新条目，不抖动 ----
{
  const h = makeHarness({ eventsPerSession: 100000, cacheSessions: 1, budget: 1 * 1048576 })
  installMemoryBudget(h.pc, h.pc.ctx)
  const entry = h.cache.get('session-0')
  h.reader.store('session-0', entry)
  check('oversized entry: kept', h.cache.has('session-0'), `size=${h.cache.size}`)
  check('oversized entry: no trim', h.stats.memoryBudgetTrimmed === 0, String(h.stats.memoryBudgetTrimmed))
  check('oversized entry: counted over budget', h.stats.memoryBudgetOverBudget >= 1, String(h.stats.memoryBudgetOverBudget))
}

// ---- lease 释放后复查：直接调 evictPastCapacity（无 keep）也能裁 ----
{
  const h = makeHarness({ eventsPerSession: 100000, cacheSessions: 5, budget: 100 * 1048576 })
  installMemoryBudget(h.pc, h.pc.ctx)
  check('release check: 5 entries before', h.cache.size === 5)
  h.reader.evictPastCapacity()
  check('release check: trimmed to 2', h.cache.size === 2, `kept=${[...h.cache.keys()].join(',')}`)
  check('release check: counter', h.stats.memoryBudgetTrimmed === 3, String(h.stats.memoryBudgetTrimmed))
}

// ---- coldLogMemo：超预算时至少保留最新一条 ----
{
  const memo = new Map()
  const proto = {
    async decodeStoredLog(id, events) {
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, { events })
      return { id }
    },
  }
  const persistence = Object.create(proto)
  persistence.coldLogMemo = memo
  const stats = { memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0 }
  const reader = { cache: new Map(), store() {}, evictPastCapacity() {} }
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return { _observations: reader }
      if (name === 'sessionPersistence') return persistence
      return void 0
    },
  }
  const pc = {
    ctx, config: { memoryBudgetBytes: 50 * 1048576 }, stats, disposers: [],
    safeGet: (c, n) => c.get?.(n),
    log: () => {}, logErr: () => {}, setPatchStatus: () => {},
  }
  installMemoryBudget(pc, ctx)
  const eventsA = new Array(100000).fill(null)
  const eventsB = new Array(100000).fill(null)
  await persistence.decodeStoredLog('a', eventsA)
  await persistence.decodeStoredLog('b', eventsB)
  check('memo: keeps the newest entry', memo.has('b'), `keys=${[...memo.keys()].join(',')}`)
  check('memo: never empties the cache', memo.size === 1, String(memo.size))
  check('memo: trim counted', stats.memoryBudgetTrimmed === 1, String(stats.memoryBudgetTrimmed))
}

// ---- 原型方法 restore：dispose 后不得留下自有属性遮蔽原型 ----
{
  const cache = new Map()
  const proto = {
    store(sessionId, entry) { cache.delete(sessionId); cache.set(sessionId, entry); return 'stored' },
    evictPastCapacity() { return 'evicted' },
  }
  const reader = Object.create(proto)
  reader.cache = cache
  reader.cacheCapacity = 5
  const ctx = { get: (name) => name === 'sessionQuery' ? { _observations: reader } : undefined }
  const status = {}
  const stats = { memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0 }
  const disposers = []
  installMemoryBudget({
    ctx, config: { memoryBudgetBytes: 1024 * 1048576 }, stats, disposers,
    safeGet: (c, n) => c.get?.(n), log: () => {}, logErr: () => {},
    setPatchStatus: (n, s) => { status[n] = s },
  })
  check('prototype wrap: active', status.memoryBudget === 'active', JSON.stringify(status))
  check('prototype wrap: installed as own properties', Object.hasOwn(reader, 'store') && Object.hasOwn(reader, 'evictPastCapacity'))
  for (const d of disposers.splice(0)) d()
  check('prototype wrap: dispose removes own store', !Object.hasOwn(reader, 'store') && reader.store === proto.store)
  check('prototype wrap: dispose removes own evictPastCapacity', !Object.hasOwn(reader, 'evictPastCapacity') && reader.evictPastCapacity === proto.evictPastCapacity)
}

// ---- dispose 后不再裁剪（memo / observation）----
{
  const memo = new Map()
  const proto = {
    async decodeStoredLog(id, events) {
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, { events })
      return { id }
    },
  }
  const originalDecode = proto.decodeStoredLog
  const persistence = Object.create(proto)
  persistence.coldLogMemo = memo
  const reader = { cache: new Map(), store() {}, evictPastCapacity() {} }
  const stats = { memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0 }
  const disposers = []
  const status = {}
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return { _observations: reader }
      if (name === 'sessionPersistence') return persistence
      return undefined
    },
  }
  installMemoryBudget({
    ctx, config: { memoryBudgetBytes: 50 * 1048576 }, stats, disposers,
    safeGet: (c, n) => c.get?.(n), log: () => {}, logErr: () => {},
    setPatchStatus: (n, s) => { status[n] = s },
  })
  check('memo dispose: installed', status.memoryBudget === 'active')
  check('memo dispose: decodeStoredLog wrapped', persistence.decodeStoredLog !== originalDecode)
  for (const d of disposers.splice(0)) d()
  check('memo dispose: proto method restored', persistence.decodeStoredLog === originalDecode)
  const before = stats.memoryBudgetTrimmed
  await persistence.decodeStoredLog('a', new Array(100000).fill(null))
  await persistence.decodeStoredLog('b', new Array(100000).fill(null))
  check('memo dispose: no trimming after dispose', stats.memoryBudgetTrimmed === before && memo.size === 2, `trimmed=${stats.memoryBudgetTrimmed} size=${memo.size}`)
}

// ---- 目标解耦：sessionQuery 缺失时 memo 预算仍然安装 ----
{
  const memo = new Map()
  const proto = {
    async decodeStoredLog(id, events) {
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, { events })
      return { id }
    },
  }
  const persistence = Object.create(proto)
  persistence.coldLogMemo = memo
  const stats = { memoryBudgetTrimmed: 0, memoryBudgetFreedBytes: 0, memoryBudgetOverBudget: 0 }
  const ctx = {
    get: (name) => name === 'sessionPersistence' ? persistence : undefined,
  }
  const status = {}
  installMemoryBudget({
    ctx, config: { memoryBudgetBytes: 50 * 1048576 }, stats, disposers: [],
    safeGet: (c, n) => c.get?.(n), log: () => {}, logErr: () => {},
    setPatchStatus: (n, s) => { status[n] = s },
  })
  check('decoupled: memo-only install is active', status.memoryBudget === 'active', JSON.stringify(status))
  await persistence.decodeStoredLog('a', new Array(100000).fill(null))
  await persistence.decodeStoredLog('b', new Array(100000).fill(null))
  check('decoupled: memo trimmed with observation missing', memo.size === 1 && stats.memoryBudgetTrimmed === 1,
    `size=${memo.size} trimmed=${stats.memoryBudgetTrimmed}`)
}

// ---- stats 载荷形状与唯一复位清单（v1.16.0）----
{
  const { createStats } = await import('../lib/stats.js')
  const stats = createStats()
  check('stats: memoryBudget present but null when off', stats.memoryBudget === null)
  check('stats: reset is not enumerable', Object.keys(stats).includes('reset') === false)
  check('stats: JSON shape still carries memoryBudget:null', JSON.stringify(stats).includes('"memoryBudget":null'))
  stats.backfilled = 2
  stats.render.pages.push({ kind: 'x' })
  stats.render.sends.push({ bytes: 1 })
  stats.memoryBudget = {
    budgetBytes: 1024, cachedEntries: 3, cachedEvents: 300,
    estimatedBytes: 9, memoEntries: 2, memoBytes: 5,
  }
  stats.patches.renderTiming = 'active'
  stats.dshVersion = '0.3.0-rc.1'
  stats.reset()
  check('stats: reset clears counters and arrays',
    stats.backfilled === 0 && stats.render.pages.length === 0 && stats.render.sends.length === 0)
  check('stats: reset keeps installation state',
    stats.patches.renderTiming === 'active' && stats.dshVersion === '0.3.0-rc.1')
  check('stats: reset keeps budget and clears usage',
    stats.memoryBudget.budgetBytes === 1024
      && stats.memoryBudget.cachedEntries === 0 && stats.memoryBudget.cachedEvents === 0
      && stats.memoryBudget.estimatedBytes === 0
      && stats.memoryBudget.memoEntries === 0 && stats.memoryBudget.memoBytes === 0)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
