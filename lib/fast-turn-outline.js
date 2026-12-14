// 投影折叠加速：turnOutline 的 O(n²) -> O(n)（dsh 0.3 冷读 buildCell）
//
// ## 实测归因
//
// 24 万事件会话冷读 21 秒，归因里 turnOutline 单单元 16.1 s（76%）。
// `dsh-session-turn-outline` 的 `apply` 每次 `turn/start` 都执行
// `[...state.turns, next]`，每次 `user/message` / `turn/end` 执行
// `[...state.turns.slice(0, -1), fixed]` —— 都是**整数组复制**。N 个 turn 累积
// 下来是 O(N²)：实测 5000 turn 87ms、10000 turn 439ms、20000 turn 5238ms，
// 而语义等价的「只改末尾一项」写法是 O(N)（2/12/7ms）。
//
// ## 为什么必须逐字段等价
//
// 投影单元的状态会进缓存行（`checkpoint` 会 `structuredClone(cell.state)`），
// 也会经 `wire.viewSchema.parse` 发给客户端。任何一个字段与上游实现不同都会
// 造成「同一会话在不同路径下看到不同 outline」。因此这里按上游源码逐 case
// 复刻，只把「整数组复制」换成「只替换末尾一项」，语义完全一致。
//
// 安装由 lib/fast-folds.js 的统一 buildCell 分发器完成；本模块只提供纯 fold
// 与运行时等价探针。

// 上游的 preview 实现（dsh-session-turn-outline/lib/index.js:25-48），逐字复刻。
// prompt/response 的最终字符串会进缓存行与 wire 视图，任何差异都会让同一会话在
// 不同路径下渲染出不同 outline。
const PROMPT_PREVIEW_LIMIT = 50
const RESPONSE_PREVIEW_LIMIT = 120

function previewOf(content, limit) {
  let text = ''
  let unread = false
  for (const block of content) {
    if (block.type !== 'text') continue
    if (text.length >= limit * 2) {
      unread = true
      break
    }
    const clipped = block.text.length > limit * 2
    const chunk = clipped ? block.text.slice(0, limit * 2) : block.text
    text += text === '' ? chunk : ` ${chunk}`
    if (clipped) {
      unread = true
      break
    }
  }
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length > limit - 1) return `${normalized.slice(0, limit - 1).trimEnd()}…`
  return unread ? `${normalized}…` : normalized
}

// 线性 fold：与上游 apply 逐 case 等价，但只替换数组末项（`turns` 由本函数独占，
// 调用方拿到的是新建数组，所以原地 push 不会影响任何外部引用）。
function foldTurnOutlineLinear(events) {
  const turns = []
  let draft = ''
  for (const event of events) {
    switch (event.type) {
      case 'turn/start': {
        const last = turns.length === 0 ? void 0 : turns[turns.length - 1]
        if (last !== void 0 && event.data.turn <= last.turn) break
        turns.push({ turn: event.data.turn, seq: event.seq, prompt: '', response: '' })
        draft = ''
        break
      }
      case 'user/message': {
        if (event.data.source?.kind !== 'user') break
        const i = turns.length - 1
        if (i < 0 || turns[i].prompt !== '') break
        const prompt = previewOf(event.data.content, PROMPT_PREVIEW_LIMIT)
        if (prompt === '') break
        turns[i] = { ...turns[i], prompt }
        break
      }
      case 'assistant/message': {
        const next = previewOf(event.data.message?.content, RESPONSE_PREVIEW_LIMIT)
        if (next === '' || next === draft) break
        draft = next
        break
      }
      case 'turn/end': {
        if (draft === '') break
        const i = turns.length - 1
        if (i < 0 || turns[i].response === draft) { draft = ''; break }
        turns[i] = { ...turns[i], response: draft }
        draft = ''
        break
      }
      default: break
    }
  }
  return { turns, draft }
}

// 上游把 turns 数组本身作为 wire 视图（`view: (state) => state.turns`），
// 因此这里返回的状态形状必须是 `{ turns, draft }`，且 turns 元素只含
// turn / seq / prompt / response 四个键（上游 `.strict()` schema 会拒绝多余键）。
// 等价性探针用的事件流：覆盖 fold 的每一个分支。
const PROBE_HEADER = { version: 4, id: 'probe', createdAt: 0, isSeeded: false }

export function buildTurnOutlineProbeEvents() {
  const text = (s) => [{ type: 'text', text: s }]
  const long = 'x'.repeat(300) // 同时超过 50*2 与 120*2 的单块
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },   // 不递增 → 忽略
    { type: 'user/message', seq: 2, data: { source: { kind: 'model' }, content: text('ignored') } }, // 非 user → 忽略
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: text('first prompt') } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: text('second') } },   // prompt 已设 → 忽略
    { type: 'assistant/message', seq: 5, data: { message: { content: text('draft one') } } },
    { type: 'assistant/message', seq: 6, data: { message: { content: text('draft two') } } },        // 覆盖 draft
    { type: 'tool/call', seq: 7, data: {} },                                                          // 无关事件
    { type: 'turn/end', seq: 8, data: {} },                                                           // 提交 response
    { type: 'turn/start', seq: 9, data: { turn: 2 } },
    { type: 'user/message', seq: 10, data: { source: { kind: 'user' }, content: text(long) } },       // 触发截断
    { type: 'assistant/message', seq: 11, data: { message: { content: text(long) } } },
    { type: 'turn/start', seq: 12, data: { turn: 3 } },                                               // 不开 turn/end，draft 保留
    { type: 'user/message', seq: 13, data: { source: { kind: 'user' }, content: text('   ') } },      // 全空白 → 不写
    { type: 'assistant/message', seq: 14, data: { message: { content: [{ type: 'image' }] } } },       // 无 text block
  ]
}

/** 对给定上游 turnOutline def 跑等价探针：全部分支逐字段比较。 */
export function probeTurnOutline(def) {
  try {
    const events = buildTurnOutlineProbeEvents()
    let upstream = def.init(PROBE_HEADER, 0)
    for (const event of events) upstream = def.apply(upstream, event)
    return JSON.stringify(upstream) === JSON.stringify(foldTurnOutlineLinear(events))
  } catch {
    return false
  }
}

export { foldTurnOutlineLinear, previewOf }
