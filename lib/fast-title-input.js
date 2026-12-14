// 投影折叠加速（dsh 0.3）：titleInput 的全文清洗
//
// ## 为什么
//
// `dsh-session-title` 的 `titleInput` 投影对**每条** user/message 调用
// `sessionTitleUserMessageOf`：
//
//   text = extractTextContent(content, { separator: '\n' })
//   if (normalizeSessionTitle(text).length === 0) return state
//
// `normalizeSessionTitle` 会跑 5 组全局正则（OSC/CSI/ESC/control/directional）
// + 空白压缩。长会话里 11,376 条 4 KB 消息就是 4,550 万字符的重复清洗；rc.1
// 91k fixture 实测 253.7 ms，而其中 99.99% 消息根本不含控制字符。
//
// ## 做什么
//
// 只替换 `sessionData.states.buildCell` 的 `titleInput` 冷读构建：
//
// - 第一条 eligible 消息：正常 `extractTextContent` + 可疑字符检查，保留原始
//   text（上游也存原始 text，清洗发生在标题生成/展示）；
// - 之后的消息：**不再拼接全文**，只逐 block 找第一个非空白字符。有非空白即
//   eligible；只有“整块空白且可能含控制字符”时才回退上游 `def.apply`。
//
// 这是等价的：`normalizeSessionTitle(text).length > 0` 在无控制字符时等价于
// `/\S/.test(text)`，而任一块有非空白字符时拼接结果必然非空，与后续块无关。
// 含可疑字符的消息直接委托上游，保持与真实清洗完全一致。

// 上游 `extractTextContent(content, { separator: '\n' })` 的逐字复刻。
// 不能直接 import：dsh 的插件加载器把宿主包映射进运行时，但
// `@deepseek-ai/dsh-llm/message` 这个 subpath 在 profile 内解析不到；本地实现
// 只有三行，且由安装前探针与真实 def.apply 比对。
function textOf(content) {
  const texts = []
  for (const block of content) if (block.type === 'text') texts.push(block.text)
  return texts.join('\n')
}

const SUSPICIOUS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/

// 与 cleanTitleText 的删除集一致：这些码点会被清洗移除，不能作为“有内容”的证据。
function isSuspiciousCode(c) {
  return c === 0x1B
    || (c >= 0x00 && c <= 0x08) || c === 0x0B || c === 0x0C || (c >= 0x0E && c <= 0x1F)
    || (c >= 0x7F && c <= 0x9F)
    || c === 0x200B || c === 0x200E || c === 0x200F
    || (c >= 0x202A && c <= 0x202E)
    || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x206F)
    || c === 0xFEFF
}

// JS \s 的空白集合（\u000B/\u000C 已被 control 正则删除，不在此列）。
function isSpaceCode(c) {
  return c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D || c === 0xA0 || c === 0x1680
    || (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 || c === 0x202F
    || c === 0x205F || c === 0x3000
}

// 逐码点判断一个 text block 对“清洗后是否非空”的贡献：
// eligible = 有会保留下来的非空白字符；delegate = 含控制/ESC/方向字符，交给上游。
function blockState(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (isSuspiciousCode(c)) return 'delegate'
    if (!isSpaceCode(c)) return 'eligible'
  }
  return 'empty'
}

const PROBE_HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false, delegationDepth: 0 }

const text = (value) => [{ type: 'text', text: value }]

function buildEquivalenceProbe() {
  return [
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content: text('first prompt') } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: text('   ') } },                 // 全空白 → 不写
    { type: 'user/message', seq: 2, data: { source: { kind: 'model' }, content: text('ignored') } },            // 非 user → 忽略
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'image' }, { type: 'text', text: 'after image' }] } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: text('\u001B[31mred') } },      // ESC → 委托上游
    { type: 'user/message', seq: 5, data: { source: { kind: 'user' }, content: text('\u0000') } },             // 纯控制字符 → 上游判空
    { type: 'turn/start', seq: 6, data: { turn: 1 } },
    { type: 'user/message', seq: 7, data: { source: { kind: 'user' }, content: text('last') } },
  ]
}

export function foldTitleInputLinear(events, def, header, inheritedEventCount = 0) {
  let state = def.init(header, inheritedEventCount)
  for (const event of events) {
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue

    // 第一条 eligible 消息需要保存原始 text；之后只需要 eligibility。
    if (state.first === null) {
      const messageText = textOf(event.data.content)
      if (SUSPICIOUS.test(messageText)) { state = def.apply(state, event); continue }
      if (!/\S/.test(messageText)) continue
      state = { first: { seq: event.seq, text: messageText }, count: state.count + 1, lastSeq: event.seq }
      continue
    }

    // 后续消息：逐 block 找第一个会保留下来的非空白字符；控制/ESC/方向字符
    // 回退上游。正常文本第一个码点就命中，不再拼接全文或跑 5 组正则。
    let suspicious = false
    let eligible = false
    for (const block of event.data.content) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      const kind = blockState(block.text)
      if (kind === 'eligible') { eligible = true; break }
      if (kind === 'delegate') { suspicious = true; break }
    }
    if (suspicious) { state = def.apply(state, event); continue }
    if (!eligible) continue
    state = { ...state, count: state.count + 1, lastSeq: event.seq }
  }
  return state
}

export function installTitleInputFastFold(deps) {
  const { ctx, config, log, logErr, safeGet, disposers, setPatchStatus } = deps
  if (!config.fastTitleInput) { setPatchStatus('fastTitleInput', 'off'); return }

  const data = safeGet(ctx, 'sessionData')
  const states = data?.states
  if (states === undefined || typeof states.buildCell !== 'function') {
    setPatchStatus('fastTitleInput', 'inactive')
    return
  }

  // titleInput 由 dsh-session-title 的 Service.init 注册，可能晚于本插件安装。
  // 因此不在安装时查 entries，而是在第一次真正 buildCell 时对传入的 def 跑
  // 等价探针；通过才走 fast fold，失败则永久交回上游。
  const verified = new WeakSet()
  const failed = new WeakSet()
  const probePasses = (def) => {
    try {
      const events = buildEquivalenceProbe()
      let upstream = def.init(PROBE_HEADER, 0)
      for (const event of events) upstream = def.apply(upstream, event)
      const fast = foldTitleInputLinear(events, def, PROBE_HEADER, 0)
      return JSON.stringify(upstream) === JSON.stringify(fast)
    } catch { return false }
  }

  const previousBuildCell = states.buildCell
  const patchedBuildCell = function (cellDef, header, inheritedEventCount, events) {
    if (cellDef?.key !== 'titleInput') {
      return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
    }
    if (!verified.has(cellDef)) {
      if (failed.has(cellDef)) {
        return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
      }
      if (!probePasses(cellDef)) {
        failed.add(cellDef)
        setPatchStatus('fastTitleInput', 'inactive')
        logErr('titleInput equivalence probe failed on first build; fast fold disabled')
        return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
      }
      verified.add(cellDef)
      setPatchStatus('fastTitleInput', 'active')
      log(`titleInput fast fold verified on first build (stateVersion=${cellDef.stateVersion})`)
    }
    try {
      return {
        state: foldTitleInputLinear(events, cellDef, header, inheritedEventCount),
        observedSeq: events.length === 0 ? -1 : events[events.length - 1].seq,
      }
    } catch {
      return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
    }
  }
  states.buildCell = patchedBuildCell
  disposers.push(() => {
    if (states.buildCell === patchedBuildCell) states.buildCell = previousBuildCell
  })

  setPatchStatus('fastTitleInput', 'active')
  log('titleInput fast fold installed via buildCell (probe on first build; full-text sanitize skipped after first message)')
}
