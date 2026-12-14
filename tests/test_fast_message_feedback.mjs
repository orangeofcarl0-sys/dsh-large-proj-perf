// messageFeedback 折叠加速（dsh 0.3）的语义等价性与安装路径。
//
// 这个优化只替换冷 buildCell；`assistant/message` 的 targets 去重从
// `includes`+整数组复制换成 `Set`+push。上游其余事件（feedback put/delete）
// 原样委托，所以测试要同时覆盖：
//   - append / 重复 id / replacement（只认 append）
//   - feedback put 更新、delete、其他会话的 feedback（忽略）
//   - 安装/卸载后 live `def.apply` 必须保持上游引用

import { isAppendSurfaceEvent, deriveEventMessage } from '@deepseek-ai/dsh-session'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const { foldMessageFeedbackLinear, installMessageFeedbackFastFold } = await import('../lib/fast-message-feedback.js')

const HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

// 上游 apply 的逐字复刻（去掉 zod parse；installer 的探针会把 feedback 事件
// 交给 mock def.apply，因此这里必须与真实投影的 items 语义一致）。
function upstreamApply(state, event) {
  switch (event.type) {
    case 'assistant/message': {
      if (!isAppendSurfaceEvent(event)) return state
      const id = deriveEventMessage(event)?.id
      if (id === undefined || state.targets.includes(id)) return state
      return { ...state, targets: [...state.targets, id] }
    }
    case 'feedback/message-put': {
      if (event.data.sessionId !== state.owner) return state
      const index = state.items.findIndex((entry) => entry.messageId === event.data.item.messageId)
      if (index < 0) return { ...state, items: [...state.items, event.data.item] }
      const items = state.items.slice()
      items[index] = event.data.item
      return { ...state, items }
    }
    case 'feedback/message-delete': {
      if (event.data.sessionId !== state.owner) return state
      const index = state.items.findIndex((entry) => entry.messageId === event.data.messageId)
      if (index < 0) return state
      return { ...state, items: state.items.filter((_entry, position) => position !== index) }
    }
    default:
      return state
  }
}

const makeDef = () => ({
  key: 'messageFeedback',
  stateVersion: 1,
  init: (header) => ({ owner: header.id, items: [], targets: [] }),
  apply: upstreamApply,
})

const upstreamFold = (events, def, header = HEADER) => {
  let state = def.init(header, 0)
  for (const event of events) state = def.apply(state, event)
  return state
}

const msg = (seq, id, text = 'x', surfaceOp = 'append') => ({
  type: 'assistant/message', seq, surfaceOp,
  data: { message: { role: 'assistant', id, content: [{ type: 'text', text }] } },
})

function buildEvents(count) {
  const events = []
  let seq = 0
  for (let i = 0; i < count; i++) {
    const id = `m${i}`
    events.push(msg(seq++, id))
    if (i % 7 === 0) events.push(msg(seq++, id))                       // 重复 → 忽略
    if (i % 11 === 0) events.push(msg(seq++, `r${i}`, 'r', { kind: 'replace', fromSeq: 0, toSeq: 0 })) // replacement → 忽略
    if (i % 13 === 0) events.push({ type: 'turn/start', seq: seq++, data: { turn: i } })
    if (i === 10) events.push({ type: 'feedback/message-put', seq: seq++, data: { sessionId: 'probe', item: { messageId: 'm10', rating: 'positive', version: '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab', createdAt: 1, updatedAt: 1 } } })
    if (i === 20) events.push({ type: 'feedback/message-put', seq: seq++, data: { sessionId: 'probe', item: { messageId: 'm10', rating: 'negative', version: '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab', createdAt: 1, updatedAt: 2 } } })
    if (i === 30) events.push({ type: 'feedback/message-delete', seq: seq++, data: { sessionId: 'probe', messageId: 'm10' } })
    if (i === 40) events.push({ type: 'feedback/message-put', seq: seq++, data: { sessionId: 'other', item: { messageId: 'm0', rating: 'positive', version: '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab', createdAt: 1, updatedAt: 1 } } })
  }
  return events
}

// ---- fold 等价性 ----
{
  const events = buildEvents(200)
  const def = makeDef()
  const up = upstreamFold(events, def)
  const fast = foldMessageFeedbackLinear(events, def, HEADER, 0)
  const same = JSON.stringify(up) === JSON.stringify(fast)
  check('fold: identical state (200 messages, dup/replacement/feedback)', same,
    `upstream targets=${up.targets.length} items=${up.items.length}`)
  check('fold: targets order preserved', same && fast.targets[0] === 'm0' && fast.targets.at(-1) === 'm199',
    `${fast.targets[0]}..${fast.targets.at(-1)}`)
  check('fold: feedback put/update/delete still applied', fast.items.length === 0,
    JSON.stringify(fast.items))
}

// ---- 空流 ----
{
  const def = makeDef()
  const up = upstreamFold([], def)
  const fast = foldMessageFeedbackLinear([], def, HEADER, 0)
  check('edge: empty stream', JSON.stringify(up) === JSON.stringify(fast))
}

// ---- 安装路径：0.3 state-map，只改 cold buildCell ----
{
  const def = makeDef()
  const originalBuild = (d, header, cut, events) => {
    let state = d.init(header, cut)
    let observedSeq = -1
    for (const event of events) { state = d.apply(state, event); observedSeq = event.seq }
    return { state, observedSeq }
  }
  const states = { entries: new Map([['messageFeedback', { def }]]), buildCell: originalBuild }
  const status = {}
  const disposers = []
  installMessageFeedbackFastFold({
    ctx: { get: (name) => name === 'sessionData' ? { states } : undefined },
    config: { fastMessageFeedback: true },
    stats: {},
    log: () => {},
    logErr: () => {},
    safeGet: (ctx, name) => ctx.get(name),
    disposers,
    setPatchStatus: (name, value) => { status[name] = value },
  })
  check('install 0.3: active', status.fastMessageFeedback === 'active', JSON.stringify(status))
  check('install 0.3: live apply untouched', def.apply === upstreamApply)
  check('install 0.3: buildCell replaced', states.buildCell !== originalBuild)
  const events = buildEvents(50)
  const cell = states.buildCell(def, HEADER, 0, events)
  const up = upstreamFold(events, def)
  check('install 0.3: cell identical to upstream', JSON.stringify(cell.state) === JSON.stringify(up),
    `targets=${cell?.state?.targets?.length}`)
  check('install 0.3: observedSeq is last seq', cell.observedSeq === events.at(-1).seq)
  if (disposers.length > 0) disposers[0]()
  check('install 0.3: dispose restores buildCell', states.buildCell === originalBuild)
}

// ---- 配置关闭 ----
{
  const def = makeDef()
  const originalBuild = (d, header, cut, events) => ({ state: d.init(header, cut), observedSeq: -1 })
  const states = { entries: new Map([['messageFeedback', { def }]]), buildCell: originalBuild }
  const status = {}
  installMessageFeedbackFastFold({
    ctx: { get: (name) => name === 'sessionData' ? { states } : undefined },
    config: { fastMessageFeedback: false },
    stats: {}, log: () => {}, logErr: () => {}, safeGet: (ctx, name) => ctx.get(name),
    disposers: [], setPatchStatus: (name, value) => { status[name] = value },
  })
  check('config off: status off and buildCell untouched',
    status.fastMessageFeedback === 'off' && states.buildCell === originalBuild, JSON.stringify(status))
}

// ---- 性能：长会话上必须显著快于上游 ----
{
  const events = buildEvents(6000)
  const def = makeDef()
  const t0 = performance.now()
  upstreamFold(events, def)
  const upMs = performance.now() - t0
  const t1 = performance.now()
  foldMessageFeedbackLinear(events, def, HEADER, 0)
  const fastMs = performance.now() - t1
  check('perf: linear fold is at least 10x faster at 6000 messages',
    fastMs * 10 < upMs, `upstream=${upMs.toFixed(0)}ms linear=${fastMs.toFixed(1)}ms`)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
