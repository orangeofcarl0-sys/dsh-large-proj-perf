// turnOutline 的增量读取切片：给 `turnOutline.index` / `turnOutline.previews`
// 两个 API 用。上游把 11,376 条预览（2.59 MB）一次性发给客户端；按索引 +
// 可见窗口取预览可以把打开时的载荷降到索引大小（约 147 KB）。
//
// 这里保持只读：不修改 projection state，不触发 fold，只做数组切片/投影。

/** 单次预览请求最多返回的 turn 数，防止客户端一次拉全量。 */
export const MAX_PREVIEW_TURNS = 500

// projection state 是 `{turns, draft}`；sessionQuery 观察到的 wire 值则是
// `turns` 数组本身。两种输入都接受。
const turnsOf = (state) => Array.isArray(state) ? state : (Array.isArray(state?.turns) ? state.turns : null)

/** 索引：只保留导航必需的 turn / seq。 */
export function turnOutlineIndexOf(state) {
  const turns = turnsOf(state)
  if (turns === null) return []
  const out = new Array(turns.length)
  for (let i = 0; i < turns.length; i++) out[i] = { turn: turns[i].turn, seq: turns[i].seq }
  return out
}

/**
 * 可见窗口预览：`fromTurn..toTurn` 闭区间，最多 `MAX_PREVIEW_TURNS` 条。
 * 区间非法或超限返回 `{ ok: false, reason }`，由 API 层转成 400。
 */
export function turnOutlinePreviewsOf(state, fromTurn, toTurn) {
  const turns = turnsOf(state)
  if (turns === null) return { ok: true, previews: [] }
  if (!Number.isSafeInteger(fromTurn) || !Number.isSafeInteger(toTurn) || fromTurn < 0 || toTurn < fromTurn) {
    return { ok: false, reason: 'fromTurn/toTurn must be non-negative safe integers with fromTurn <= toTurn' }
  }
  if (toTurn - fromTurn + 1 > MAX_PREVIEW_TURNS) {
    return { ok: false, reason: `range exceeds ${MAX_PREVIEW_TURNS} turns` }
  }
  const previews = []
  for (const entry of turns) {
    if (entry.turn < fromTurn) continue
    if (entry.turn > toTurn) break
    previews.push({ turn: entry.turn, prompt: entry.prompt, response: entry.response })
  }
  return { ok: true, previews }
}
