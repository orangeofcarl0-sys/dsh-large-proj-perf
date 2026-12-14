// dsh 0.3 测试：分片 materialize 与原生 encodeMaterialization 语义/字节等价
import { zstdCompress } from 'node:zlib'
import { promisify } from 'node:util'
import { decodeAllFrames, countFrames } from './zstd_frames.mjs'

const zstdCompressAsync = promisify(zstdCompress)

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const plugin = await import('../lib/index.js')

function text(len) { let s = ''; while (s.length < len) s += 'x'; return s.slice(0, len) }
function buildEvents(n) {
  const ev = []
  for (let seq = 0; seq < n; seq++) {
    ev.push({ type: seq % 3 === 0 ? 'assistant/message' : 'step/start', seq, time: seq, data: { turn: 1, step: 1, text: text(200) } })
  }
  return ev
}

function eventLines(events) {
  return events.map((r) => JSON.stringify(r)).join('\n') + '\n'
}
async function compressZstdFrame(input) {
  return zstdCompressAsync(Buffer.from(input), { params: { [201]: 1 } })
}

// 0.3 形态的 jsonl 实现：encodeMaterialization(meta, inheritedEventCount, events)
function makePersistence() {
  return new (class JsonlMock {
    constructor() { this.compression = 'zstd' }
    async encodeMaterialization(meta, inheritedEventCount, events) {
      const header = JSON.stringify({
        type: 'session', version: meta.version, id: meta.id, createdAt: meta.createdAt,
        ...(meta.cwd !== void 0 ? { cwd: meta.cwd } : {}),
        ...(meta.parentSession !== void 0 ? { parentSession: meta.parentSession } : {}),
        isSeeded: meta.isSeeded ?? false,
        delegationDepth: meta.delegationDepth ?? 0,
      }) + '\n'
      if (events.length === 0) return this.compression === 'none' ? header : compressZstdFrame(header)
      const body = eventLines(events)
      if (this.compression === 'none') return header + body
      const headerFrame = await compressZstdFrame(header)
      const eventFrame = await compressZstdFrame(body)
      return Buffer.concat([headerFrame, eventFrame])
    }
  })()
}

function makeCtx(persistence) {
  const ctx = {
    get: (name) => (name === 'sessionPersistence' ? persistence : undefined),
    on: () => () => {},
    inject: (deps, cb) => { if (deps[0] === 'sessionPersistence') cb(ctx) },
    effect: (gen) => { const it = gen(); const step = (r) => { const { value, done } = it.next(r); if (!done) step(value) }; step() },
    logger: { info() {}, warn() {}, error() {} },
  }
  return ctx
}

function splitFrames(buf) {
  const MAGIC = [0x28, 0xB5, 0x2F, 0xFD]
  const frames = []
  let start = -1
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) {
      if (start !== -1) frames.push(buf.subarray(start, i))
      start = i
    }
  }
  if (start !== -1) frames.push(buf.subarray(start))
  return frames
}

const events = buildEvents(60000)
const meta = { version: 4, id: 'session-m1', createdAt: 123, cwd: 'C:\\t', isSeeded: false, delegationDepth: 0 }

// ---- 原样与分片等价 ----
{
  const native = await makePersistence().encodeMaterialization(meta, 0, events)
  const persistence = makePersistence()
  const originalMethod = persistence.encodeMaterialization
  const dispose = plugin.apply(makeCtx(persistence))
  await new Promise((r) => setTimeout(r, 10))

  check('installed: encodeMaterialization wrapped', persistence.encodeMaterialization !== originalMethod)
  const patched = await persistence.encodeMaterialization(meta, 0, events)
  const nativeLines = decodeAllFrames(native).toString('utf8').split('\n').filter(Boolean)
  const patchedLines = decodeAllFrames(patched).toString('utf8').split('\n').filter(Boolean)
  check('chunked: decodes to same line count', patchedLines.length === nativeLines.length,
    `native=${nativeLines.length} patched=${patchedLines.length}`)
  check('chunked: uses more frames than native', countFrames(patched) > countFrames(native),
    `native=${countFrames(native)} patched=${countFrames(patched)}`)
  check('chunked: header frame byte-identical (reused encoder)',
    splitFrames(patched)[0].equals(splitFrames(native)[0]))
  check('chunked: all event lines byte-identical',
    patchedLines.slice(1).join('\n') === nativeLines.slice(1).join('\n'))

  // dispose 还原方法（mock 方法来自原型：dispose 后删除自有属性、回落原型）
  dispose()
  check('dispose: encodeMaterialization restored', persistence.encodeMaterialization === originalMethod)
  check('dispose: no own wrapper left', !Object.hasOwn(persistence, 'encodeMaterialization'))
}

// ---- 阈值以下走原生（2 帧） ----
{
  const smallEvents = buildEvents(1000)
  const native = await makePersistence().encodeMaterialization(meta, 0, smallEvents)
  const persistence = makePersistence()
  const dispose = plugin.apply(makeCtx(persistence))
  await new Promise((r) => setTimeout(r, 10))
  const buf = await persistence.encodeMaterialization(meta, 0, smallEvents)
  check('below-threshold: unchanged two frames', countFrames(buf) === 2 && countFrames(buf) === countFrames(native))
  check('below-threshold: bytes identical', buf.equals(native))
  dispose()
}

// ---- dispose 发生在异步安装完成前：最终方法必须保持原样 ----
{
  const persistence = makePersistence()
  const originalMethod = persistence.encodeMaterialization
  const dispose = plugin.apply(makeCtx(persistence))
  dispose()
  await new Promise((r) => setTimeout(r, 10))
  check('early dispose: method restored', persistence.encodeMaterialization === originalMethod)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
