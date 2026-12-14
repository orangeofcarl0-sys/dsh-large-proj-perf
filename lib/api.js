// webServer API：/dsh-large-proj-perf/api（stats / config），回环 + 同源校验

import { performance } from 'node:perf_hooks'
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8'

import { API_BODY_LIMIT_BYTES, PERF_BODY_LIMIT_BYTES } from './constants.js'
import { DEFAULT_CONFIG, NS } from './config.js'
import { turnOutlineIndexOf, turnOutlinePreviewsOf } from './turn-outline-slice.js'

const API_PREFIX = '/dsh-large-proj-perf/api'

// 仅回环地址 + 同源（Host/Origin/sec-fetch-site 三重校验），LAN 不可达
const isTrusted = (request) => {
  try {
    const host = request.headers && request.headers.host
    if (typeof host !== 'string' || host === '') return false
    const hostUrl = new URL('http://' + host)
    const hostname = hostUrl.hostname
    const loopback = hostname === 'localhost' || hostname === '[::1]'
      || (hostname.split('.').length === 4 && hostname.split('.')[0] === '127'
        && hostname.split('.').every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255))
    if (!loopback) return false
    if (request.headers['sec-fetch-site'] === 'cross-site') return false
    const origin = request.headers.origin
    if (origin === void 0) return true
    return new URL(origin).host === hostUrl.host
  } catch { return false }
}

const readBody = (req, limit = API_BODY_LIMIT_BYTES) => new Promise((resolve, reject) => {
  let data = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => {
    data += chunk
    if (data.length > limit) { reject(new Error('body too large')); req.destroy() }
  })
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (e) { reject(e) } })
  req.on('error', reject)
})

const writeJson = (res, status, obj) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

/**
 * 安装插件自有 API。
 *
 * @param deps - 只读依赖（见 context.js）
 * @param runtime - 晚绑定槽。**必须在每次请求时**通过它取 backfill 句柄——
 *   在装配时解构会重现 v1.9.0 及之前的晚绑定 bug（webServer 先于
 *   sessionPersistence 就绪，解构到的是 undefined，之后永不更新）。
 */
export function installApi(deps, runtime) {
  const { ctx, config, stats, logErr, safeGet, setConfigValue, disposers } = deps
  const webServer = safeGet(ctx, 'webServer')
  if (!webServer || typeof webServer.register !== 'function') return

  const off = webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      if (!isTrusted(req)) return writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
      let method = ''
      try { method = new URL(req.url || '/', 'http://dsh.internal').pathname.slice(API_PREFIX.length + 1) } catch { method = '' }
      if (!method || method.includes('/')) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown method' } })

      try {
        if (method === 'stats.get') return writeJson(res, 200, { ok: true, value: stats })

        if (method === 'stats.reset') {
          // 复位清单只有一处（stats.js 的 createStats().reset），避免 api 与
          // 统计树两处漂移。patches / dshVersion 是安装状态，刻意保留。
          stats.reset()
          return writeJson(res, 200, { ok: true })
        }

        if (method === 'config.get') return writeJson(res, 200, { ok: true, value: config })

        // turnOutline 增量读取：索引 + 可见窗口预览。上游 turnOutline 的 wire
        // 仍保持全量（兼容旧客户端）；这两个端点是给「索引 + 按需预览」客户端
        // 用的服务端契约，见 docs/OPTIMIZATION-DEEP-DIVE.md §1.5。
        if (method === 'turnOutline.index' || method === 'turnOutline.previews') {
          const payload = await readBody(req)
          const sessionId = payload?.sessionId
          if (typeof sessionId !== 'string' || sessionId === '') {
            return writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
          }
          const query = safeGet(ctx, 'sessionQuery')
          if (query === undefined || typeof query.observeSession !== 'function') {
            return writeJson(res, 500, { ok: false, error: { code: 'unavailable', message: 'sessionQuery is unavailable' } })
          }
          let observation
          try {
            observation = await query.observeSession(sessionId, { projectionMode: 'all' })
            const snapshot = observation?.projections
            const state = snapshot?.values?.turnOutline
            if (state === undefined) {
              return writeJson(res, 404, { ok: false, error: { code: 'projection-unavailable', message: 'turnOutline is not registered or the session is missing' } })
            }
            const asOfSeq = snapshot.asOfSeq ?? null
            if (method === 'turnOutline.index') {
              return writeJson(res, 200, { ok: true, value: { asOfSeq, turns: turnOutlineIndexOf(state) } })
            }
            const sliced = turnOutlinePreviewsOf(state, payload?.fromTurn, payload?.toTurn)
            if (!sliced.ok) {
              return writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: sliced.reason } })
            }
            return writeJson(res, 200, { ok: true, value: { asOfSeq, previews: sliced.previews } })
          } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
              return writeJson(res, 404, { ok: false, error: { code: 'session-not-found', message: `session ${sessionId} not found` } })
            }
            throw error
          } finally {
            try { observation?.[Symbol.dispose]?.() } catch { /* already disposed */ }
          }
        }

        // 浏览器样本回传（lib/client.js）。与 debug.fork 同样只在诊断模式下存在。
        if (method === 'perf.report') {
          if (!config.renderTiming) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'perf endpoints disabled (set renderTiming=true)' } })
          const payload = await readBody(req, PERF_BODY_LIMIT_BYTES)
          const samples = Array.isArray(payload?.samples) ? payload.samples : []
          const render = stats.render
          let accepted = 0
          for (const sample of samples) {
            // 只接受字段形状正确的对象，其余计入 dropped（防止客户端漂移后把 stats 撑坏）
            if (sample === null || typeof sample !== 'object' || typeof sample.kind !== 'string') {
              render.dropped += 1
              continue
            }
            render.clients.push(sample)
            accepted += 1
          }
          if (render.clients.length > config.keepRecent) {
            render.clients.splice(0, render.clients.length - config.keepRecent)
          }
          render.reports += 1
          return writeJson(res, 200, { ok: true, value: { accepted, total: render.clients.length } })
        }

        // 调试观测面：直接调 SessionStore.prototype.fork（零拷贝补丁的唯一挂载点）。
        // dsh 0.2.2 起服务端 session/fork RPC 改走 agents.create({seed})，不再经过
        // 该方法，因此 HTTP 侧常规路径测不到补丁；此端点仅用于运行时测量。
        if (method === 'debug.fork') {
          if (!config.debugApi) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'debug endpoints disabled (set debugApi=true)' } })
          const payload = await readBody(req)
          const sessionId = payload?.sessionId
          if (typeof sessionId !== 'string' || sessionId === '') return writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
          const store = ctx.sessions
          if (store === void 0 || typeof store.fork !== 'function') return writeJson(res, 500, { ok: false, error: { code: 'unavailable', message: 'ctx.sessions.fork is unavailable' } })
          const t0 = performance.now()
          const child = store.fork(sessionId)
          const ms = performance.now() - t0
          const last = stats.forkRecent.at(-1)
          return writeJson(res, 200, { ok: true, value: { childId: child?.id ?? null, wallMs: ms, record: last ?? null } })
        }

        if (method === 'debug.projectionCache') {
          if (!config.debugApi) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'debug endpoints disabled (set debugApi=true)' } })
          // 只读探针：SessionProjectionCache 没有公开的 size/stats 接口，table 是
          // 存储域的 KvTable（size/entries/keys），这里只读不删，供多会话测量判断
          // 投影行是否值得做字节预算。
          const cache = ctx.get('sessionProjectionCache')
          const table = cache?.table
          if (table === void 0 || typeof table.entries !== 'function') {
            return writeJson(res, 500, { ok: false, error: { code: 'unavailable', message: 'sessionProjectionCache.table is unavailable' } })
          }
          let rows = 0
          let bytes = 0
          const top = []
          for (const [id, record] of table.entries()) {
            let size = 0
            try { size = Buffer.byteLength(JSON.stringify(record), 'utf8') } catch { size = 0 }
            rows += 1
            bytes += size
            top.push({ id, bytes: size })
          }
          top.sort((a, b) => b.bytes - a.bytes)
          return writeJson(res, 200, { ok: true, value: { rows, bytes, top: top.slice(0, 10) } })
        }

        if (method === 'debug.sessions') {
          if (!config.debugApi) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'debug endpoints disabled (set debugApi=true)' } })
          // 只读盘点：不要调用 snapshotEvents()/deriveMessages()/surface——这些会
          // 分配并缓存数组，观测本身就会改变被测量的内存。这里只读长度与引用。
          const arrayLength = (value) => Array.isArray(value) ? value.length : null
          const agents = ctx.get('agents')
          const sessions = ctx.sessions
          const query = ctx.get('sessionQuery')
          const persistence = ctx.get('sessionPersistence')

          const liveSessions = typeof sessions?.list === 'function' ? sessions.list() : []
          const liveById = new Map(liveSessions.map((session) => [session.id, session]))
          const sessionRows = liveSessions.map((session) => ({
            id: session.id,
            seq: typeof session.seq === 'number' ? session.seq : null,
            logEvents: arrayLength(session.log),
            hasEventsSnapshot: session.eventsSnapshot !== undefined,
            derivedMessages: arrayLength(session.derived),
            inheritedEventCount: typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : null,
          }))

          const liveAgents = typeof agents?.list === 'function' ? agents.list() : []
          const agentRows = liveAgents.map((agent) => ({
            id: agent.id ?? agent.session?.id ?? null,
            status: agent.status ?? null,
            hasSession: agent.session !== undefined,
            sessionInStore: agent.session === undefined ? null : liveById.get(agent.id) === agent.session,
          }))

          const cache = query?._observations?.cache
          const cacheRows = []
          const cacheEventArrays = new Set()
          let cacheEvents = 0
          if (cache instanceof Map) {
            for (const [id, entry] of cache) {
              const events = arrayLength(entry?.events)
              cacheEvents += events ?? 0
              if (Array.isArray(entry?.events)) cacheEventArrays.add(entry.events)
              const live = liveById.get(id)
              cacheRows.push({
                id,
                refs: entry?.refs ?? null,
                events,
                preparedLogEvents: arrayLength(entry?.session?.log),
                sameSessionObject: live !== undefined && entry?.session === live,
                sharedFirstEvent: live !== undefined && Array.isArray(entry?.events) && Array.isArray(live.log)
                  ? entry.events[0] === live.log[0]
                  : null,
              })
            }
          }

          const memo = persistence?.coldLogMemo
          const memoRows = []
          let memoEvents = 0
          if (memo instanceof Map) {
            for (const [id, value] of memo) {
              const events = arrayLength(value?.events)
              memoEvents += events ?? 0
              memoRows.push({
                id,
                events,
                sameArrayAsObservation: Array.isArray(value?.events) && cacheEventArrays.has(value.events),
              })
            }
          }

          return writeJson(res, 200, {
            ok: true,
            value: {
              sessions: sessionRows,
              agents: agentRows,
              observationCache: { entries: cacheRows, totalEvents: cacheEvents },
              coldLogMemo: { entries: memoRows, totalEvents: memoEvents },
            },
          })
        }

        if (method === 'debug.heap') {
          if (!config.debugApi) return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'debug endpoints disabled (set debugApi=true)' } })
          // 只读 v8 统计，不触发 GC、不分配大数组。
          return writeJson(res, 200, {
            ok: true,
            value: {
              process: process.memoryUsage(),
              v8: getHeapStatistics(),
              spaces: getHeapSpaceStatistics(),
            },
          })
        }

        if (method === 'config.set') {
          const payload = await readBody(req)
          const beforeBackfillOnBoot = config.backfillOnBoot
          if (payload && typeof payload === 'object') {
            for (const key of Object.keys(DEFAULT_CONFIG)) {
              if (key in payload) setConfigValue(key, payload[key])
            }
          }
          // 启动定时器只触发一次；过后才打开 backfillOnBoot 的，立即补跑一次扫描。
          // 句柄必须**此刻**从 runtime 取——装配时它还不存在。
          const backfill = runtime.backfill.get()
          if (!beforeBackfillOnBoot && config.backfillOnBoot && backfill?.isFired()) {
            Promise.resolve(backfill.backfillColdSessions())
              .catch((e) => logErr(`backfill scan failed: ${String(e?.message ?? e)}`))
          }
          try {
            const settings = ctx.get('settings')
            if (settings && typeof settings.update === 'function') await settings.update(NS, { ...config })
          } catch { /* 内存态已生效 */ }
          return writeJson(res, 200, { ok: true, value: config })
        }

        return writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown method' } })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: { code: 'rejected', message: String(error?.message ?? error) } })
      }
    },
  })
  if (typeof off === 'function') disposers.push(off)
}
