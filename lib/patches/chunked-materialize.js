// 补丁：分片 materialize（dsh 0.3）
//
// fork 子会话首次落盘 encodeMaterialization 一次性序列化整个 seed（60 万事件
// 501MB 单串、74 万 RangeError）。补丁改为每 materializeChunkEvents 事件一个
// zstd frame——多帧是解码端 scanZstdFrames 的原生格式，字节兼容。
//
// dsh 0.3 形态：`encodeMaterialization(meta, inheritedEventCount, events)`，
// 头帧通过原方法（events.length === 0 时只编码 header 帧）复用上游编码器，
// 不重写 header 序列化。

import { promisify } from 'node:util'
import { constants as zlibConstants, zstdCompress } from 'node:zlib'

import { sourceOf, wrapMethod } from '../patch-target.js'

const zstdCompressAsync = promisify(zstdCompress)
const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

export async function install(deps) {
  const { ctx, config, log, logErr, disposers, setPatchStatus, safeGet, isDisposed } = deps
  if (!config.chunkedMaterialize) { setPatchStatus('chunkedMaterialize', 'off'); return }
  const persistence = safeGet(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.encodeMaterialization !== 'function') {
    log('chunked materialize: encodeMaterialization not found; skipped')
    setPatchStatus('chunkedMaterialize', 'inactive'); return
  }
  // ctx.get('sessionPersistence') 经 cordis Proxy 返回 bind 过的 shadow method
  // （String 为 [native code]），签名校验永远失败。sourceOf 会沿原型链取真实源码。
  const src = sourceOf(persistence, 'encodeMaterialization')
  if (!src.includes('encodeMaterialization(meta, inheritedEventCount, events)')
    || !src.includes('const body = eventLines(events)')) {
    logErr('encodeMaterialization signature mismatch (dsh internals changed?); chunked materialize skipped')
    setPatchStatus('chunkedMaterialize', 'inactive'); return
  }

  // bind 到实例：替换函数内部会在 await 之后调用原实现，那时 this 已不可靠。
  const { installed } = wrapMethod(persistence, 'encodeMaterialization', (raw) => {
    const original = raw.bind(persistence)
    return async function (...args) {
      if (typeof isDisposed === 'function' && isDisposed()) return original(...args)
      const [meta, inheritedEventCount, events] = args
      if (events.length <= config.materializeChunkEvents || this.compression === 'none') {
        return original(...args)
      }
      const headerFrame = await original(meta, inheritedEventCount, [])
      if (typeof isDisposed === 'function' && isDisposed()) return original(...args)
      const frames = [headerFrame]
      for (let i = 0; i < events.length; i += config.materializeChunkEvents) {
        const chunk = events.slice(i, i + config.materializeChunkEvents)
        const body = chunk.map((event) => JSON.stringify(event)).join('\n') + '\n'
        frames.push(await zstdCompressAsync(Buffer.from(body), CHECKSUM_OPTIONS))
        if (i + config.materializeChunkEvents < events.length) await deps.yieldLoop()
      }
      return Buffer.concat(frames)
    }
  }, disposers)

  if (!installed) {
    setPatchStatus('chunkedMaterialize', 'inactive')
    return
  }
  setPatchStatus('chunkedMaterialize', 'active')
  log(`chunked materialize installed (chunk=${config.materializeChunkEvents} events/frame, dsh 0.3 protocol)`)
}
