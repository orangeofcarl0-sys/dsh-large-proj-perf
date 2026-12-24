// 冷会话缓存补行（dsh 0.3）：sessionData.states.entries -> cache.put
//
// 0.3 的投影状态定义在 sessionData.states.entries，缓存行由 cache.put 写入。
// 这里用 0.3 形状的 mock 验证：多帧 zstd 直读、end-seed marker 推导 cut、
// identity/水位、live 会话跳过、已有水位跳过、按 chunkSize 让出、schedule。

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { createBackfill } from '../lib/backfill.js'
import { makeCacheIdentity } from '../lib/cache-identity.js'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const identityOf = makeCacheIdentity((v) => v)

function makeUnit({ key = 'counter', stateVersion = 1 } = {}) {
  return {
    def: {
      key,
      stateVersion,
      stateSchema: { parse: (v) => v },
      init: (header, inheritedEventCount) => ({ count: 0, lastSeq: -1, cut: inheritedEventCount, owner: header.id }),
      apply: (s, e) => ({ ...s, count: s.count + 1, lastSeq: e.seq }),
    },
    refs: 1,
  }
}

function makeCache() {
  const records = new Map()
  let puts = 0
  return {
    records,
    get puts() { return puts },
    recordFor(id, identity) {
      const r = records.get(id)
      if (r === undefined) return undefined
      return r.identity.createdAt === identity.createdAt && r.identity.cwd === identity.cwd && r.identity.isSeeded === identity.isSeeded
        ? r
        : undefined
    },
    async put(id, identity, rows) {
      puts += 1
      records.set(id, { identity, rows })
    },
  }
}

function makeHarness({ entries, cache, sessionsRoot, live = new Set(), config = {} } = {}) {
  const stats = { backfilled: 0, backfillSkipped: 0, backfill: [] }
  const logs = []
  const ctx = {
    get(name) {
      if (name === 'sessionData') return { states: { entries: entries ?? new Map() } }
      if (name === 'sessionProjectionCache') return cache
      if (name === 'dshHomePaths') return { sessions: () => sessionsRoot }
      return undefined
    },
    sessions: { get: (id) => (live.has(id) ? { id } : undefined) },
  }
  const cfg = {
    chunkSize: 5000,
    keepRecent: 50,
    backfillOnBoot: true,
    backfillMaxSessions: 8,
    backfillMinBytes: 1,
    backfillMaxBytes: 33554432,
    ...config,
  }
  const deps = {
    ctx, config: cfg, stats,
    log: (...a) => logs.push(a.join(' ')),
    logErr: (...a) => logs.push('ERR ' + a.join(' ')),
    safeGet: (c, name) => c.get(name),
    sessionLogOffset: (v) => v,
    cacheIdentityOf: identityOf,
    yieldLoop: () => Promise.resolve(),
  }
  return { deps, stats, logs, cfg }
}

// ---- 多帧 zstd 冷会话补行：0.3 sessionData.states.entries + cache.put ----
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-bf030-'))
  try {
    const sessDir = join(tmp, '--C-test--', 'session-cold2')
    mkdirSync(sessDir, { recursive: true })
    const header = { type: 'session', version: 4, id: 'session-cold2', createdAt: 42, cwd: 'C:\\test', isSeeded: true, delegationDepth: 0 }
    const events = []
    for (let seq = 0; seq < 3000; seq++) events.push({ type: 'step/start', seq, time: 1, data: {} })
    events.push({ type: 'session/end-seed', seq: 3000, time: 1, data: { inherited: true } })
    for (let seq = 3001; seq < 3500; seq++) events.push({ type: 'step/start', seq, time: 1, data: {} })
    const frame1 = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'))
    const frame2 = zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'))
    writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frame2]))

    const cache = makeCache()
    const entries = new Map([['counter', makeUnit()]])
    const h = makeHarness({ entries, cache, sessionsRoot: tmp })
    const backfill = createBackfill(h.deps)
    await backfill.backfillColdSessions()

    const rec = cache.records.get('session-cold2')
    check('0.3 backfill: cache row written', rec !== undefined, h.logs.join(' | '))
    check('0.3 backfill: counter folded all 3500 events', rec?.rows?.counter?.val?.count === 3500, JSON.stringify(rec?.rows?.counter?.val))
    check('0.3 backfill: row seq = last live seq', rec?.rows?.counter?.seq === 3499, String(rec?.rows?.counter?.seq))
    check('0.3 backfill: row ver = stateVersion', rec?.rows?.counter?.ver === 1)
    check('0.3 backfill: cut passed to init from end-seed marker', rec?.rows?.counter?.val?.cut === 3000, String(rec?.rows?.counter?.val?.cut))
    check('0.3 backfill: identity inheritedEventCount = cut', rec?.identity?.inheritedEventCount === 3000, JSON.stringify(rec?.identity))
    check('0.3 backfill: identity carries formatVersion/createdAt/cwd/isSeeded',
      rec?.identity?.formatVersion === 4 && rec?.identity?.createdAt === 42 && rec?.identity?.cwd === 'C:\\test' && rec?.identity?.isSeeded === true)
    check('0.3 backfill: stats and recent recorded', h.stats.backfilled === 1 && h.stats.backfill.length === 1 && h.stats.backfill[0].events === 3500)

    // 水位已追上日志末尾 -> 跳过且不再写
    const putsBefore = cache.puts
    const skippedBefore = h.stats.backfillSkipped
    await backfill.backfillColdSessions()
    check('0.3 backfill: up-to-date row skipped', cache.puts === putsBefore && h.stats.backfillSkipped === skippedBefore + 1,
      `puts=${cache.puts} skipped=${h.stats.backfillSkipped}`)

    // live 会话跳过
    const liveCache = makeCache()
    const liveH = makeHarness({ entries, cache: liveCache, sessionsRoot: tmp, live: new Set(['session-cold2']) })
    await createBackfill(liveH.deps).backfillColdSessions()
    check('0.3 backfill: live session skipped', liveCache.records.size === 0 && liveH.stats.backfillSkipped === 1)

    // 无持久化单元 -> 跳过
    const emptyCache = makeCache()
    const emptyH = makeHarness({ entries: new Map(), cache: emptyCache, sessionsRoot: tmp })
    await createBackfill(emptyH.deps).backfillColdSessions()
    check('0.3 backfill: no units skipped cleanly', emptyCache.records.size === 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---- 普通（未压缩）jsonl 文件也能读；cut 为 0 ----
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-bf030p-'))
  try {
    const sessDir = join(tmp, '--C-test--', 'session-plain')
    mkdirSync(sessDir, { recursive: true })
    const header = { type: 'session', version: 4, id: 'session-plain', createdAt: 7, isSeeded: false, delegationDepth: 0 }
    const events = [
      { type: 'step/start', seq: 0, time: 1, data: {} },
      { type: 'step/start', seq: 1, time: 1, data: {} },
    ]
    writeFileSync(join(sessDir, 'session.v4.jsonl'), [header, ...events].map((x) => JSON.stringify(x)).join('\n') + '\n')
    const cache = makeCache()
    const h = makeHarness({ entries: new Map([['counter', makeUnit()]]), cache, sessionsRoot: tmp })
    await createBackfill(h.deps).backfillColdSessions()
    const rec = cache.records.get('session-plain')
    check('plain jsonl: folded and cut=0', rec?.rows?.counter?.val?.count === 2 && rec?.rows?.counter?.val?.cut === 0,
      JSON.stringify(rec?.rows?.counter?.val))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---- sessions 根解析：dshHomePath('sessions') 优先，其次 DSH_HOME，再 ~/.dsh ----
{
  const homeRoot = mkdtempSync(join(tmpdir(), 'dsh-bf-home-'))
  const wrongHome = mkdtempSync(join(tmpdir(), 'dsh-bf-wrong-'))
  const prevDshHome = process.env.DSH_HOME
  try {
    const writePlain = (root, id) => {
      const dir = join(root, 'sessions', '--C-test--', id)
      mkdirSync(dir, { recursive: true })
      const header = { type: 'session', version: 4, id, createdAt: 9, isSeeded: false, delegationDepth: 0 }
      writeFileSync(join(dir, 'session.v4.jsonl'), [header, { type: 'step/start', seq: 0, time: 1, data: {} }].map((x) => JSON.stringify(x)).join('\n') + '\n')
    }
    writePlain(homeRoot, 'session-home-ok')
    writePlain(homeRoot, 'session-env-ok')

    const makeCustom = (ctxGet) => {
      const cache = makeCache()
      const stats = { backfilled: 0, backfillSkipped: 0, backfill: [] }
      const logs = []
      const ctx = { get: ctxGet, sessions: { get: () => undefined } }
      const deps = {
        ctx,
        config: { chunkSize: 5000, keepRecent: 50, backfillOnBoot: true, backfillMaxSessions: 8, backfillMinBytes: 1, backfillMaxBytes: 33554432 },
        stats,
        log: (...a) => logs.push(a.join(' ')),
        logErr: (...a) => logs.push('ERR ' + a.join(' ')),
        safeGet: (c, name) => c.get(name),
        sessionLogOffset: (v) => v,
        cacheIdentityOf: identityOf,
        yieldLoop: () => Promise.resolve(),
      }
      return { cache, stats, logs, deps }
    }

    // dshHomePath 服务优先于（错误的）DSH_HOME 环境变量
    process.env.DSH_HOME = wrongHome
    const entries = new Map([['counter', makeUnit()]])
    const viaService = makeCustom((name) => {
      if (name === 'sessionData') return { states: { entries } }
      if (name === 'sessionProjectionCache') return viaService.cache
      if (name === 'dshHomePath') return (...segments) => join(homeRoot, ...segments)
      return undefined
    })
    await createBackfill(viaService.deps).backfillColdSessions()
    check('sessions root: prefers dshHomePath("sessions") over env',
      viaService.cache.records.has('session-home-ok') && viaService.stats.backfilled === 2,
      viaService.logs.join(' | '))

    // 无 dshHomePath 时，DSH_HOME 指向的 home 根下的 sessions/
    process.env.DSH_HOME = homeRoot
    const viaEnv = makeCustom((name) => {
      if (name === 'sessionData') return { states: { entries } }
      if (name === 'sessionProjectionCache') return viaEnv.cache
      return undefined
    })
    await createBackfill(viaEnv.deps).backfillColdSessions()
    check('sessions root: falls back to $DSH_HOME/sessions',
      viaEnv.cache.records.has('session-home-ok') && viaEnv.stats.backfilled === 2,
      viaEnv.logs.join(' | '))
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(homeRoot, { recursive: true, force: true })
    rmSync(wrongHome, { recursive: true, force: true })
  }
}

// ---- schedule(delay) 调度并标记 fired ----
{
  const h = makeHarness({ entries: new Map(), cache: makeCache(), sessionsRoot: '' })
  const backfill = createBackfill(h.deps)
  const cancel = backfill.schedule(0)
  await new Promise((r) => setTimeout(r, 30))
  check('schedule: fired marker set', backfill.isFired() === true && h.logs.every((l) => !l.startsWith('ERR')), h.logs.join(' | '))
  cancel()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
