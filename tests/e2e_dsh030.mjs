// dsh 0.3 真实组件端到端：真实 SessionDataService / SessionProjectionRegistry /
// turnOutline 插件 / jsonl 持久化后端，驱动插件的统一 buildCell 分发器、
// backfill 0.3 适配与分片 materialize。

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as turnOutlinePlugin from '@deepseek-ai/dsh-session-turn-outline'
import * as jsonlPlugin from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as plugin from '../lib/index.js'
import { buildTurnOutlineProbeEvents } from '../lib/fast-turn-outline.js'
import { createBackfill } from '../lib/backfill.js'
import { makeCacheIdentity } from '../lib/cache-identity.js'
import { decodeAllFrames, countFrames } from './zstd_frames.mjs'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

// ================= A. 真实 sessionData/sessionProjections + 统一分发器 =================
{
  const ctx = new Context()
  ctx.plugin(SessionDataService)
  await sleep(20)
  ctx.plugin(SessionProjectionRegistry)
  await sleep(20)
  ctx.plugin(turnOutlinePlugin)
  await sleep(50)

  const data = ctx.get('sessionData')
  check('real stack: turnOutline state entry registered', data?.states?.entries?.has?.('turnOutline') === true)

  const original = data.states.buildCell
  const def = data.states.entries.get('turnOutline').def
  const events = buildTurnOutlineProbeEvents()
  const upstreamCell = original.call(data.states, def, HEADER, 0, events)

  const dispose = plugin.apply(ctx, {
    fastTurnOutline: true, fastMessageFeedback: true, fastTitleInput: true,
  })
  await sleep(20)
  check('real stack: dispatcher wrapped real buildCell', data.states.buildCell !== original)
  const fastCell = data.states.buildCell(def, HEADER, 0, events)
  check('real stack: fast cell matches real upstream buildCell',
    JSON.stringify(fastCell) === JSON.stringify(upstreamCell),
    `upstreamSeq=${upstreamCell.observedSeq} fastSeq=${fastCell.observedSeq}`)
  check('real stack: live def.apply untouched', def.apply === data.states.entries.get('turnOutline').def.apply)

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
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  dispose()
  check('real stack: dispose restores exact original buildCell', data.states.buildCell === original)
  await ctx.stop?.()
}

// ================= B. 真实 jsonl 后端分片 materialize =================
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
