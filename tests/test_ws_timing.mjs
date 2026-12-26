// ws.send 计时（lib/ws-timing.js）的单元测试。
//
// 覆盖 issue #2 里的两个 edge case（都是「只在非主流调用形态下才露出来」所以容易漏的）：
//   1. 二进制帧按字节数记账 —— 旧实现第二支是 `(data?.length ?? 0)`：ArrayBuffer/DataView
//      没有 `length` → 归 0 → 低于阈值 → 这条 100 KB 的大帧**整条不进环**（不是记成 NaN，
//      是根本不记）；多字节 TypedArray 则按元素数低估（`new Float64Array(20000)`
//      线上 160000 字节，只算出 20000）；
//   2. `(data, cb)` 两参形态 —— 回调落在 `options` 位上，旧实现的 done 只调形参
//      `callback`（此时是 undefined），**调用方的回调被静默丢掉**。
//
// 不依赖真实 dsh 安装：`resolveWebSocket()` 的候选 2 是「process.argv[1] 上跳一级的
// package.json」，所以把 argv[1] 指到 ./fixtures/ws-fake.mjs 物化出来的临时目录里，
// 它就会去 require 那个假 ws（为什么落在临时目录而不是仓库里，见该文件头部注释）。

import { DEFAULT_CONFIG } from '../lib/config.js'
import { createStats } from '../lib/stats.js'
import { state, FakeWebSocket, fakeArgv1 } from './fixtures/ws-fake.mjs'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

// `resolveWebSocket()` 在 installSendTiming() 被调用时才读 argv[1]，所以整个测试期间
// 都让 argv[1] 落在 fixture 目录里，最后再复原。
const originalArgv1 = process.argv[1]
process.argv[1] = fakeArgv1
const { installSendTiming } = await import('../lib/ws-timing.js')

const BIG_TEXT = '中'.repeat(40000) // 120000 字节，过 SEND_MIN_BYTES
const BIG_BUFFER = Buffer.alloc(100000, 7)
const BIG_ARRAYBUFFER = new ArrayBuffer(100000)

// 假 ws 和真 ws 一样是异步回调（queueMicrotask / nextTick），记账发生在回调里，
// 所以断言前必须让出一个宏任务。
const flush = () => new Promise((r) => setImmediate(r))

function makeDeps(overrides = {}) {
  const stats = createStats()
  const disposers = []
  state.calls.length = 0
  return {
    deps: { stats, config: { ...DEFAULT_CONFIG, ...overrides }, log: () => {}, disposers },
    stats,
    disposers,
  }
}

const lastFrame = () => state.calls[state.calls.length - 1]
const lastBytes = (stats) => stats.render.sends.at(-1)?.bytes

// ---- 安装与还原 ----
{
  const nativeSend = FakeWebSocket.prototype.send
  const { deps } = makeDeps()
  const installed = installSendTiming(deps)
  check('install: returns true when ws resolves', installed === true, String(installed))
  check('install: replaces prototype send', FakeWebSocket.prototype.send !== nativeSend)
  check('install: registers a disposer', deps.disposers.length === 1, String(deps.disposers.length))
  deps.disposers[0]()
  check('dispose: restores the native send', FakeWebSocket.prototype.send === nativeSend)
  // 被别人后来包过时，disposer 不得把别人的 wrapper 一起抹掉
  const mine = FakeWebSocket.prototype.send
  FakeWebSocket.prototype.send = function thirdParty(data) { return mine.call(this, data) }
  deps.disposers[0]()
  check('dispose: skips when a later wrapper owns send', FakeWebSocket.prototype.send !== nativeSend)
  FakeWebSocket.prototype.send = nativeSend
}

// ---- 1. 二进制帧的字节数 ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()

  socket.send(BIG_BUFFER)
  await flush()
  check('Buffer frame: recorded', stats.render.sends.length === 1, `n=${stats.render.sends.length}`)
  check('Buffer frame: bytes = 100000', lastBytes(stats) === 100000, String(lastBytes(stats)))

  socket.send(BIG_ARRAYBUFFER)
  await flush()
  check('ArrayBuffer frame: recorded (旧实现整条不进环)', stats.render.sends.length === 2)
  check('ArrayBuffer frame: bytes is finite', Number.isFinite(lastBytes(stats)), String(lastBytes(stats)))
  check('ArrayBuffer frame: bytes = 100000', lastBytes(stats) === 100000, String(lastBytes(stats)))

  socket.send(new Uint8Array(100000))
  await flush()
  check('TypedArray frame: bytes = 100000', lastBytes(stats) === 100000, String(lastBytes(stats)))

  socket.send(new DataView(BIG_ARRAYBUFFER))
  await flush()
  check('DataView frame: bytes = 100000', lastBytes(stats) === 100000, String(lastBytes(stats)))

  // 多字节 TypedArray：`.length` 是元素数，旧实现按它记账 → 160000 字节只算成 20000，
  // 低于 SEND_MIN_BYTES，整条不进环。
  socket.send(new Float64Array(20000))
  await flush()
  check('Float64Array frame: bytes = 160000 (旧实现按元素数记成 20000)', lastBytes(stats) === 160000, String(lastBytes(stats)))

  const allFinite = stats.render.sends.every((e) => Number.isFinite(e.bytes))
  check('no NaN in the whole ring', allFinite, JSON.stringify(stats.render.sends.map((e) => e.bytes)))
  deps.disposers[0]()
}

// ---- 2. 字符串按 UTF-8 字节数（防回归：旧实现这一支本来是对的） ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  socket.send(BIG_TEXT)
  await flush()
  const entry = stats.render.sends.at(-1)
  check('CJK string: bytes = utf8 length (120000)', entry?.bytes === 120000, String(entry?.bytes))
  check('CJK string: records a timing pair', typeof entry?.t === 'number' && typeof entry?.sentAt === 'number')
  check('CJK string: sentAt >= t', (entry?.sentAt ?? 0) >= (entry?.t ?? Infinity))
  deps.disposers[0]()
}

// ---- 3. 小帧原样透传，不进环 ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  const cb = () => {}
  socket.send('ping', cb)
  await flush()
  check('small frame: not recorded', stats.render.sends.length === 0, `n=${stats.render.sends.length}`)
  check('small frame: original callback passed through untouched', lastFrame()?.[1] === cb)
  deps.disposers[0]()
}

// ---- 4. 认不出形状的对象：按小帧透传，不进环也不记错数 ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  socket.send(new Blob([BIG_BUFFER]))
  await flush()
  check('Blob frame: passed through, not recorded', stats.render.sends.length === 0, `n=${stats.render.sends.length}`)
  check('Blob frame: still handed to the native send', state.calls.length === 1, `calls=${state.calls.length}`)
  socket.send({ weird: true })
  await flush()
  check('unknown object: not recorded', stats.render.sends.length === 0, `n=${stats.render.sends.length}`)
  check('unknown object: native call count grows', state.calls.length === 2, `calls=${state.calls.length}`)
  deps.disposers[0]()
}

// ---- 5. (data, cb) 两参形态：回调必须被调到（旧实现丢掉它） ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  let received = 'never-called'
  socket.send(BIG_BUFFER, (error) => { received = error === void 0 ? 'ok' : 'error' })
  await flush()
  check('(data, cb) form: wrapper passed as cb', typeof lastFrame()?.[1] === 'function')
  check('(data, cb) form: original callback still invoked', received === 'ok', received)
  check('(data, cb) form: recorded once', stats.render.sends.length === 1, `n=${stats.render.sends.length}`)
  check('(data, cb) form: options slot not polluted', lastFrame().length === 2, `args=${lastFrame().length}`)
  deps.disposers[0]()
}

// ---- 6. (data, options, cb) 三参形态 ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  let invoked = false
  socket.send(BIG_BUFFER, { binary: true }, () => { invoked = true })
  await flush()
  const frame = lastFrame()
  check('(data, options, cb) form: options preserved', frame?.[1]?.binary === true)
  check('(data, options, cb) form: wrapper passed as cb', typeof frame?.[2] === 'function')
  check('(data, options, cb) form: original callback invoked', invoked === true)
  check('(data, options, cb) form: recorded', stats.render.sends.length === 1, `n=${stats.render.sends.length}`)
  deps.disposers[0]()
}

// ---- 7. 无回调的大帧：仍要进环，且不得凭空触发回调 ----
{
  const { deps, stats } = makeDeps()
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  socket.send(BIG_BUFFER)
  await flush()
  check('no-callback big frame: recorded', stats.render.sends.length === 1, `n=${stats.render.sends.length}`)
  check('no-callback big frame: bytes finite', Number.isFinite(lastBytes(stats)), String(lastBytes(stats)))
  check('no-callback big frame: original data intact', lastFrame()[0] === BIG_BUFFER)
  check('no-callback big frame: one native call only', state.calls.length === 1, `calls=${state.calls.length}`)
  deps.disposers[0]()
}

// ---- 8. 环有界 ----
{
  const { deps, stats } = makeDeps({ keepRecent: 3 })
  installSendTiming(deps)
  const socket = new FakeWebSocket()
  for (let i = 0; i < 10; i++) { socket.send(BIG_BUFFER); await flush() }
  check('ring bounded by keepRecent', stats.render.sends.length === 3, `n=${stats.render.sends.length}`)
  deps.disposers[0]()
}

process.argv[1] = originalArgv1
process.exit(failures === 0 ? 0 : 1)
