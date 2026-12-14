// 三个投影 fast fold 的统一安装器（dsh 0.3 冷读 buildCell）
//
// 只包装一次 `sessionData.states.buildCell`，按 `cellDef.key` 分发到
// turnOutline / messageFeedback / titleInput。每个 fold 通过一个针对 def 的
// 运行时等价探针（WeakMap 缓存）后才启用；探针失败只禁用该 key，继续把调用
// 交给上一个 buildCell（通常是上游），不会拆掉整个分发器。
//
// 只改冷读 buildCell；live 的 `def.apply` 保持上游实现。0.3 的 projection
// change feed 用 wire.view(state) 的 Object.is 门控；若 live apply 原地改
// turns 数组，视图引用不变，新 turn 不会推送。

import { foldTurnOutlineLinear, probeTurnOutline } from './fast-turn-outline.js'
import { foldMessageFeedbackLinear, messageFeedbackSupported, probeMessageFeedback } from './fast-message-feedback.js'
import { foldTitleInputLinear, probeTitleInput } from './fast-title-input.js'

const SPECS = [
  {
    key: 'turnOutline',
    statusKey: 'fastTurnOutline',
    configKey: 'fastTurnOutline',
    available: () => true,
    probe: probeTurnOutline,
    fold: (events) => foldTurnOutlineLinear(events),
  },
  {
    key: 'messageFeedback',
    statusKey: 'fastMessageFeedback',
    configKey: 'fastMessageFeedback',
    available: messageFeedbackSupported,
    probe: probeMessageFeedback,
    fold: (events, def, header, cutoff) => foldMessageFeedbackLinear(events, def, header, cutoff),
  },
  {
    key: 'titleInput',
    statusKey: 'fastTitleInput',
    configKey: 'fastTitleInput',
    available: () => true,
    probe: probeTitleInput,
    fold: (events, def, header, cutoff) => foldTitleInputLinear(events, def, header, cutoff),
  },
]

export function installFastFolds(deps) {
  const { ctx, config, log, logErr, safeGet, disposers, setPatchStatus } = deps

  const active = []
  for (const spec of SPECS) {
    if (!config[spec.configKey]) {
      setPatchStatus(spec.statusKey, 'off')
      continue
    }
    if (!spec.available()) {
      setPatchStatus(spec.statusKey, 'inactive')
      continue
    }
    active.push({ ...spec, verified: new WeakSet(), failed: new WeakSet() })
  }
  if (active.length === 0) return

  const data = safeGet(ctx, 'sessionData')
  const states = data?.states
  if (states === undefined || typeof states.buildCell !== 'function') {
    for (const spec of active) setPatchStatus(spec.statusKey, 'inactive')
    logErr('fast folds: sessionData.states.buildCell is unavailable; skipped')
    return
  }

  // 安装时已存在的 def 立刻跑探针（titleInput 可能晚于插件注册，留给首次 build）。
  for (const spec of active) {
    const entry = states.entries?.get?.(spec.key)
    const def = entry?.def
    if (def === undefined) {
      setPatchStatus(spec.statusKey, 'inactive')
      continue
    }
    let ok = false
    try { ok = spec.probe(def) } catch { ok = false }
    if (ok) {
      spec.verified.add(def)
      setPatchStatus(spec.statusKey, 'active')
    } else {
      spec.failed.add(def)
      setPatchStatus(spec.statusKey, 'inactive')
      logErr(`${spec.key} equivalence probe failed at install; fast fold disabled for this key`)
    }
  }

  const byKey = new Map(active.map((spec) => [spec.key, spec]))
  const previousBuildCell = states.buildCell
  const patchedBuildCell = function (cellDef, header, inheritedEventCount, events) {
    const spec = cellDef?.key === undefined ? undefined : byKey.get(cellDef.key)
    if (spec === undefined) {
      return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
    }
    if (!spec.verified.has(cellDef)) {
      if (spec.failed.has(cellDef)) {
        return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
      }
      let ok = false
      try { ok = spec.probe(cellDef) } catch { ok = false }
      if (!ok) {
        spec.failed.add(cellDef)
        setPatchStatus(spec.statusKey, 'inactive')
        logErr(`${spec.key} equivalence probe failed on first build; fast fold disabled for this key`)
        return previousBuildCell.call(this, cellDef, header, inheritedEventCount, events)
      }
      spec.verified.add(cellDef)
      setPatchStatus(spec.statusKey, 'active')
    }
    try {
      return {
        state: spec.fold(events, cellDef, header, inheritedEventCount),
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
  log(`fast folds installed via one buildCell dispatcher (${active.map((spec) => spec.key).join(', ')}; live apply untouched)`)
}
