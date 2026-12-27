// dsh-large-proj-perf — dsh 兼容垫片（日志 / 服务访问 / 版本探针）
//
// 这里只放「随 dsh 版本变化需要适配的东西」；分片让出在 yield.js，配置常量在 constants.js。

import { readFileSync } from 'node:fs'

import { dshPackageJsonCandidates } from './dsh-root.js'

export const TAG = '[dsh-perf]'

// 插件开发/验证过的 dsh 版本。运行时探针检测到列表外版本时打告警，并提示跑
// tests/verify_compat.mjs 确认补丁特征是否仍匹配（特征校验会自动跳过，但会静默失效）。
//
// 2.0 起支持 dsh 0.3 与 0.4（0.2.x 的 SessionStore.fork / projection registry
// 等作用点已经不存在，对应能力与配置键已删除）。
export const KNOWN_DSH_VERSIONS = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.1']

// cordis 环境下对缺失服务调用 ctx.get 可能抛错——统一安全取服务
export const safeGet = (ctx, name) => {
  try { return ctx.get(name) } catch { return void 0 }
}

// 日志优先走 ctx.logger（可被 dsh 日志级别控制），不可用/无对应方法时回退 console
export const makeLogger = (ctx) => {
  const logger = safeGet(ctx, 'logger') ?? ctx.logger
  const log = (...args) => {
    if (typeof logger?.info === 'function') logger.info(TAG, ...args)
    else console.log(TAG, ...args)
  }
  const logErr = (...args) => {
    if (typeof logger?.error === 'function') logger.error(TAG, ...args)
    else console.error(TAG, ...args)
  }
  return { log, logErr }
}

// SessionLogOffset（alpha.5 新增）：非负安全整数 + brand。真实环境从 dsh-session
// 取（顶层动态加载，缺失时用恒等 fallback——数值语义等价，仅少 brand 标记）。
export let sessionLogOffset = (value) => {
  if (!Number.isSafeInteger(value) || value < 0) return void 0
  return value
}
try {
  const mod = await import('@deepseek-ai/dsh-session')
  if (typeof mod.SessionLogOffset === 'function') sessionLogOffset = mod.SessionLogOffset
} catch { /* 测试 mock 环境：恒等 fallback */ }

// 版本探针：候选路径由 dsh-root.js 统一解析（与 ws 发送计时共用），逐个读取，
// 第一个可读的 package.json 即 dsh 根。
export function probeDshVersion() {
  for (const candidate of dshPackageJsonCandidates()) {
    try { return JSON.parse(readFileSync(candidate, 'utf8')).version } catch { /* 继续 */ }
  }
  return void 0
}
