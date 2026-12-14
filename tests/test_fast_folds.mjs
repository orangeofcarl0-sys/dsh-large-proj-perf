// buildCell 统一分发器：三 fold 组合、单次释放、探针失败隔离、晚注册。
//
// 三个 fast fold 只安装一次包装；错误/漂移只应禁用对应的 key，不能拆掉
// 其他 key 或上游 buildCell。

import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { isAppendSurfaceEvent, deriveEventMessage } from '@deepseek-ai/dsh-session'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const { installFastFolds } = await import('../lib/fast-folds.js')

const HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

// ---- 与上游语义一致的 mock defs（只用于让运行时探针通过）----
const PROMPT_PREVIEW_LIMIT = 50
const RESPONSE_PREVIEW_LIMIT = 120
function upstreamPreview(content, limit) {
  let text = ''
  let unread = false
  for (const block of content) {
    if (block.type !== 'text') continue
    if (text.length >= limit * 2) { unread = true; break }
    const clipped = block.text.length > limit * 2
    const chunk = clipped ? block.text.slice(0, limit * 2) : block.text
    text += text === '' ? chunk : ` ${chunk}`
    if (clipped) { unread = true; break }
  }
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length > limit - 1) return `${normalized.slice(0, limit - 1).trimEnd()}…`
  return unread ? `${normalized}…` : normalized
}
const EMPTY_OUTLINE = { turns: [], draft: '' }
function turnApply(state, event) {
  switch (event.type) {
    case 'turn/start': {
      const last = state.turns.at(-1)
      if (last !== void 0 && event.data.turn <= last.turn) return state
      return { turns: [...state.turns, { turn: event.data.turn, seq: event.seq, prompt: '', response: '' }], draft: '' }
    }
    case 'user/message': {
      if (event.data.source.kind !== 'user') return state
      const last = state.turns.at(-1)
      if (last === void 0 || last.prompt !== '') return state
      const prompt = upstreamPreview(event.data.content, PROMPT_PREVIEW_LIMIT)
      if (prompt === '') return state
      return { turns: [...state.turns.slice(0, -1), { ...last, prompt }], draft: state.draft }
    }
    case 'assistant/message': {
      const draft = upstreamPreview(event.data.message.content, RESPONSE_PREVIEW_LIMIT)
      if (draft === '' || draft === state.draft) return state
      return { turns: state.turns, draft }
    }
    case 'turn/end': {
      if (state.draft === '') return state
      const last = state.turns.at(-1)
      if (last === void 0 || last.response === state.draft) return { turns: state.turns, draft: '' }
      return { turns: [...state.turns.slice(0, -1), { ...last, response: state.draft }], draft: '' }
    }
    default: return state
  }
}
function feedbackApply(state, event) {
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
    default: return state
  }
}
const OSC = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const CSI = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC = /\u001B[@-_]/gu
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const DIRECTIONAL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu
const clean = (s) => s.replace(OSC, '').replace(CSI, '').replace(ESC, '').replace(CONTROL, '').replace(DIRECTIONAL, '').replace(/\s+/gu, ' ').trim()
function titleApply(state, event) {
  if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') return state
  const text = extractTextContent(event.data.content, { separator: '\n' })
  if (clean(text).trimEnd().length === 0) return state
  return { first: state.first ?? { seq: event.seq, text }, count: state.count + 1, lastSeq: event.seq }
}

const makeTurnDef = () => ({ key: 'turnOutline', stateVersion: 2, init: () => EMPTY_OUTLINE, apply: turnApply })
const makeFeedbackDef = () => ({
  key: 'messageFeedback', stateVersion: 1,
  init: (header) => ({ owner: header.id, items: [], targets: [] }), apply: feedbackApply,
})
const makeTitleDef = () => ({
  key: 'titleInput', stateVersion: 3,
  init: () => ({ first: null, count: 0, lastSeq: null }), apply: titleApply,
})

function makeDeps({ entries, config = {}, buildCell } = {}) {
  const status = {}
  const disposers = []
  const logs = []
  const originalBuildCell = buildCell ?? ((def, header, cut, events) => {
    let state = def.init(header, cut)
    let observedSeq = -1
    for (const event of events) { state = def.apply(state, event); observedSeq = event.seq }
    return { state, observedSeq }
  })
  const states = { entries: entries ?? new Map(), buildCell: originalBuildCell }
  const deps = {
    ctx: { get: (name) => name === 'sessionData' ? { states } : undefined },
    config: {
      fastTurnOutline: true, fastMessageFeedback: true, fastTitleInput: true,
      ...config,
    },
    stats: {},
    log: (...args) => logs.push(args.join(' ')),
    logErr: (...args) => logs.push('ERR ' + args.join(' ')),
    safeGet: (ctx, name) => ctx.get(name),
    disposers,
    setPatchStatus: (name, value) => { status[name] = value },
  }
  return { deps, states, status, disposers, logs, originalBuildCell }
}

const turnEvents = [
  { type: 'turn/start', seq: 0, data: { turn: 1 } },
  { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
]
const feedbackEvents = [
  { type: 'assistant/message', seq: 0, surfaceOp: 'append', data: { message: { role: 'assistant', id: 'm1', content: [{ type: 'text', text: 'x' }] } } },
]
const titleEvents = [
  { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
]

// ---- 组合安装：一次包装，三个 key 都能分发，单次 dispose 还原 ----
{
  const entries = new Map([
    ['turnOutline', { def: makeTurnDef(), refs: 1 }],
    ['messageFeedback', { def: makeFeedbackDef(), refs: 1 }],
    ['titleInput', { def: makeTitleDef(), refs: 1 }],
  ])
  const h = makeDeps({ entries })
  const defs = {
    turnOutline: entries.get('turnOutline').def,
    messageFeedback: entries.get('messageFeedback').def,
    titleInput: entries.get('titleInput').def,
  }
  installFastFolds(h.deps)
  check('combo: all three active', h.status.fastTurnOutline === 'active' && h.status.fastMessageFeedback === 'active' && h.status.fastTitleInput === 'active', JSON.stringify(h.status))
  check('combo: one wrapper installed', h.states.buildCell !== h.originalBuildCell)
  check('combo: live apply untouched', defs.turnOutline.apply === turnApply && defs.messageFeedback.apply === feedbackApply && defs.titleInput.apply === titleApply)
  const turnCell = h.states.buildCell(defs.turnOutline, HEADER, 0, turnEvents)
  check('combo: turnOutline emits turn', turnCell.state.turns[0]?.prompt === 'hello' && turnCell.observedSeq === 1, JSON.stringify(turnCell))
  const feedbackCell = h.states.buildCell(defs.messageFeedback, HEADER, 0, feedbackEvents)
  check('combo: messageFeedback targets appended', JSON.stringify(feedbackCell.state.targets) === '["m1"]')
  const titleCell = h.states.buildCell(defs.titleInput, HEADER, 0, titleEvents)
  check('combo: titleInput picks first message', titleCell.state.first?.seq === 0 && titleCell.state.count === 1)
  if (h.disposers.length > 0) h.disposers.splice(0).forEach((d) => d())
  check('combo: single dispose restores original buildCell', h.states.buildCell === h.originalBuildCell)
}

// ---- 未知 key 透传 ----
{
  const entries = new Map([['turnOutline', { def: makeTurnDef(), refs: 1 }]])
  const h = makeDeps({ entries })
  installFastFolds(h.deps)
  const otherDef = { key: 'other', init: () => 0, apply: (s) => s + 1 }
  const original = h.originalBuildCell
  let called = 0
  // 重新用可观察的 original 测一次
  const h2 = makeDeps({ entries, buildCell: (def, header, cut, events) => { called += 1; return original(def, header, cut, events) } })
  installFastFolds(h2.deps)
  const cell = h2.states.buildCell(otherDef, HEADER, 0, [{ seq: 0 }])
  check('unknown key: delegates to previous buildCell', called === 1 && cell.observedSeq === 0, `called=${called}`)
  h.disposers.splice(0).forEach((d) => d())
  h2.disposers.splice(0).forEach((d) => d())
}

// ---- 探针失败只禁用对应 key ----
{
  const badTurn = { ...makeTurnDef(), apply: (state, event) => (event.type === 'turn/end' ? state : turnApply(state, event)) }
  const entries = new Map([
    ['turnOutline', { def: badTurn, refs: 1 }],
    ['messageFeedback', { def: makeFeedbackDef(), refs: 1 }],
  ])
  const h = makeDeps({ entries })
  installFastFolds(h.deps)
  check('probe failure: turnOutline inactive', h.status.fastTurnOutline === 'inactive', JSON.stringify(h.status))
  check('probe failure: other key active', h.status.fastMessageFeedback === 'active')
  const turnCell = h.states.buildCell(badTurn, HEADER, 0, turnEvents)
  check('probe failure: bad key still uses upstream buildCell', turnCell.state.turns[0]?.prompt === 'hello')
  const feedbackCell = h.states.buildCell(entries.get('messageFeedback').def, HEADER, 0, feedbackEvents)
  check('probe failure: good key still fast', JSON.stringify(feedbackCell.state.targets) === '["m1"]')
  h.disposers.splice(0).forEach((d) => d())
  check('probe failure: dispose restores original', h.states.buildCell === h.originalBuildCell)
}

// ---- late titleInput 注册：首次 buildCell 才探针 ----
{
  const entries = new Map()
  const h = makeDeps({ entries })
  installFastFolds(h.deps)
  check('late def: all inactive before registration', h.status.fastTurnOutline === 'inactive' && h.status.fastMessageFeedback === 'inactive' && h.status.fastTitleInput === 'inactive', JSON.stringify(h.status))
  const lateTitle = makeTitleDef()
  entries.set('titleInput', { def: lateTitle, refs: 1 })
  const cell = h.states.buildCell(lateTitle, HEADER, 0, titleEvents)
  check('late def: first build probes and activates', h.status.fastTitleInput === 'active' && cell.state.first?.seq === 0, JSON.stringify(h.status))
  h.disposers.splice(0).forEach((d) => d())
  check('late def: dispose restores', h.states.buildCell === h.originalBuildCell)
}

// ---- 配置关闭 ----
{
  const entries = new Map([['turnOutline', { def: makeTurnDef(), refs: 1 }]])
  const h = makeDeps({ entries, config: { fastTurnOutline: false, fastMessageFeedback: false, fastTitleInput: false } })
  installFastFolds(h.deps)
  check('config off: statuses off and buildCell untouched',
    h.status.fastTurnOutline === 'off' && h.status.fastMessageFeedback === 'off' && h.status.fastTitleInput === 'off'
    && h.states.buildCell === h.originalBuildCell, JSON.stringify(h.status))
}

// ---- 第三方后装包装不被 dispose 覆写 ----
{
  const entries = new Map([['turnOutline', { def: makeTurnDef(), refs: 1 }]])
  const h = makeDeps({ entries })
  installFastFolds(h.deps)
  const ours = h.states.buildCell
  const third = (def, header, cut, events) => ours(def, header, cut, events)
  h.states.buildCell = third
  h.disposers.splice(0).forEach((d) => d())
  check('ownership: later wrapper survives dispose', h.states.buildCell === third)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
