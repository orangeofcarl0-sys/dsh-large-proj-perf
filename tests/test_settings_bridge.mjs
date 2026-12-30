// dsh 0.3 SettingsForms 桥接：Config schema / volatile 同步 / 持久化定位 ns。

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const {
  Config, DEFAULT_CONFIG, INSTALL_TIME_KEYS, CLIENT_RELOAD_KEYS,
  createConfig, installSettingsBridge,
} = await import('../lib/config.js')

// ---- 静态 Config schema：覆盖 DEFAULT_CONFIG 全部键且全部 volatile ----
{
  check('schema: Config exported', Config !== undefined && typeof Config.toJSON === 'function')
  const dict = Config.dict ?? {}
  const schemaKeys = Object.keys(dict).sort()
  const configKeys = Object.keys(DEFAULT_CONFIG).sort()
  check('schema: keys match DEFAULT_CONFIG exactly', JSON.stringify(schemaKeys) === JSON.stringify(configKeys),
    `schema=${schemaKeys.length} config=${configKeys.length}`)
  check('schema: every field is volatile (SettingsForms visible)',
    Object.values(dict).every((field) => field?.meta?.volatile === true))
  check('schema: default values carried', dict.fastTurnOutline?.meta?.default === true
    && dict.memoryBudgetBytes?.meta?.default === DEFAULT_CONFIG.memoryBudgetBytes)
}

// ---- createConfig：宿主 Volatile 配置、下限钳制、类型校验 ----
{
  const pluginConfig = {
    fastTurnOutline: { get: () => false },
    titleInput: { get: () => 'not-in-config' },
    chunkSize: { get: () => 0 },
    memoryBudgetBytes: { get: () => -1 },
  }
  const { config, setConfigValue } = createConfig(pluginConfig)
  check('config: volatile field unwrapped and applied', config.fastTurnOutline === false)
  check('config: number clamped to CONFIG_MIN', config.chunkSize === 1, String(config.chunkSize))
  check('config: NaN/Infinity rejected', (() => { setConfigValue('chunkSize', Number.NaN); return config.chunkSize === 1 })())
  check('config: wrong type ignored', (() => { setConfigValue('fastTurnOutline', 'no'); return config.fastTurnOutline === false })())
  check('config: install-time key list exported', INSTALL_TIME_KEYS.includes('renderTiming')
    && INSTALL_TIME_KEYS.includes('memoryBudgetBytes') && CLIENT_RELOAD_KEYS.includes('clientContainment')
    && CLIENT_RELOAD_KEYS.includes('clientIntrinsicHeightPx')
    && CLIENT_RELOAD_KEYS.includes('clientAutoIntrinsicHeight'))
  check('config: clientIntrinsicHeightPx defaults to 120', config.clientIntrinsicHeightPx === 120, String(config.clientIntrinsicHeightPx))
  check('config: clientAutoIntrinsicHeight defaults to true', config.clientAutoIntrinsicHeight === true, String(config.clientAutoIntrinsicHeight))
  setConfigValue('clientIntrinsicHeightPx', 0)
  check('config: clientIntrinsicHeightPx clamps to CONFIG_MIN', config.clientIntrinsicHeightPx === 16, String(config.clientIntrinsicHeightPx))
}

// ---- bridge：persist 通过 describe 找到 entry ns 并调用 update ----
{
  const { config, setConfigValue } = createConfig()
  const updates = []
  const logs = []
  let triggerVolatile = null
  const wrappers = { fastTurnOutline: { get: () => true }, chunkSize: { get: () => 5000 } }
  const ctx = {
    fiber: { entry: { options: { id: 'large-proj-perf' } } },
    on(event, cb) { if (event === 'loader/volatile-update') triggerVolatile = cb; return () => {} },
    get(name) {
      if (name !== 'settings') return undefined
      return {
        async describe() {
          return [{
            ns: 'large-proj-perf',
            schema: { dict: Object.fromEntries(Object.keys(DEFAULT_CONFIG).map((key) => [key, {}])) },
          }]
        },
        async update(ns, patch) { updates.push({ ns, patch }) },
      }
    },
  }
  const disposers = []
  const bridge = installSettingsBridge(ctx, config, setConfigValue, wrappers, {
    log: (...a) => logs.push(a.join(' ')),
    logErr: (...a) => logs.push('ERR ' + a.join(' ')),
  }, disposers)

  const ok = await bridge.persist({ fastTurnOutline: false, chunkSize: 1000 })
  check('bridge: persist uses profile entry id', ok.persisted === true && ok.ns === 'large-proj-perf', JSON.stringify(ok))
  check('bridge: settings.update received patch', updates.length === 1
    && updates[0].ns === 'large-proj-perf' && updates[0].patch.fastTurnOutline === false && updates[0].patch.chunkSize === 1000)

  // volatile-update 事件：变更同步进本地 config，安装期键打重启提示
  wrappers.fastTurnOutline.get = () => false
  wrappers.chunkSize.get = () => 2000
  triggerVolatile()
  check('bridge: volatile update syncs local config', config.fastTurnOutline === false && config.chunkSize === 2000)
  check('bridge: install-time change logs restart hint', logs.some((l) => l.includes('requires restart') && l.includes('fastTurnOutline')), logs.join(' | '))
  for (const d of disposers.splice(0)) d()
}

// ---- bridge：describe 匹配失败 / settings 缺失必须显式失败，不静默 ----
{
  const { config, setConfigValue } = createConfig()
  const ctxNoEntry = {
    fiber: { entry: { options: { id: 'unknown-entry' } } },
    on: () => () => {},
    get(name) {
      if (name !== 'settings') return undefined
      return {
        async describe() { return [{ ns: 'other', schema: { dict: { unrelated: {} } } }] },
        async update() { throw new Error('should not be called') },
      }
    },
  }
  const d1 = []
  const b1 = installSettingsBridge(ctxNoEntry, config, setConfigValue, undefined, { log: () => {}, logErr: () => {} }, d1)
  const r1 = await b1.persist({ chunkSize: 1000 })
  check('bridge: missing form returns explicit error', r1.persisted === false && /not found/.test(r1.reason), JSON.stringify(r1))

  const ctxNoSettings = {
    fiber: { entry: { options: { id: 'large-proj-perf' } } },
    on: () => () => {},
    get: () => undefined,
  }
  const d2 = []
  const b2 = installSettingsBridge(ctxNoSettings, config, setConfigValue, undefined, { log: () => {}, logErr: () => {} }, d2)
  const r2 = await b2.persist({ chunkSize: 1000 })
  check('bridge: unavailable settings returns explicit error', r2.persisted === false && /unavailable/.test(r2.reason), JSON.stringify(r2))

  // 无 fiber entry 时，若 describe 只有唯一匹配 schema 的 row，可回退匹配
  const updates = []
  const ctxFallback = {
    on: () => () => {},
    get(name) {
      if (name !== 'settings') return undefined
      return {
        async describe() {
          return [{ ns: 'large-proj-perf', schema: { dict: Object.fromEntries(Object.keys(DEFAULT_CONFIG).map((k) => [k, {}])) } }]
        },
        async update(ns, patch) { updates.push({ ns, patch }) },
      }
    },
  }
  const d3 = []
  const b3 = installSettingsBridge(ctxFallback, config, setConfigValue, undefined, { log: () => {}, logErr: () => {} }, d3)
  const r3 = await b3.persist({ chunkSize: 1200 })
  check('bridge: unique schema match fallback works', r3.persisted === true && updates[0]?.ns === 'large-proj-perf', JSON.stringify(r3))
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
