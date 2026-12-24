// dsh 0.3 真实组件端到端：真实 SessionDataService / SessionProjectionRegistry /
// 三个投影插件 / SessionQueryEngine / jsonl 持久化后端，驱动插件的统一 buildCell
// 分发器、memory-budget、backfill 0.3 适配与分片 materialize。
//
// 这里不只看「装上后有没有报错」，还要证明补丁**真的生效**：
//   - 三个 fast fold 对真实上游 def 的输出逐字节一致，并且真实耗时显著低于上游
//     （如果探针失败退回上游，结果仍相等，但耗时断言会抓住它）；
//   - memory-budget 通过真实 SessionQueryEngine._observations.store /
//     JsonlSessionPersistence.requireStoredLog→decodeStoredLog 触发，真实缓存被裁剪；
//   - 分片 materialize 产出的帧数多于原生且解码字节一致；
//   - backfill 用真实 sessionData.states.entries 折叠并写入 cache 行。

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as turnOutlinePlugin from '@deepseek-ai/dsh-session-turn-outline'
import * as messageFeedbackPlugin from '@deepseek-ai/dsh-message-feedback'
import * as sessionTitlePlugin from '@deepseek-ai/dsh-session-title'
import { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import * as jsonlPlugin from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as plugin from '../lib/index.js'
import { createBackfill } from '../lib/backfill.js'
import { makeCacheIdentity } from '../lib/cache-identity.js'
import { decodeAllFrames, countFrames } from './zstd_frames.mjs'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, timeoutMs = 4000) => {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(10)
  }
  return false
}

const HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

function buildTurnEvents(turnCount) {
  const events = []
  let seq = 0
  for (let turn = 1; turn <= turnCount; turn++) {
    events.push({ type: 'turn/start', seq: seq++, data: { turn } })
    events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `prompt ${turn}` }] } })
    events.push({ type: 'assistant/message', seq: seq++, data: { message: { content: [{ type: 'text', text: `reply ${turn}` }] } } })
    events.push({ type: 'turn/end', seq: seq++, data: {} })
  }
  return events
}

function buildFeedbackEvents(count) {
  const events = []
  for (let i = 0; i < count; i++) {
    events.push({
      type: 'assistant/message', seq: i, surfaceOp: 'append',
      data: { message: { role: 'assistant', id: `m${i}`, content: [{ type: 'text', text: 'x' }] } },
    })
  }
  return events
}

function buildTitleEvents(count) {
  const events = []
  for (let i = 0; i < count; i++) {
    events.push({
      type: 'user/message', seq: i,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `message ${i} ${'x'.repeat(4000)}` }] },
    })
  }
  return events
}

// ================= A. 真实 sessionData/sessionProjections + 统一分发器 =================
{
  const ctx = new Context()
  ctx.plugin(SessionDataService)
  await sleep(20)
  ctx.plugin(SessionProjectionRegistry)
  await sleep(20)
  // messageFeedback / sessionTitle 是依赖 sessions/agents 的服务；用空 stub 让它们
  // 完成注册，从而拿到真实的上游 projection def。
  ctx.provide('sessions', { get: () => undefined, list: () => [], flush: () => true })
  ctx.provide('agents', { get: () => undefined, list: () => [] })
  await sleep(10)
  ctx.plugin(turnOutlinePlugin)
  ctx.plugin(messageFeedbackPlugin.default, { maxNoteBytes: 2000 })
  ctx.plugin(sessionTitlePlugin.default, { fallbackMaxWords: 5, fallbackMaxBytes: 60, maxTitleBytes: 120 })
  await sleep(200)

  const data = ctx.get('sessionData')
  const keys = ['turnOutline', 'messageFeedback', 'titleInput']
  check('real stack: real projection defs registered', keys.every((key) => data?.states?.entries?.has?.(key) === true),
    keys.filter((key) => data?.states?.entries?.has?.(key) !== true).join(',') || keys.join(','))

  const original = data.states.buildCell
  const defs = Object.fromEntries(keys.map((key) => [key, data.states.entries.get(key).def]))
  const eventsByKey = {
    turnOutline: buildTurnEvents(5000),
    messageFeedback: buildFeedbackEvents(5000),
    titleInput: buildTitleEvents(2500),
  }

  // 先跑真实上游 buildCell 作为对照（结果 + 耗时），再安装插件。
  const upstream = {}
  const upstreamMs = {}
  for (const key of keys) {
    const t0 = performance.now()
    upstream[key] = original.call(data.states, defs[key], HEADER, 0, eventsByKey[key])
    upstreamMs[key] = performance.now() - t0
  }

  const dispose = plugin.apply(ctx, {
    fastTurnOutline: true, fastMessageFeedback: true, fastTitleInput: true,
  })
  await waitFor(() => data.states.buildCell !== original)
  check('real stack: dispatcher wrapped real buildCell', data.states.buildCell !== original)
  check('real stack: live def.apply untouched',
    keys.every((key) => data.states.entries.get(key).def.apply === defs[key].apply))

  for (const key of keys) {
    const t0 = performance.now()
    const cell = data.states.buildCell(defs[key], HEADER, 0, eventsByKey[key])
    const fastMs = performance.now() - t0
    check(`real stack: ${key} fast cell matches real upstream buildCell`,
      JSON.stringify(cell) === JSON.stringify(upstream[key]),
      `upstreamSeq=${upstream[key].observedSeq} fastSeq=${cell.observedSeq} state=${JSON.stringify(cell.state).length}B`)
    // 关键：结果相等也可能只是探针失败后退回上游；耗时断言证明走的是 fast 路径。
    check(`real stack: ${key} fast fold actually took effect (faster than upstream)`,
      fastMs * 4 < upstreamMs[key],
      `upstream=${upstreamMs[key].toFixed(1)}ms fast=${fastMs.toFixed(2)}ms`)
  }

  // ---- backfill 0.3：真实 entries + 真实注册的 state 定义 ----
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-e2e-bf-'))
  try {
    await data.register({
      key: 'counter', stateVersion: 1, stateSchema: { parse: (v) => v },
      init: () => ({ count: 0 }),
      apply: (s, e) => ({ count: s.count + 1 }),
    })
    const sessDir = join(tmp, '--C-test--', 'session-e2e-bf')
    mkdirSync(sessDir, { recursive: true })
    const header = { type: 'session', version: 4, id: 'session-e2e-bf', createdAt: 99, isSeeded: false, delegationDepth: 0 }
    const logEvents = [
      { type: 'step/start', seq: 0, time: 1, data: {} },
      { type: 'step/start', seq: 1, time: 1, data: {} },
    ]
    writeFileSync(join(sessDir, 'session.v4.jsonl'),
      [header, ...logEvents].map((x) => JSON.stringify(x)).join('\n') + '\n')

    const records = new Map()
    const cache = {
      recordFor: () => undefined,
      async put(id, identity, rows) { records.set(id, { identity, rows }) },
    }
    const ctxWrapper = {
      get(name) {
        if (name === 'sessionProjectionCache') return cache
        if (name === 'dshHomePaths') return { sessions: () => tmp }
        return ctx.get(name)
      },
      sessions: { get: () => undefined },
    }
    const cacheIdentityOf = makeCacheIdentity((v) => v)
    const backfill = createBackfill({
      ctx: ctxWrapper,
      config: { chunkSize: 5000, keepRecent: 50, backfillOnBoot: true, backfillMaxSessions: 8, backfillMinBytes: 1, backfillMaxBytes: 1e9 },
      stats: { backfilled: 0, backfillSkipped: 0, backfill: [] },
      log: () => {}, logErr: () => {},
      safeGet: (c, n) => c.get(n),
      sessionLogOffset: (v) => v,
      cacheIdentityOf,
      yieldLoop: () => Promise.resolve(),
    })
    await backfill.backfillColdSessions()
    const rec = records.get('session-e2e-bf')
    check('real stack: backfill reads real sessionData.states.entries and writes cache row',
      rec !== undefined && rec.rows?.counter?.val?.count === 2 && rec.identity?.formatVersion === 4,
      rec === undefined ? 'no record' : JSON.stringify(rec.rows?.counter))
    check('real stack: backfill folds real projection defs registered in sessionData',
      rec?.rows?.turnOutline !== undefined && rec?.rows?.titleInput !== undefined,
      rec === undefined ? 'no record' : Object.keys(rec.rows ?? {}).join(','))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  dispose()
  check('real stack: dispose restores exact original buildCell', data.states.buildCell === original)
  await ctx.stop?.()
}

// ================= B. 真实 SessionQueryEngine + jsonl 持久化的字节预算 =================
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-e2e-budget-'))
  const ctx = new Context()
  try {
    ctx.plugin(SessionDataService)
    await sleep(20)
    ctx.plugin(SessionProjectionRegistry)
    await sleep(20)
    ctx.provide('sessions', { get: () => undefined, list: () => [], flush: () => true })
    const engine = new SessionQueryEngine(ctx, { preparedSessionCacheSize: 5 })
    await sleep(20)
    const reader = engine._observations
    check('real budget: real SessionQueryEngine observation reader present',
      reader?.cache instanceof Map && typeof reader.store === 'function')

    ctx.plugin({ name: 'e2e-jsonl-budget', apply: (c, cfg) => jsonlPlugin.apply(c, cfg) }, { root, compression: 'zstd' })
    let svc
    for (let i = 0; i < 200 && svc === undefined; i++) {
      svc = ctx.get('sessionPersistence')
      if (svc === undefined) await sleep(10)
    }
    check('real budget: real jsonl persistence loaded', svc !== undefined)

    if (svc !== undefined && reader?.cache instanceof Map) {
      const ids = ['sess-a', 'sess-b', 'sess-c']
      for (const id of ids) {
        const meta = { version: 4, id, createdAt: 1, cwd: 'C:/e2e-memo', isSeeded: false, delegationDepth: 0 }
        const events = []
        for (let seq = 0; seq < 150; seq++) {
          events.push({
            type: 'user/message', seq, time: 1, surfaceOp: 'append',
            data: { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `hello ${seq} ${'x'.repeat(4000)}` }] },
          })
        }
        const loc = svc.locate(meta)
        mkdirSync(dirname(loc.path), { recursive: true })
        writeFileSync(loc.path, await svc.encodeMaterialization(meta, 0, events))
      }

      // 用真实 reader.store 填满上游容量（5 条），每条 1000 事件 × 400B = 400KB。
      for (let i = 0; i < 5; i++) {
        reader.store(`s${i}`, {
          events: new Array(1000).fill({ type: 'step/start', data: {} }),
          persistedEventCount: 1000, persistenceIdentity: {}, revision: `r${i}`, refs: 0,
        })
      }
      const originalStore = reader.store
      const proto = Object.getPrototypeOf(svc)
      const originalDecode = proto.decodeStoredLog

      const disposeBudget = plugin.apply(ctx, { memoryBudgetBytes: 1048576 })
      const installed = await waitFor(() =>
        Object.hasOwn(reader, 'store') && proto.decodeStoredLog !== originalDecode)
      check('real budget: wrappers installed on real upstream methods', installed)

      // 真实 store（delete+set 提升 MRU，再 evictPastCapacity）必须触发字节淘汰。
      reader.store('s0', reader.cache.get('s0'))
      check('real budget: observation cache trimmed by bytes on real store',
        reader.cache.size === 2 && reader.cache.has('s0') && reader.cache.has('s4')
          && !reader.cache.has('s1') && !reader.cache.has('s2') && !reader.cache.has('s3'),
        [...reader.cache.keys()].join(','))

      // 三次真实 requireStoredLog→decodeStoredLog：上游按条数上限会保留 2 条，
      // 字节预算（1 MiB；单条约 0.76 MiB、两条约 1.52 MiB）必须裁到只剩最新 1 条。
      const counts = []
      for (const id of ids) {
        const stored = await svc.requireStoredLog(id)
        counts.push(stored.events?.length ?? -1)
      }
      check('real budget: real decodeStoredLog decodes all three logs',
        counts.every((n) => n === 150), counts.join(','))
      check('real budget: coldLogMemo trimmed below upstream capacity by bytes',
        svc.coldLogMemo.size === 1 && svc.coldLogMemo.has('sess-c'),
        [...svc.coldLogMemo.keys()].join(','))

      disposeBudget()
      check('real budget: dispose restores real reader/decode methods',
        !Object.hasOwn(reader, 'store') && reader.store === originalStore
          && proto.decodeStoredLog === originalDecode)
    }
  } finally {
    await ctx.stop?.()
    rmSync(root, { recursive: true, force: true })
  }
}

// ================= C. 真实 jsonl 后端分片 materialize =================
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-e2e-jsonl-'))
  try {
    const backendCtx = new Context()
    backendCtx.plugin({ name: 'e2e-jsonl', apply: (c, cfg) => jsonlPlugin.apply(c, cfg) }, { root, compression: 'zstd' })
    let svc
    for (let i = 0; i < 100 && svc === undefined; i++) {
      svc = backendCtx.get('sessionPersistence')
      if (svc === undefined) await sleep(20)
    }
    check('real jsonl: backend loaded', svc !== undefined)
    if (svc !== undefined) {
      const proto = Object.getPrototypeOf(svc)
      const makeInst = () => { const inst = Object.create(proto); inst.compression = 'zstd'; return inst }
      const meta = { version: 4, id: 'session-e2e-mat', createdAt: 1, cwd: 'F:\\e2e', isSeeded: false, delegationDepth: 0 }
      const events = []
      for (let seq = 0; seq < 52000; seq++) {
        events.push({ type: 'step/start', seq, time: seq, data: { pad: 'e2e payload e2e payload e2e payload' } })
      }
      const native = makeInst()
      const nativeBuf = await native.encodeMaterialization(meta, 0, events)
      check('real jsonl: native output two frames', countFrames(nativeBuf) === 2, String(countFrames(nativeBuf)))

      const patched = makeInst()
      const ctx = {
        get: (name) => name === 'sessionPersistence' ? patched : undefined,
        on: () => () => {},
        inject: (deps, cb) => { if (deps[0] === 'sessionPersistence') cb(ctx) },
        effect: (gen) => { const it = gen(); const step = (r) => { const { value, done } = it.next(r); if (!done) step(value) }; step() },
        logger: { info() {}, warn() {}, error() {} },
      }
      const dispose = plugin.apply(ctx)
      await sleep(20)
      const patchedBuf = await patched.encodeMaterialization(meta, 0, events)
      check('real jsonl: patched output uses multiple frames', countFrames(patchedBuf) > 2, String(countFrames(patchedBuf)))
      check('real jsonl: decoded bytes identical to native',
        decodeAllFrames(patchedBuf).equals(decodeAllFrames(nativeBuf)))
      dispose()
      check('real jsonl: dispose removes own patch', !Object.hasOwn(patched, 'encodeMaterialization'))
    }
    await backendCtx.stop?.()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
