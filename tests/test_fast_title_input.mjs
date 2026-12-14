// titleInput 折叠加速（dsh 0.3）的语义等价性与安装路径。
//
// 上游对每条 user/message 做 extractTextContent + 5 组全局正则。fast fold
// 只对第一条 eligible 消息拼接全文，之后逐 block 找非空白字符；含控制字符的
// 消息回退上游。测试覆盖：clean / 全空白 / 非 user / 多 block / ESC / 纯控制
// 字符，并比对 {first,count,lastSeq} 的 JSON 逐字节相等。

import { extractTextContent } from '@deepseek-ai/dsh-llm/message'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const { foldTitleInputLinear, installTitleInputFastFold } = await import('../lib/fast-title-input.js')

const HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

const OSC = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const CSI = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC = /\u001B[@-_]/gu
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const DIRECTIONAL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu
const clean = (s) => s.replace(OSC, '').replace(CSI, '').replace(ESC, '').replace(CONTROL, '').replace(DIRECTIONAL, '').replace(/\s+/gu, ' ').trim()
const normalize = (s) => clean(s).trimEnd()

const upstreamApply = (state, event) => {
  if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') return state
  const text = extractTextContent(event.data.content, { separator: '\n' })
  if (normalize(text).length === 0) return state
  return { first: state.first ?? { seq: event.seq, text }, count: state.count + 1, lastSeq: event.seq }
}
const makeDef = () => ({
  key: 'titleInput',
  stateVersion: 3,
  init: () => ({ first: null, count: 0, lastSeq: null }),
  apply: upstreamApply,
})
const upstreamFold = (events, def = makeDef()) => {
  let state = def.init(HEADER, 0)
  for (const event of events) state = def.apply(state, event)
  return state
}

const text = (value) => [{ type: 'text', text: value }]
function buildEvents(count) {
  const events = []
  let seq = 0
  for (let i = 0; i < count; i++) {
    events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'user' }, content: text(`message ${i} ${'x'.repeat(4000)}`) } })
    if (i % 10 === 0) events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'user' }, content: text('   ') } })
    if (i % 17 === 0) events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'model' }, content: text('ignored') } })
    if (i % 23 === 0) events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'user' }, content: text(`\u001B[31mred ${i}`) } })
    if (i % 29 === 0) events.push({ type: 'user/message', seq: seq++, data: { source: { kind: 'user' }, content: [{ type: 'image' }, { type: 'text', text: `after image ${i}` }] } })
    if (i % 31 === 0) events.push({ type: 'turn/start', seq: seq++, data: { turn: i } })
  }
  return events
}

// ---- fold 等价性 ----
{
  const events = buildEvents(200)
  const def = makeDef()
  const up = upstreamFold(events, def)
  const fast = foldTitleInputLinear(events, def, HEADER, 0)
  const same = JSON.stringify(up) === JSON.stringify(fast)
  check('fold: identical {first,count,lastSeq}', same,
    `count=${up.count} firstSeq=${up.first?.seq} lastSeq=${up.lastSeq}`)
  check('fold: first message keeps raw text', fast.first?.text.startsWith('message 0'), String(fast.first?.text?.length))
}

// ---- 边界：全空白 / 非 user / 纯控制字符 ----
{
  const events = [
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content: text('   ') } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'model' }, content: text('ignored') } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: text('\u0000') } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: text('ok') } },
  ]
  const def = makeDef()
  const up = upstreamFold(events, def)
  const fast = foldTitleInputLinear(events, def, HEADER, 0)
  check('edge: blank/control messages stay ineligible', JSON.stringify(up) === JSON.stringify(fast) && fast.count === 1,
    `count=${fast.count} firstSeq=${fast.first?.seq}`)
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
  const states = { entries: new Map([['titleInput', { def }]]), buildCell: originalBuild }
  const status = {}
  const disposers = []
  installTitleInputFastFold({
    ctx: { get: (name) => name === 'sessionData' ? { states } : undefined },
    config: { fastTitleInput: true },
    stats: {}, log: () => {}, logErr: () => {},
    safeGet: (ctx, name) => ctx.get(name), disposers,
    setPatchStatus: (name, value) => { status[name] = value },
  })
  check('install 0.3: active', status.fastTitleInput === 'active', JSON.stringify(status))
  check('install 0.3: live apply untouched', def.apply === upstreamApply)
  check('install 0.3: buildCell replaced', states.buildCell !== originalBuild)
  const events = buildEvents(50)
  const cell = states.buildCell(def, HEADER, 0, events)
  check('install 0.3: cell identical to upstream', JSON.stringify(cell.state) === JSON.stringify(upstreamFold(events, def)))
  check('install 0.3: observedSeq is last seq', cell.observedSeq === events.at(-1).seq)
  if (disposers.length > 0) disposers[0]()
  check('install 0.3: dispose restores buildCell', states.buildCell === originalBuild)
}

// ---- 配置关闭 ----
{
  const def = makeDef()
  const originalBuild = (d, header, cut) => ({ state: d.init(header, cut), observedSeq: -1 })
  const states = { entries: new Map([['titleInput', { def }]]), buildCell: originalBuild }
  const status = {}
  installTitleInputFastFold({
    ctx: { get: (name) => name === 'sessionData' ? { states } : undefined },
    config: { fastTitleInput: false },
    stats: {}, log: () => {}, logErr: () => {},
    safeGet: (ctx, name) => ctx.get(name), disposers: [],
    setPatchStatus: (name, value) => { status[name] = value },
  })
  check('config off: status off and buildCell untouched',
    status.fastTitleInput === 'off' && states.buildCell === originalBuild, JSON.stringify(status))
}

// ---- 性能：长会话必须显著快于上游 ----
{
  const events = buildEvents(3000)
  const def = makeDef()
  const t0 = performance.now()
  upstreamFold(events, def)
  const upMs = performance.now() - t0
  const t1 = performance.now()
  foldTitleInputLinear(events, def, HEADER, 0)
  const fastMs = performance.now() - t1
  check('perf: fast fold is at least 10x faster at 3000 x 4KB messages',
    fastMs * 10 < upMs, `upstream=${upMs.toFixed(0)}ms fast=${fastMs.toFixed(1)}ms`)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
