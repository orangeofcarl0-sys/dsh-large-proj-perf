// turnOutline 增量读取切片的纯函数测试。
//
// 这两个切片是 `turnOutline.index` / `turnOutline.previews` 的唯一数据源；
// 它们必须只读、闭区间、且拒绝超限/非法范围。

import { MAX_PREVIEW_TURNS, turnOutlineIndexOf, turnOutlinePreviewsOf } from '../lib/turn-outline-slice.js'

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const state = {
  turns: [
    { turn: 1, seq: 0, prompt: 'p1', response: 'r1' },
    { turn: 2, seq: 10, prompt: 'p2', response: 'r2' },
    { turn: 5, seq: 40, prompt: 'p5', response: 'r5' },
  ],
  draft: '',
}
const before = JSON.stringify(state)

{
  const index = turnOutlineIndexOf(state)
  check('index: keeps only turn/seq', JSON.stringify(index) === JSON.stringify([
    { turn: 1, seq: 0 }, { turn: 2, seq: 10 }, { turn: 5, seq: 40 },
  ]), JSON.stringify(index))
}

{
  const result = turnOutlinePreviewsOf(state, 1, 2)
  check('previews: inclusive range', result.ok === true && result.previews.length === 2
    && result.previews[0].prompt === 'p1' && result.previews[1].response === 'r2', JSON.stringify(result))
}

{
  const result = turnOutlinePreviewsOf(state, 2, 5)
  check('previews: gaps are skipped', result.ok === true && result.previews.map((p) => p.turn).join(',') === '2,5')
}

{
  const result = turnOutlinePreviewsOf(state, 99, 100)
  check('previews: outside range is empty', result.ok === true && result.previews.length === 0)
}

{
  const bad = [
    [-1, 1], [2, 1], [0.5, 1], [1, 1.5], ['1', 2],
  ]
  const allRejected = bad.every(([from, to]) => turnOutlinePreviewsOf(state, from, to).ok === false)
  check('previews: invalid ranges rejected', allRejected)
}

{
  const big = { turns: Array.from({ length: MAX_PREVIEW_TURNS + 2 }, (_, i) => ({ turn: i + 1, seq: i, prompt: '', response: '' })) }
  const result = turnOutlinePreviewsOf(big, 1, MAX_PREVIEW_TURNS + 1)
  check('previews: range over MAX_PREVIEW_TURNS rejected', result.ok === false, result.reason)
}

{
  // sessionQuery 观察到的 wire 值是 turns 数组本身。
  const wire = state.turns
  const index = turnOutlineIndexOf(wire)
  const previews = turnOutlinePreviewsOf(wire, 2, 5)
  check('wire array input: index/previews accepted',
    index.length === 3 && previews.ok === true && previews.previews.map((p) => p.turn).join(',') === '2,5')
}

{
  check('slice: state is not mutated', JSON.stringify(state) === before)
  check('index: missing state stays empty', JSON.stringify(turnOutlineIndexOf(undefined)) === '[]' && JSON.stringify(turnOutlineIndexOf({})) === '[]')
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
