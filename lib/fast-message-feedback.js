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
// 911 ms（占 4.4 s 的约 21%），是 turnOutline 之后最大的单项。
//
// ## 做什么
//
// 与 fast-turn-outline 同构：只替换 `sessionData.states.buildCell` 的**冷读**
// 构建，live 的 `def.apply` 不动。`assistant/message` 分支用 `Set` 去重、
// 用一次 push 追加，不再每事件复制整个数组；其余事件（feedback put/delete 等）
// 原样委托上游 `def.apply`，zod 校验、items 顺序与插入语义都不变。
//
// 冷 buildCell 期间没有任何观察者能看到中间 state，数组只在返回时暴露一次；
// 因此原地 push 不会影响任何外部引用。

let isAppendSurfaceEvent = null
let deriveEventMessage = null
try {
  const mod = await import('@deepseek-ai/dsh-session')
  if (typeof mod.isAppendSurfaceEvent === 'function') isAppendSurfaceEvent = mod.isAppendSurfaceEvent
  if (typeof mod.deriveEventMessage === 'function') deriveEventMessage = mod.deriveEventMessage
} catch { /* 0.2 或测试 mock 环境：下面会标记 inactive */ }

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
function buildEquivalenceProbe() {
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

export function installMessageFeedbackFastFold(deps) {
  const { ctx, config, log, logErr, safeGet, disposers, setPatchStatus } = deps
  if (!config.fastMessageFeedback) { setPatchStatus('fastMessageFeedback', 'off'); return }

  if (isAppendSurfaceEvent === null || deriveEventMessage === null) {
    setPatchStatus('fastMessageFeedback', 'inactive')
    return
  }
  const data = safeGet(ctx, 'sessionData')
  const states = data?.states
  const entry = states?.entries?.get?.('messageFeedback')
  const def = entry?.def
  if (def === undefined || typeof def.stateVersion !== 'number'
      || typeof def.init !== 'function' || typeof def.apply !== 'function'
      || states === undefined || typeof states.buildCell !== 'function') {
    setPatchStatus('fastMessageFeedback', 'inactive')
    return
  }

  // 运行时等价性抽样：合成事件流覆盖 append / 重复 / replacement / feedback
  // put·delete / 其他会话。上游非 assistant 分支原样委托，因此任何分支漂移
  // 都会让探针失败，选择不安装而不是静默给出不同状态。
  let probeEqual = false
  try {
    let upstream = def.init(PROBE_HEADER, 0)
    for (const event of buildEquivalenceProbe()) upstream = def.apply(upstream, event)
    const fast = foldMessageFeedbackLinear(buildEquivalenceProbe(), def, PROBE_HEADER, 0)
    probeEqual = JSON.stringify(upstream) === JSON.stringify(fast)
  } catch { probeEqual = false }
  if (!probeEqual) {
    setPatchStatus('fastMessageFeedback', 'inactive')
    logErr('messageFeedback equivalence probe failed; fast fold NOT installed (upstream semantics changed?)')
    return
  }

  const previousBuildCell = states.buildCell
  const patchedBuildCell = function (cellDef, header, inheritedEventCount, events) {
    if (cellDef.key !== 'messageFeedback') {
      return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
    }
    try {
      return {
        state: foldMessageFeedbackLinear(events, cellDef, header, inheritedEventCount),
        observedSeq: events.length === 0 ? -1 : events[events.length - 1].seq,
      }
    } catch {
      // 罕见畸形事件流：交回上一个 buildCell（通常是上游），保持 failure 语义。
      return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
    }
  }
  states.buildCell = patchedBuildCell
  disposers.push(() => {
    if (states.buildCell === patchedBuildCell) states.buildCell = previousBuildCell
  })

  setPatchStatus('fastMessageFeedback', 'active')
  log(`messageFeedback fast fold installed via buildCell (stateVersion=${def.stateVersion}, O(n^2) -> O(n); live apply untouched)`)
}
