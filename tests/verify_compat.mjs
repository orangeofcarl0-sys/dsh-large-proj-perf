// 真实 dsh 0.3 / 0.4 源码特征验证：直接读取全局安装的 dsh 内部包源码，断言插件
// 依赖的全部结构/特征标记仍然存在。mock 测试验证的是逻辑正确性，本测试
// 验证的是「补丁能否装上」——dsh 升级后跑一次就知道哪些补丁会静默失效。
//
// 依赖 scripts/link-deps.ps1 建立的 junction（解析 @deepseek-ai/dsh-session）。

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

let failures = 0
let warns = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
const warn = (label, extra = '') => {
  console.log(`WARN  ${label}${extra ? '  ' + extra : ''}`)
  warns++
}

// ---- 定位真实 dsh 根 ----
const require = createRequire(import.meta.url)
const sessionEntry = require.resolve('@deepseek-ai/dsh-session/package.json')
const dshRoot = join(dirname(sessionEntry), '..', '..', '..')
const dshPkg = JSON.parse(readFileSync(join(dshRoot, 'package.json'), 'utf8'))
const KNOWN_VERSIONS = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.1']
console.log(`dsh version: ${dshPkg.version} (root: ${dshRoot})`)
if (!KNOWN_VERSIONS.includes(dshPkg.version)) {
  warn(`dsh ${dshPkg.version} not in known list ${KNOWN_VERSIONS.join('/')}`, 'verify compatibility manually')
}
check('dsh version is on a supported 0.3 / 0.4 line (plugin 2.0)', /^0\.[34]\./.test(dshPkg.version))

const src = (pkg, file) => readFileSync(join(dshRoot, 'node_modules', '@deepseek-ai', pkg, file ?? 'lib/index.js'), 'utf8')

// ---- dsh-session / store / data：0.3 架构 ----
const sessionSrc = src('dsh-session')
const storeSrc = src('dsh-session-store')
const dataSrc = src('dsh-session-data')
check('SessionData.fork is the fork channel', dataSrc.includes('fork(childId, options)'))
check('Session construction from data present', storeSrc.includes('static fromData(') && storeSrc.includes('Session.fromData(data'))
check('fork seed builder + inherited marker present',
  sessionSrc.includes('buildForkSeed') && sessionSrc.includes('"session/end-seed"') && sessionSrc.includes('inherited: true'))
check('SessionStore.fork is gone (2.0 removed zero-copy fork)', !storeSrc.includes('fork(source, boundary, childSessionId)'))
check('state Map internals (entries/def.apply/buildCell) present',
  ['entries =', 'def.apply', 'buildCell', 'stateVersion'].every((m) => dataSrc.includes(m)))
check('sessionData.states.entries used by fold/backfill', dataSrc.includes('entries = /* @__PURE__ */ new Map()'))
check('sessionData State registry exposes buildCell', dataSrc.includes('buildCell(def, header, inheritedEventCount, events)'))

// ---- dsh-session-persistence-jsonl：分片 materialize + 冷会话补行 ----
const jsonlSrc = src('dsh-session-persistence-jsonl')
check('encodeMaterialization signature markers present (0.3)',
  jsonlSrc.includes('encodeMaterialization(meta, inheritedEventCount, events)')
  && jsonlSrc.includes('const body = eventLines(events)')
  && jsonlSrc.includes('compressZstdFrame'))
check('encodeMaterialization header-only branch (patch reuses it)',
  jsonlSrc.includes('events.length === 0') && jsonlSrc.includes('compressZstdFrame(header)'))
check('encodeMaterialization delegates on compression=none', jsonlSrc.includes('this.compression === "none"'))
check('toHeaderLine takes inheritedEventCount', jsonlSrc.includes('toHeaderLine(header, inheritedEventCount)'))
check('eventLines has no packChunkRuns (0.3 simple join)',
  jsonlSrc.includes('function eventLines(events)') && !jsonlSrc.includes('packChunkRuns'))
check('cold log memo capped (COLD_LOG_MEMO_MAX_ENTRIES = 2)',
  jsonlSrc.includes('COLD_LOG_MEMO_MAX_ENTRIES = 2'))
const formatSrc = src('dsh-session-format')
check('generation filename v0/vN rule present',
  formatSrc.includes('session.jsonl') && formatSrc.includes('session.v${generation}.jsonl'))
check('zstd artifact suffix .zstd', jsonlSrc.includes('".zstd"'))

// ---- dsh-session-projection / data：投影 fold 与缓存 ----
const projSrc = src('dsh-session-projection')
check('projection registry viewCells/getProjections present',
  projSrc.includes('viewCells = ') && projSrc.includes('getProjections('))
check('projection state entries/buildCell/stateVersion present',
  ['entries =', 'def.apply', 'buildCell', 'stateVersion'].every((m) => dataSrc.includes(m)))

const turnOutlineSrc = src('dsh-session-turn-outline')
check('turnOutline: upstream apply is still quadratic (fast fold still worthwhile)',
  turnOutlineSrc.includes('turns: [...state.turns, {')
  && turnOutlineSrc.includes('turns: [...state.turns.slice(0, -1), {'),
  'if upstream goes linear, fastTurnOutline should retire')
check('turnOutline: preview limits unchanged (50 prompt / 120 response)',
  turnOutlineSrc.includes('PROMPT_PREVIEW_LIMIT = 50')
  && turnOutlineSrc.includes('RESPONSE_PREVIEW_LIMIT = 120'))

const feedbackSrc = src('dsh-message-feedback')
check('messageFeedback projection keeps the O(n^2) targets.includes fold',
  feedbackSrc.includes('key: "messageFeedback"') && feedbackSrc.includes('state.targets.includes'))
check('surface helpers exported for fast messageFeedback',
  sessionSrc.includes('isAppendSurfaceEvent') && sessionSrc.includes('deriveEventMessage'))

const titleSrc = src('dsh-session-title')
check('titleInput projection present (full-text normalize per user message)',
  titleSrc.includes('key: "titleInput"') && titleSrc.includes('sessionTitleUserMessageOf'))

const cacheSrc = src('dsh-session-projection-cache')
check('cache API (recordFor/write/put/checkpointRowsFor) present',
  ['recordFor(id, expected)', 'async write(session)', 'async put(id, identity, rows)', 'checkpointRowsFor(']
    .every((m) => cacheSrc.includes(m)))
check('cache identity carries isSeeded/inheritedEventCount',
  cacheSrc.includes('identityOf(header, inheritedEventCount)') && cacheSrc.includes('isSeeded: header.isSeeded'))
check('cache identity requires formatVersion', cacheSrc.includes('stored.formatVersion === expected.formatVersion'))
check('SessionLogOffset imported into cache package', cacheSrc.includes('SessionLogOffset'))

// ---- dsh-session-query：事件缓存字节预算 ----
const querySrc = src('dsh-session-query')
check('memory budget: observation cache reachable via _observations.cache',
  querySrc.includes('_observations = new SessionObservationReader')
  && querySrc.includes('cache = /* @__PURE__ */ new Map()'))
check('memory budget: upstream eviction only counts entries, not bytes',
  /evictPastCapacity\(keep\)\s*\{\s*if \(this\.cache\.size <= this\.cacheCapacity\) return/.test(querySrc.replace(/\n\s*/g, ' ')))
check('backfill: app-boot provides dshHomePath; sessions root uses it',
  src('dsh-app-boot').includes('provide("dshHomePath"')
  && src('dsh-base', 'cordis.patch.yml').includes("dshHomePath('sessions')"))
check('backfill: cold log memo is entry-count bounded',
  jsonlSrc.includes('COLD_LOG_MEMO_MAX_ENTRIES = 2'))

// ---- 动态导出检查 ----
const dshSession = await import('@deepseek-ai/dsh-session')
check('SessionLogOffset exported at runtime', typeof dshSession.SessionLogOffset === 'function')
check('SESSION_FORMAT_VERSION exposed (format probe)', typeof dshSession.SESSION_FORMAT_VERSION === 'number',
  `v${dshSession.SESSION_FORMAT_VERSION}`)

// ---- 插件契约：dsh 版本门禁自检 ----
const pluginPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const enginesDsh = typeof pluginPkg.engines?.dsh === 'string' ? pluginPkg.engines.dsh : undefined
const dshPeers = Object.entries(pluginPkg.peerDependencies ?? {})
  .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
check('plugin contract: declares a dsh requirement (engines.dsh or dsh peers)',
  enginesDsh !== undefined || dshPeers.length > 0,
  enginesDsh !== undefined
    ? `engines.dsh@${enginesDsh} (peer range ignored by 0.2.1+)`
    : dshPeers.map(([n, r]) => `${n}@${r}`).join(', '))

let gate = null
try { gate = await import('@deepseek-ai/dsh-app-boot') } catch { /* 旧包无该导出 */ }
if (gate !== null && typeof gate.evaluatePluginCompatibility === 'function') {
  const issue = gate.evaluatePluginCompatibility(pluginPkg, {}, dshPkg.version)
  check('plugin contract: real evaluatePluginCompatibility accepts runtime', issue === undefined,
    issue === undefined ? `dsh ${dshPkg.version} accepted` : `WOULD BE SKIPPED: ${JSON.stringify(issue.requirements)}`)
} else {
  let semver = null
  try { semver = createRequire(join(dshRoot, 'package.json'))('semver') } catch { /* 缺失则跳过复算 */ }
  if (semver !== null) {
    const ranges = enginesDsh !== undefined ? [['engines.dsh', enginesDsh]] : dshPeers
    const mismatched = ranges.filter(([, range]) => !semver.satisfies(dshPkg.version, range, { includePrerelease: true }))
    check('plugin contract: declared dsh requirement satisfies runtime version', mismatched.length === 0,
      mismatched.length === 0 ? `dsh ${dshPkg.version} within declared range` : `WOULD BE SKIPPED: ${mismatched.map(([n, r]) => `${n}@${r}`).join(', ')}`)
  }
}

// ---- 已验版本清单与声明范围的一致性 ----
const runtimeMod = await import('../lib/runtime.js')
const runtimeKnown = runtimeMod.KNOWN_DSH_VERSIONS
check('verified list: lib/runtime.js and tests/verify_compat.mjs agree',
  runtimeKnown.length === KNOWN_VERSIONS.length && runtimeKnown.every((v) => KNOWN_VERSIONS.includes(v)),
  `runtime=[${runtimeKnown.join(',')}] test=[${KNOWN_VERSIONS.join(',')}]`)
let semverForList = null
try { semverForList = createRequire(join(dshRoot, 'package.json'))('semver') } catch { /* 缺失则跳过 */ }
if (semverForList !== null && enginesDsh !== undefined) {
  const outside = runtimeKnown.filter((v) => !semverForList.satisfies(v, enginesDsh, { includePrerelease: true }))
  check('verified list: every verified version falls inside engines.dsh',
    outside.length === 0,
    outside.length === 0 ? `${runtimeKnown.length} 个版本都在 ${enginesDsh} 内` : `OUTSIDE ${enginesDsh}: ${outside.join(', ')}`)
}

// ---- 插件清单规范：bundle 声明 + 展示元数据 ----
const patchDecl = pluginPkg.dsh?.bundle?.patch
check('plugin manifest: dsh.bundle.patch declared (load path)', typeof patchDecl === 'string' || Array.isArray(patchDecl),
  Array.isArray(patchDecl) ? patchDecl.join(', ') : String(patchDecl))
const pluginRoot = new URL('../', import.meta.url)
const localeFiles = ['locale/en.json', 'locale/zh.json']
const missingLocale = localeFiles.filter((f) => {
  try { JSON.parse(readFileSync(new URL(f, pluginRoot), 'utf8')); return false } catch { return true }
})
check('plugin manifest: bilingual locale metadata parses', missingLocale.length === 0,
  missingLocale.length === 0 ? localeFiles.join(', ') : `missing/invalid: ${missingLocale.join(', ')}`)
check('plugin manifest: exports locale subpath (host resolution)',
  pluginPkg.exports?.['./locale/*.json'] !== undefined)
check('plugin manifest: exports cordis.patch.yml subpath',
  pluginPkg.exports?.['./cordis.patch.yml'] !== undefined)
if (gate !== null && typeof gate.readPluginMeta === 'function') {
  const meta = gate.readPluginMeta(pluginPkg.name, pluginRoot.href)
  check('plugin manifest: host readPluginMeta resolves title/description/icon',
    meta !== undefined && meta.error === undefined
      && meta.title?.en !== undefined && meta.description?.zh !== undefined
      && typeof meta.icon === 'string' && meta.icon.startsWith('data:image/'),
    meta?.error ?? `title.en=${meta?.title?.en ?? 'MISSING'}`)
}
check('plugin manifest: schemastery is optional peer + devDependency (host-resolved)',
  typeof pluginPkg.peerDependencies?.['@deepseek-ai/schemastery'] === 'string'
    && pluginPkg.peerDependenciesMeta?.['@deepseek-ai/schemastery']?.optional === true
    && typeof pluginPkg.devDependencies?.['@deepseek-ai/schemastery'] === 'string'
    && pluginPkg.dependencies?.['@deepseek-ai/schemastery'] === undefined)
check('plugin manifest: cordis declared as peer (host singleton)',
  typeof pluginPkg.peerDependencies?.['@deepseek-ai/cordis'] === 'string'
    && pluginPkg.dependencies?.['@deepseek-ai/cordis'] === undefined)
check('plugin manifest: no @deepseek-ai/* copies under dependencies (profile shadow)',
  Object.keys(pluginPkg.dependencies ?? {}).every((name) => !name.startsWith('@deepseek-ai/')))

// 宿主共享包的 peer 声明必须覆盖当前安装的宿主版本（尤其 cordis / schemastery
// 的 -alpha 版本；这里用严格 semver，不依赖加载门禁的 includePrerelease）。
let semverHost = null
try { semverHost = createRequire(join(dshRoot, 'package.json'))('semver') } catch { /* 缺失则跳过 */ }
if (semverHost !== null) {
  const hostVersion = (pkg) => JSON.parse(readFileSync(
    join(dshRoot, 'node_modules', '@deepseek-ai', pkg, 'package.json'), 'utf8')).version
  const cordisRange = pluginPkg.peerDependencies?.['@deepseek-ai/cordis']
  const schemaRange = pluginPkg.peerDependencies?.['@deepseek-ai/schemastery']
  const hostCordis = hostVersion('cordis')
  const hostSchema = hostVersion('schemastery')
  check('plugin contract: cordis peer range covers host cordis',
    typeof cordisRange === 'string' && semverHost.satisfies(hostCordis, cordisRange),
    `${hostCordis} vs ${cordisRange}`)
  check('plugin contract: schemastery peer range covers host schemastery',
    typeof schemaRange === 'string' && semverHost.satisfies(hostSchema, schemaRange),
    `${hostSchema} vs ${schemaRange}`)
}

// ---- SettingsForms 桥接契约 ----
const configSrc = readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8')
const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
check('settings: plugin exports static Config schema', indexSrc.includes('export { Config }')
  && configSrc.includes('export const Config') && configSrc.includes('.volatile()'))
check('settings: listens to loader/volatile-update', configSrc.includes('loader/volatile-update'))
check('settings: uses 0.3 describe/update API (no legacy register/get)', !configSrc.includes('.register(') && configSrc.includes('settings.update'))

// ---- 客户端 bundle 清单 ----
const clientRel = typeof pluginPkg.exports?.['./client'] === 'string'
  ? pluginPkg.exports['./client']
  : pluginPkg.exports?.['./client']?.default
check('client manifest: dsh.client.platform is web', pluginPkg.dsh?.client?.platform === 'web')
check('client manifest: exports "./client" points at a bundle', typeof clientRel === 'string' && clientRel.startsWith('./'))
if (typeof clientRel === 'string' && clientRel.startsWith('./')) {
  let clientSrc = ''
  try { clientSrc = readFileSync(new URL(clientRel, pluginRoot), 'utf8') } catch { clientSrc = '' }
  check('client manifest: the declared bundle exists', clientSrc !== '', clientRel)
  check('client manifest: bundle registers through the module loader', clientSrc.includes('__ModuleLoader__.load('))
  check('client manifest: bundle declares the same id as the package', clientSrc.includes('dsh-large-proj-perf'))
  check('client manifest: bundle exports a factory returning apply()',
    /factory:\s*function/.test(clientSrc) && /apply:\s*function/.test(clientSrc))
  check('client manifest: bundle gates every UI change on host config',
    clientSrc.includes('config.clientContainment === true') && clientSrc.includes('config.renderTiming !== true'))
  check('client manifest: collector reads spec LoAF blockingDuration', clientSrc.includes('blockingDuration'))
  check('client manifest: exposes the diagnostic entrypoint', clientSrc.includes('window.__dshPerf = api'))
  check('client manifest: labels logical streams through $stream',
    clientSrc.includes("ctx.get('remote')") && clientSrc.includes('original.call(this, wrapped)'))
  check('client manifest: exposes jumpToTurn and markdown benchmark',
    clientSrc.includes('jumpToTurn: function') && clientSrc.includes('benchMarkdown: function'))
  check('client manifest: frames shape is guarded', clientSrc.includes('Array.isArray(env.streams.current.frames)'))
}

// ---- 渲染链路上游形状 ----
const chatFlowSrc = src('dsh-client-ui-chat', 'src/client/chat/ChatFlow.tsx')
check('render: chat flow still maps every entry (no virtualization to exploit)',
  chatFlowSrc.includes('entries.map(') && !chatFlowSrc.includes('useVirtualizer'))
const uiChatCss = src('dsh-client-ui-chat', 'src/client/chat/ChatView.module.css')
check('render: row wrapper has no content-visibility upstream', !uiChatCss.includes('content-visibility'))
const historySrc = src('dsh-api-session-controller', 'src/history.ts')
check('render: pagination is still message-count only (no byte cap)',
  historySrc.includes('export function paginate(') && !historySrc.includes('maxPageBytes'))
const sessionClientSrc = src('dsh-api-session-controller', 'src/client/sessions/session.ts')
check('render: first page is still 500 messages', /HISTORY_PAGE_OPTIONS = \{ maxMessages: 500/.test(sessionClientSrc))
check('render: projection getProjections is still synchronous (timing point is safe to wrap)',
  /getProjections\(\s*subject: Session \| ReadonlySessionData,\s*keys\?: ProjectionKeySelection,?\s*\): ProjectionSnapshot/.test(
    src('dsh-session-projection', 'src/index.ts').replace(/\n\s*/g, ' ')))
const journalSrc = src('dsh-api-gateway', 'src/client/journal-stream.ts')
check('render attribution: logical streams carry a name and an opener',
  journalSrc.includes('name: options.name') && journalSrc.includes('open: signal =>'))
const controlSrc = src('dsh-api-session-controller', 'src/client/transport.ts')
check('render attribution: control and event streams have distinct names',
  controlSrc.includes("'session event stream'") && controlSrc.includes("'session control stream'"))
check('render attribution: history status is exposed on the DOM',
  src('dsh-client-ui-chat', 'src/client/chat/ChatView.tsx').includes('data-chat-history'))
check('render attribution: the scroll container is a stable attribute',
  src('dsh-client-ui-conversation', 'src/client/skeleton/ConversationContent.tsx').includes('data-conversation-scroll'))
const streamClientSrc = src('dsh-api-gateway', 'src/client/stream-client.ts')
check('render attribution: the mux socket is a plain runtime property',
  streamClientSrc.includes('this.socket = socket'))
const streamServerSrc = src('dsh-api-gateway', 'src/stream-server.ts')
check('render attribution: the server stringifies and serializes writes per item',
  streamServerSrc.includes('JSON.stringify(message)') && streamServerSrc.includes('this.writes = delivery'))

console.log(failures === 0 ? (warns > 0 ? `\nALL PASS (${warns} warning(s))` : '\nALL PASS') : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
