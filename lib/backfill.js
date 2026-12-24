// 冷会话缓存补行（默认关，dsh 0.3）
//
// 磁盘缺投影缓存行的大会话流式补写（fold 官方 jsonl 日志 -> cache rows）。
// 解码按 zstd frame 逐帧异步进行、帧间让出事件循环；折叠按 chunkSize 让出；
// 会话之间也各让出一次。默认关：它仍是「读全量日志 + 折全部单元」的重活，
// 需要时再开。
//
// 0.3 的投影状态定义在 `sessionData.states.entries`（entry.def 含 init/apply/
// stateVersion/stateSchema），缓存行写 `sessionProjectionCache.put`（identity
// 与 `cacheIdentityOf` 一致）。文件名：v0 = session.jsonl；vN = session.vN.jsonl；
// 压缩后缀 .zstd。

import { performance } from 'node:perf_hooks'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'

import { BACKFILL_DELAY_MS } from './constants.js'

// zstd frame 边界扫描（与上游 scanZstdFrames 的语义一致：按 RFC 8878 走帧头 +
// block 链，遇到不完整的尾帧就把它当 torn 起点）。上游那个是包内私有函数，
// 这里复刻一份只够「逐帧独立解压」用的最小实现。
const ZSTD_MAGIC = 0xFD2FB528

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`corrupt zstandard log: invalid frame magic at byte ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`corrupt zstandard log: reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`corrupt zstandard log: reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

// 逐帧解压器：每帧是独立可解码单元。使用 promisify(zstdDecompress) 避免同步解压
// 阻塞事件循环；帧间让出由调用方控制。
function createFrameDecoder() {
  const zstdDecompressAsync = promisify(zstdDecompress)
  return {
    async *decode(buffer, frames) {
      for (const frame of frames) {
        yield await zstdDecompressAsync(buffer.subarray(frame.start, frame.end))
      }
    },
  }
}

const LOG_NAME_RE = /^session(\.v\d+)?\.jsonl(\.zstd)?$/

// 0.3 fold 单元：sessionData.states.entries。只取活跃且可持久化的单元
// （有 stateVersion 与 stateSchema 才会被上游 decodeRows 接受）。
function resolveFoldUnits(ctx) {
  const data = ctx?.get?.('sessionData')
  const entries = data?.states?.entries
  if (entries === undefined || entries === null || typeof entries.values !== 'function') return null
  const units = []
  for (const [key, entry] of entries) {
    const def = entry?.def
    if (def === undefined) continue
    if (typeof entry.refs === 'number' && entry.refs === 0) continue
    if (typeof def.init !== 'function' || typeof def.apply !== 'function') continue
    if (!Number.isSafeInteger(def.stateVersion) || def.stateVersion < 0) continue
    if (def.stateSchema === undefined || def.stateSchema === null) continue
    units.push([key ?? def.key, entry])
  }
  return units
}

// 先找 inherited end-seed marker 的 seq（= inheritedEventCount）：它决定
// cut 敏感的 state 定义（schedule / subagentCatalog / permissions 等）的 init 参数。
function findInheritedMarkerSeq(content) {
  let pos = content.indexOf('\n')
  if (pos === -1) return void 0
  let marker
  for (;;) {
    const nl = content.indexOf('\n', pos + 1)
    const line = nl === -1 ? content.slice(pos + 1) : content.slice(pos + 1, nl)
    if (line.includes('end-seed')) {
      try {
        const ev = JSON.parse(line)
        if (ev?.type === 'session/end-seed' && ev.data?.inherited === true && Number.isInteger(ev.seq)) marker = ev.seq
      } catch { /* 损坏行忽略 */ }
    }
    if (nl === -1) break
    pos = nl
  }
  return marker
}

export function createBackfill(deps) {
  const { ctx, config, stats, log, logErr, sessionLogOffset, yieldLoop, cacheIdentityOf } = deps

  let running = false
  let fired = false

  const markFired = () => { fired = true }
  const isFired = () => fired

  const resolveSessionsRoot = () => {
    try {
      // dsh 0.3/0.4：app-boot 在根 context 提供 `dshHomePath` 函数，它按
      // DSH_HOME（或默认 ~/.dsh）解析出 `<home>/sessions`——与
      // session-persistence-jsonl 的 `root: dshHomePath('sessions')` 完全一致。
      const homePath = deps.safeGet(ctx, 'dshHomePath')
      if (typeof homePath === 'function') {
        const direct = homePath('sessions')
        if (typeof direct === 'string' && direct !== '') return direct
      }
      // 兼容测试替身/旧宿主的服务对象形状。
      const paths = deps.safeGet(ctx, 'dshHomePaths')
      const direct = paths?.sessions?.()
      if (typeof direct === 'string' && direct !== '') return direct
      const home = paths?.dshHome?.()
      if (typeof home === 'string' && home !== '') return join(home, 'sessions')
    } catch { /* 落到环境变量回退 */ }
    const envHome = process.env.DSH_HOME
    if (typeof envHome === 'string' && envHome !== '') return join(envHome, 'sessions')
    return join(homedir(), '.dsh', 'sessions')
  }

  const scanCandidates = async (sessionsRoot, readdir, stat) => {
    const candidates = []
    let projectDirs = []
    try { projectDirs = await readdir(sessionsRoot, { withFileTypes: true }) } catch { return candidates }
    for (const proj of projectDirs) {
      if (!proj.isDirectory()) continue
      let sessionDirs = []
      try { sessionDirs = await readdir(join(sessionsRoot, proj.name), { withFileTypes: true }) } catch { continue }
      for (const sd of sessionDirs) {
        if (!sd.isDirectory() || !sd.name.startsWith('session-')) continue
        let files = []
        try { files = await readdir(join(sessionsRoot, proj.name, sd.name), { withFileTypes: true }) } catch { continue }
        for (const f of files) {
          if (!f.isFile() || !LOG_NAME_RE.test(f.name)) continue
          const p = join(sessionsRoot, proj.name, sd.name, f.name)
          try {
            const st = await stat(p)
            if (st.size >= config.backfillMinBytes && st.size <= config.backfillMaxBytes) {
              candidates.push({ id: sd.name, path: p, size: st.size })
            }
          } catch { /* 文件消失等竞争：跳过 */ }
        }
      }
    }
    return candidates.sort((a, b) => b.size - a.size)
  }

  // 读冷日志（直读磁盘文件，支持多帧 zstd）。
  const readColdLog = async (cand) => {
    if (typeof cand.path !== 'string' || cand.path === '') return void 0
    const { readFile } = await import('node:fs/promises')
    const buf = await readFile(cand.path)
    let text
    if (cand.path.endsWith('.zstd')) {
      const { frames } = scanZstdFrames(buf)
      const chunks = []
      const decoder = createFrameDecoder()
      let n = 0
      if (frames.length > 0) {
        for await (const plaintext of decoder.decode(buf, frames)) {
          chunks.push(plaintext)
          if (++n % 8 === 0) await yieldLoop()
        }
      }
      text = Buffer.concat(chunks).toString('utf8')
    } else {
      text = buf.toString('utf8')
    }
    const firstNl = text.indexOf('\n')
    if (firstNl === -1) return void 0
    let meta
    try { meta = JSON.parse(text.slice(0, firstNl)) } catch { return void 0 }
    if (typeof meta?.id !== 'string' || typeof meta?.createdAt !== 'number' || typeof meta?.isSeeded !== 'boolean') return void 0
    return { content: text, meta }
  }

  // 逐行折叠冷日志到各 unit 的 init 状态。跳过首行 header、空行与损坏行；
  // 每 chunkSize 行让出一次。
  const foldLogLines = async (content, meta, inheritedEventCount, units) => {
    const states = new Map(units.map(([key, entry]) => [key, entry.def.init(meta, inheritedEventCount)]))
    let folded = 0
    let lastSeq = -1
    let pos = content.indexOf('\n')
    if (pos === -1) return { folded: 0, lastSeq: -1, states }
    let chunkLeft = config.chunkSize
    const advance = async () => {
      if (--chunkLeft > 0) return
      chunkLeft = config.chunkSize
      await yieldLoop()
    }
    for (;;) {
      const nl = content.indexOf('\n', pos + 1)
      const line = nl === -1 ? content.slice(pos + 1) : content.slice(pos + 1, nl)
      if (line !== '') {
        let ev
        try { ev = JSON.parse(line) } catch { /* 非事件行/损坏行：跳过 */ }
        if (ev !== void 0 && Number.isInteger(ev?.seq)) {
          lastSeq = ev.seq
          for (const [key, entry] of units) {
            states.set(key, entry.def.apply(states.get(key), ev))
          }
          folded += 1
          await advance()
        }
      }
      if (nl === -1) break
      pos = nl
    }
    return { folded, lastSeq, states }
  }

  const backfillOne = async (cand, deps) => {
    const { cache, putCacheRow } = deps
    if (ctx.sessions?.get?.(cand.id) !== void 0) { stats.backfillSkipped += 1; return false }
    const cold = await readColdLog(cand)
    if (cold === void 0) return false
    const { meta, content } = cold
    const units = deps.resolveUnits()
    if (units === null) { stats.backfillSkipped += 1; return false }
    if (units.length === 0) return false

    const markerSeq = findInheritedMarkerSeq(content)
    const cut = markerSeq !== undefined ? sessionLogOffset(markerSeq) : sessionLogOffset(0)
    const existing = typeof cache.recordFor === 'function' ? cache.recordFor(cand.id, cacheIdentityOf(meta, cut)) : void 0
    const existingSeq = existing === void 0
      ? -1
      : Math.min(...Object.values(existing.rows ?? {}).map((r) => r?.seq ?? -1))
    if (existing !== void 0 && !Number.isFinite(existingSeq)) { stats.backfillSkipped += 1; return false }

    const t0 = performance.now()
    const { folded, lastSeq, states } = await foldLogLines(content, meta, cut, units)
    if (folded === 0) return false
    // 已有行的水位已经追上日志末尾 → 无需重写。
    if (existingSeq >= lastSeq) { stats.backfillSkipped += 1; return false }
    const rows = {}
    for (const [key, entry] of units) {
      rows[key] = { ver: entry.def.stateVersion, seq: lastSeq, val: states.get(key) }
    }
    await putCacheRow.call(cache, cand.id, cacheIdentityOf(meta, cut), rows)
    stats.backfilled += 1
    const entry = { t: Date.now(), id: cand.id, events: folded, ms: Math.round(performance.now() - t0), size: cand.size }
    stats.backfill.push(entry)
    if (stats.backfill.length > config.keepRecent) stats.backfill.splice(0, stats.backfill.length - config.keepRecent)
    log(`backfilled ${cand.id}: ${folded} events in ${entry.ms}ms (${(cand.size / 1048576).toFixed(1)}MB log)`)
    return true
  }

  async function backfillColdSessions() {
    if (!config.backfillOnBoot) return
    if (running) return
    running = true
    try {
      await backfillColdSessionsInner()
    } finally {
      running = false
    }
  }

  async function backfillColdSessionsInner() {
    const cache = deps.safeGet(ctx, 'sessionProjectionCache')
    if (!cache || typeof cache.put !== 'function' || typeof cache.recordFor !== 'function') {
      log('backfill: sessionProjectionCache.put/recordFor unavailable; skipped'); return
    }
    const units = resolveFoldUnits(ctx)
    if (units === null) {
      log('backfill: sessionData.states.entries unavailable; skipped'); return
    }
    if (units.length === 0) { log('backfill: no persisted state units active; skipped'); return }
    const sessionsRoot = resolveSessionsRoot()
    if (sessionsRoot === '') { log('backfill: sessions root not resolvable; skipped'); return }
    const { readdir, stat } = await import('node:fs/promises')
    const candidates = await scanCandidates(sessionsRoot, readdir, stat)
    const runDeps = { cache, putCacheRow: cache.put, resolveUnits: () => units }
    for (const cand of candidates.slice(0, config.backfillMaxSessions)) {
      try {
        await backfillOne(cand, runDeps)
      } catch (error) {
        logErr(`backfill failed for ${cand.id}: ${String(error?.message ?? error)}`)
      }
      await yieldLoop()
    }
  }

  // 启动延迟调度：返回取消函数。index.js 挂到 disposers；测试可传短延迟或
  // 直接调用 backfillColdSessions()。
  const schedule = (delayMs = BACKFILL_DELAY_MS) => {
    let timer = setTimeout(() => {
      timer = null
      markFired()
      Promise.resolve(backfillColdSessions())
        .catch((e) => logErr(`backfill scan failed: ${String(e?.message ?? e)}`))
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      if (timer !== null) { clearTimeout(timer); timer = null }
    }
  }

  return { backfillColdSessions, markFired, isFired, schedule }
}
