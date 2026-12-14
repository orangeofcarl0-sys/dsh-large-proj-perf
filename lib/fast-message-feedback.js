// 投影折叠加速（dsh 0.3）：messageFeedback 的 O(n²) 冷读
//
// ## 为什么
//
// `dsh-message-feedback` 的 `messageFeedback` 投影每遇到一条 append 的
// `assistant/message` 都执行：
//
//   if (state.targets.includes(messageId)) return state
//   return { ...state, targets: [...state.targets, messageId] }
//
// `targets` 随 assistant 消息线性增长，`includes` 是 O(n)、数组复制也是 O(n)，
// 11,376 条消息累积成 O(n²)。rc.1 的 91k 会话冷投影读里，这一项 self time
// 911 ms（占 4.4 s 的约 21%）。
//
// ## 做什么
//
// `assistant/message` 分支用 `Set` 去重、用一次 push 追加，不再每事件复制整个
// 数组；其余事件（feedback put/delete 等）原样委托上游 `def.apply`，zod 校验、
// items 顺序与插入语义都不变。安装由 lib/fast-folds.js 的统一 buildCell 分发器
// 完成；本模块只提供纯 fold、探针与可用性判定。

let isAppendSurfaceEvent = null
let deriveEventMessage = null
try {
  const mod = await import('@deepseek-ai/dsh-session')
  if (typeof mod.isAppendSurfaceEvent === 'function') isAppendSurfaceEvent = mod.isAppendSurfaceEvent
  if (typeof mod.deriveEventMessage === 'function') deriveEventMessage = mod.deriveEventMessage
} catch { /* 测试 mock 环境：下面会标记不可用 */ }

export const messageFeedbackSupported = () => isAppendSurfaceEvent !== null && deriveEventMessage !== null

const PROBE_HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }
const PROBE_UUID = '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab'

function messageEvent(seq, id, text = 'x', surfaceOp = 'append') {
  return {
    type: 'assistant/message',
    seq,
    surfaceOp,
    data: { message: { role: 'assistant', id, content: [{ type: 'text', text }] } },
  }
}

// 覆盖：append、重复 id、replacement、feedback put 更新、delete、其他会话的
// feedback。上游对非 assistant 事件的处理全部委托，因此这里同时验证委托路径。
export function buildMessageFeedbackProbeEvents() {
  return [
    messageEvent(0, 'm1'),
    messageEvent(1, 'm2'),
    messageEvent(2, 'm1'),                    // 重复 → 忽略
    messageEvent(3, 'm3', 'r', { kind: 'replace', fromSeq: 0, toSeq: 0 }), // replacement → 忽略
    { type: 'feedback/message-put', seq: 4, data: { sessionId: 'probe', item: { messageId: 'm1', rating: 'positive', version: PROBE_UUID, createdAt: 1, updatedAt: 1 } } },
    { type: 'feedback/message-put', seq: 5, data: { sessionId: 'probe', item: { messageId: 'm1', rating: 'negative', version: PROBE_UUID, createdAt: 1, updatedAt: 2 } } },
    { type: 'feedback/message-put', seq: 6, data: { sessionId: 'other', item: { messageId: 'm2', rating: 'positive', version: PROBE_UUID, createdAt: 1, updatedAt: 1 } } }, // 其他会话 → 忽略
    { type: 'feedback/message-delete', seq: 7, data: { sessionId: 'probe', messageId: 'm2' } },
    messageEvent(8, 'm4'),
    { type: 'turn/start', seq: 9, data: { turn: 1 } },
    messageEvent(10, 'm5'),
  ]
}

// 线性 fold：上游 apply 的逐分支等价实现。targets 只在冷 buildCell 的局部
// 可见，因此可以安全地原地 push；返回的 state 持有同一个数组。
export function foldMessageFeedbackLinear(events, def, header, inheritedEventCount = 0) {
  if (!messageFeedbackSupported()) throw new Error('messageFeedback helpers unavailable')
  let state = def.init(header, inheritedEventCount)
  let targets = Array.isArray(state?.targets) ? state.targets : []
  if (Object.isFrozen(targets)) {
    targets = [...targets]
    state = { ...state, targets }
  }
  let seen = new Set(targets)
  for (const event of events) {
    if (event.type !== 'assistant/message') {
      const before = state?.targets
      state = def.apply(state, event)
      if (state?.targets !== before) {
        targets = Array.isArray(state?.targets) ? state.targets : []
        if (Object.isFrozen(targets)) {
          targets = [...targets]
          state = { ...state, targets }
        }
        seen = new Set(targets)
      }
      continue
    }
    if (!isAppendSurfaceEvent(event)) continue
    const id = deriveEventMessage(event)?.id
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    targets.push(id)
  }
  return state
}

/** 对给定上游 messageFeedback def 跑等价探针。 */
export function probeMessageFeedback(def) {
  if (!messageFeedbackSupported()) return false
  try {
    const events = buildMessageFeedbackProbeEvents()
    let upstream = def.init(PROBE_HEADER, 0)
    for (const event of events) upstream = def.apply(upstream, event)
    const fast = foldMessageFeedbackLinear(events, def, PROBE_HEADER, 0)
    return JSON.stringify(upstream) === JSON.stringify(fast)
  } catch {
    return false
  }
}
