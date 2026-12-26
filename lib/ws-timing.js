// 服务端发送链路计时：把「服务端产出之后」拆成三段。
//
//   stream-server 调用 send 的时刻（queuedAt）  ← 之前是写队列等待
//   send 回调（sentAt）                          ← 之间是 JSON 序列化之后的 deflate + 写入
//   客户端 message 的 event.timeStamp             ← 之间是网络 + 浏览器 inflate
//
// 这是响应腿唯一能拆开的办法：`stream-server` 的 `this.writes` 是跨逻辑流的串行
// 队列，control 基线会挡住 follow，光看客户端只能看到「帧很晚到」，看不出是在等
// 队列还是在 deflate。
//
// 只依赖 `stats/config/log/disposers`，**不依赖 sessionController**；所以它在
// render-timing.js 的 controller 能力门禁之前安装，页面计时点全都装不上时它仍
// 可以工作。无法解析 `ws` 时静默跳过（不影响其它计时点）。

import { createRequire } from 'node:module'

import { dshPackageJsonCandidates } from './dsh-root.js'

/** 只记录足够大的帧，避免把心跳/控制帧灌进环。 */
const SEND_MIN_BYTES = 65536

/** 从 dsh 安装根解析 ws：插件自己的依赖树里没有它。 */
function resolveWebSocket() {
  for (const candidate of dshPackageJsonCandidates()) {
    try {
      const mod = createRequire(candidate)('ws')
      const WebSocket = mod?.WebSocket ?? mod
      if (typeof WebSocket?.prototype?.send === 'function') return WebSocket
    } catch { /* 换下一个候选 */ }
  }
  return null
}

/**
 * 安装 ws.send 计时。
 *
 * @param deps - 只读依赖（stats/config/log/disposers）
 * @returns 是否安装成功
 */
export function installSendTiming(deps) {
  const { stats, config, log, disposers } = deps
  const WebSocket = resolveWebSocket()
  if (WebSocket === null) {
    log('render timing: ws.send timing unavailable')
    return false
  }
  const proto = WebSocket.prototype
  const original = proto.send
  const record = (entry) => {
    const sends = stats.render.sends
    sends.push(entry)
    if (sends.length > config.keepRecent) sends.splice(0, sends.length - config.keepRecent)
  }

  // 帧的线上传输字节数。字符串那一支（`Buffer.byteLength(data, 'utf8')`）旧实现就是对的，
  // 这里不动；问题全在第二支 `(data?.length ?? 0)`（issue #2）：Buffer / Uint8Array 的
  // `.length` 恰好等于字节数，所以看起来没事，但
  //   · ArrayBuffer / DataView 没有 `length` → 归 0 → `0 < 65536` 成立 → 这条 100 KB
  //     的大帧**整条不进环**，sends 里查不到它（不是记成 NaN，是根本不记）；
  //   · 多字节 TypedArray 按元素数算 → `new Float64Array(20000)` 线上是 160000 字节，
  //     `.length` 只有 20000，同样过不了阈值。
  // 形状认不出来时返回 0，跟小帧一起透传给原生 send —— 宁可少记一条，也不要记进一个
  // 错误的字节数去污染聚合值。Blob 因此不进环（issue 建议的 `data.size` 没采纳，理由见 PR）。
  const byteSizeOf = (data) => {
    if (typeof data === 'string') return Buffer.byteLength(data, 'utf8')
    if (ArrayBuffer.isView(data)) return data.byteLength // Buffer / TypedArray / DataView
    if (data instanceof ArrayBuffer) return data.byteLength
    if (data && typeof data.byteLength === 'number') return data.byteLength
    return 0
  }

  function send(data, options, callback) {
    const size = byteSizeOf(data)
    if (size < SEND_MIN_BYTES) return original.call(this, data, options, callback)
    // ws 的签名有 (data, cb) 与 (data, options, cb) 两种：回调可能在第 2 个参数上。
    const cb = typeof options === 'function' ? options : callback
    const queuedAt = Date.now()
    const done = (error) => {
      record({ t: queuedAt, sentAt: Date.now(), bytes: size })
      if (typeof cb === 'function') cb(error)
    }
    if (typeof options === 'function') return original.call(this, data, done)
    return original.call(this, data, options, done)
  }

  proto.send = send
  // 只有仍是我们装的那一层才还原：别人后来包过的话，不能把他们的 wrapper 抹掉。
  disposers.push(() => { if (proto.send === send) proto.send = original })
  return true
}
