// v1.16 测试：文档一致性。
//
// 三类回归，全部来自 1.10–1.15 的实际事故：
//   1. 相对链接与锚点失效（改标题/删文档后没人复算 slug）；
//   2. README 配置表与 DEFAULT_CONFIG 双向漂移；
//   3. README 的 stats.get 样例与 createStats() 形状不一致。
//
// 只读仓库文件，不需要 dsh 安装。

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_CONFIG } from '../lib/config.js'
import { createStats } from '../lib/stats.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const DOCS = [
  'README.md',
  'CHANGELOG.md',
  'docs/ARCHITECTURE.md',
  'docs/MEASUREMENTS.md',
  'docs/LIVE-SESSION-ANALYSIS.md',
  'docs/RENDER-ANALYSIS.md',
  'docs/HARNESS-COMPARISON.md',
  'docs/COMPATIBILITY.md',
  'docs/OPTIMIZATION-ANALYSIS.md',
  'docs/OPTIMIZATION-DEEP-DIVE.md',
  'docs/PUBLISHING.md',
  'docs/VERSIONING.md',
  'tools/runtime-probe/README.md',
]

// GitHub 风格的标题 slug：去掉 HTML 与标点，空格逐个变成连字符（不折叠）。
// Emoji 在 GitHub 上会保留，但本仓库的标题不使用 emoji，所以这里按标点处理。
const slugify = (text) => text
  .replace(/`([^`]*)`/g, '$1')
  .replace(/<[^>]+>/g, '')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]/gu, '')
  .replace(/\s/g, '-')

const headingsOf = (source) => {
  const slugs = new Set()
  let inFence = false
  for (const line of source.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    // 显式锚点优先：<a id="v1-15-0"></a> 不受 slug 算法差异影响。
    const explicit = /<a\s+id="([^"]+)"/.exec(line)
    if (explicit !== null) slugs.add(explicit[1])
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (match !== null) slugs.add(slugify(match[2]))
  }
  return slugs
}

// ---- 1. 相对链接 + 锚点 ----
const cachedHeadings = new Map()
const anchorsFor = (path) => {
  if (!cachedHeadings.has(path)) cachedHeadings.set(path, headingsOf(readFileSync(path, 'utf8')))
  return cachedHeadings.get(path)
}

let linkCount = 0
let brokenLinks = 0
for (const doc of DOCS) {
  const abs = join(root, doc)
  if (!existsSync(abs)) { check(`docs: ${doc} exists`, false); brokenLinks++; continue }
  const source = readFileSync(abs, 'utf8')
  let inFence = false
  for (const line of source.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    const pattern = /\[[^\]]*\]\(([^)\s]+)\)/g
    let match
    while ((match = pattern.exec(line)) !== null) {
      const target = match[1]
      if (/^(https?:|mailto:|#)/.test(target)) {
        if (target.startsWith('#') && target.length > 1) {
          linkCount++
          if (!anchorsFor(abs).has(target.slice(1))) {
            console.log(`       dead anchor: ${doc} -> ${target}`)
            brokenLinks++
          }
        }
        continue
      }
      linkCount++
      const [rawPath, anchor] = target.split('#')
      const resolved = normalize(join(dirname(abs), decodeURIComponent(rawPath)))
      if (!resolved.startsWith(root) || !existsSync(resolved)) {
        console.log(`       dead link: ${doc} -> ${target}`)
        brokenLinks++
        continue
      }
      if (anchor !== undefined && anchor !== '' && resolved.endsWith('.md')) {
        if (!anchorsFor(resolved).has(anchor)) {
          console.log(`       dead anchor: ${doc} -> ${target}`)
          brokenLinks++
        }
      }
    }
  }
}
check('docs: every relative link and anchor resolves', brokenLinks === 0, `${linkCount} links, ${brokenLinks} broken`)

// ---- 2. README 配置表 ↔ DEFAULT_CONFIG ----
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const configSection = (() => {
  const start = /^##\s+配置/m.exec(readme)
  if (start === null) return ''
  const rest = readme.slice(start.index + start[0].length)
  const end = /^##\s/m.exec(rest)
  return end === null ? rest : rest.slice(0, end.index)
})()
const tableKeys = new Set()
for (const line of configSection.split('\n')) {
  const match = /^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/.exec(line)
  if (match !== null) tableKeys.add(match[1])
}
const defaultKeys = new Set(Object.keys(DEFAULT_CONFIG))
const missingInReadme = [...defaultKeys].filter((key) => !tableKeys.has(key))
const extraInReadme = [...tableKeys].filter((key) => !defaultKeys.has(key))
check('docs: README config table covers every DEFAULT_CONFIG key', missingInReadme.length === 0, missingInReadme.join(','))
check('docs: README config table has no unknown key', extraInReadme.length === 0, extraInReadme.join(','))

// ---- 3. README stats 样例 ↔ createStats() ----
const statsBlock = (() => {
  const match = /"render"\s*:\s*\{/.exec(readme)
  if (match === null) return null
  let depth = 0
  const start = match.index + match[0].length - 1
  for (let i = start; i < readme.length; i++) {
    if (readme[i] === '{') depth++
    else if (readme[i] === '}') {
      depth--
      if (depth === 0) return readme.slice(start, i + 1)
    }
  }
  return null
})()
const renderKeys = Object.keys(createStats().render).sort()
const sampleKeys = statsBlock === null ? [] : [...statsBlock.matchAll(/"([A-Za-z][A-Za-z0-9]*)"\s*:/g)].map((m) => m[1]).sort()
check('docs: README stats sample includes every render key',
  renderKeys.every((key) => sampleKeys.includes(key)), renderKeys.filter((key) => !sampleKeys.includes(key)).join(','))
check('docs: README stats sample has no unknown render key',
  sampleKeys.every((key) => renderKeys.includes(key)), sampleKeys.filter((key) => !renderKeys.includes(key)).join(','))
check('docs: README documents memoryBudget:null shape',
  /"memoryBudget"\s*:\s*(null|\{)/.test(readme))

// ---- 4. 文档里引用的仓库内文件真实存在 ----
// 跳过 glob；`lib/` 只查顶层模块（`lib/types/...` 这类是上游 shell bundle 的路径）。
let deadRefs = 0
for (const doc of DOCS.filter((name) => name !== 'CHANGELOG.md')) {
  const source = readFileSync(join(root, doc), 'utf8')
  for (const line of source.split('\n')) {
    // 历史记录里明确标注「已删除/已移除/已并入」的路径允许不存在。
    if (/删除|移除|并入/.test(line)) continue
    for (const match of line.matchAll(/`((?:docs|lib|tools|tests|scripts)\/[^`\s]+)`/g)) {
      const raw = match[1].replace(/[),.;:]+$/, '').replace(/:\d+(?:-\d+)?$/, '')
      if (raw.includes('*')) continue
      if (raw.startsWith('lib/') && raw.split('/').length > 2) continue
      if (!existsSync(join(root, raw))) {
        console.log(`       dead path ref: ${doc} -> ${raw}`)
        deadRefs++
      }
    }
  }
}
check('docs: backticked repository paths exist', deadRefs === 0, `${deadRefs} dead`)

// ---- 5. 渲染文档的体量上限（1.16 起 ≤300 行）----
const renderLines = readFileSync(join(root, 'docs/RENDER-ANALYSIS.md'), 'utf8').split('\n').length - 1
check('docs: RENDER-ANALYSIS stays under 300 lines', renderLines <= 300, `${renderLines} lines`)

// ---- 5b. 元数据与 API / 模块表防漂移 ----
{
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  // locale：两份文件结构对齐、描述非空且同步到当前 0.3 能力
  const zh = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8'))
  check('metadata: locale zh/en have matching meta keys',
    JSON.stringify(Object.keys(zh.meta ?? {}).sort()) === JSON.stringify(Object.keys(en.meta ?? {}).sort()))
  check('metadata: locale descriptions are non-empty and mention fast fold',
    typeof zh.meta?.description === 'string' && zh.meta.description.length > 20
    && typeof en.meta?.description === 'string' && en.meta.description.length > 20
    && /fast fold/i.test(zh.meta.description) && /fast fold/i.test(en.meta.description))
  check('metadata: locale/package description drop retired zero-copy wording',
    !/zero-copy|零拷贝/i.test(zh.meta.description)
    && !/zero-copy|零拷贝/i.test(en.meta.description)
    && !/zero-copy|零拷贝/i.test(String(pkg.description ?? ''))
    && !/zero-copy|零拷贝/i.test(pkg.keywords?.join(' ') ?? ''))

  // README HTTP API 表覆盖 lib/api.js 的全部 method 分支
  const apiSrc = readFileSync(join(root, 'lib/api.js'), 'utf8')
  const apiMethods = [...apiSrc.matchAll(/method === '([^']+)'/g)].map((m) => m[1])
  const apiSection = (() => {
    const start = /^### HTTP API/m.exec(readme)
    if (start === null) return ''
    const rest = readme.slice(start.index + start[0].length)
    const end = /^### /m.exec(rest)
    return end === null ? rest : rest.slice(0, end.index)
  })()
  const missingApi = [...new Set(apiMethods)].filter((method) => !apiSection.includes('`' + method + '`'))
  check('docs: README HTTP API table covers every api.js method', missingApi.length === 0, missingApi.join(','))
  check('docs: README API table has no removed endpoints',
    !apiSection.includes('debug.fork') && !apiSection.includes('turnOutline.index') && !apiSection.includes('turnOutline.previews'))
  check('docs: API method set is non-empty (parser sanity)', apiMethods.length >= 8, `${apiMethods.length} methods`)

  // ARCHITECTURE 代码结构覆盖实际 lib 模块
  const arch = readFileSync(join(root, 'docs/ARCHITECTURE.md'), 'utf8')
  const libFiles = [
    ...readdirSync(join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f),
    'lib/patches/chunked-materialize.js',
  ]
  const missingModules = libFiles.filter((f) => !arch.includes(f))
  check('docs: ARCHITECTURE module map covers every lib module', missingModules.length === 0, missingModules.join(','))
  check('docs: ARCHITECTURE no longer points at removed modules',
    !arch.includes('zero-copy-fork.js') && !arch.includes('cold-writeback.js')
    && !arch.includes('agent-debug.js') && !arch.includes('turn-outline-slice.js'))
  const peerCordis = pkg.peerDependencies?.['@deepseek-ai/cordis']
  check('docs: ARCHITECTURE/PUBLISHING cordis peer matches package.json',
    typeof peerCordis === 'string'
    && arch.includes(peerCordis)
    && readFileSync(join(root, 'docs/PUBLISHING.md'), 'utf8').includes(peerCordis),
    `package=${peerCordis}`)

  // CHANGELOG：恰好一个 Unreleased，且位于第一个版本条目前
  const changelogText = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const unreleasedLines = changelogText.split('\n').map((line, i) => [line, i]).filter(([line]) => /^## \[Unreleased\]/.test(line))
  const firstVersionIndex = changelogText.split('\n').findIndex((line) => /^## \[\d/.test(line))
  check('docs: CHANGELOG has exactly one Unreleased section', unreleasedLines.length === 1, String(unreleasedLines.length))
  check('docs: Unreleased precedes the first version heading',
    unreleasedLines.length === 1 && unreleasedLines[0][1] < firstVersionIndex)

  // 已删除文档的遗留引用（仅检查文档与 lib，CHANGELOG 允许历史引用）
  const staleRefs = []
  for (const file of [...DOCS.filter((d) => d !== 'CHANGELOG.md'), ...libFiles]) {
    if (readFileSync(join(root, file), 'utf8').includes('RUNTIME-ANALYSIS.md')) staleRefs.push(file)
  }
  check('docs: no live references to removed RUNTIME-ANALYSIS.md', staleRefs.length === 0, staleRefs.join(','))
}

// ---- 6. 版本号：package.json ↔ CHANGELOG 首条，且严格递减 ----
// 规则见 docs/VERSIONING.md：版本在发布时决定，CHANGELOG 第一条就是当前发布。
{
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const versions = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]/gm)].map((match) => match[1])
  check('versioning: package.json matches the first CHANGELOG entry',
    versions[0] === pkg.version, `${pkg.version} vs ${versions[0]}`)
  check('versioning: Unreleased section exists', /^## \[Unreleased\]/m.test(changelog))

  // 预发布号（1.17.0-dev.1）也参与排序；核心版本相同后，release > prerelease，
  // prerelease 按 SemVer 的 identifier 规则比较（数字段 < 字母段）。
  const parseVersion = (value) => {
    const dash = value.indexOf('-')
    const core = dash === -1 ? value : value.slice(0, dash)
    return {
      nums: core.split('.').map(Number),
      pre: dash === -1 ? [] : value.slice(dash + 1).split('.'),
    }
  }
  const compareVersions = (left, right) => {
    const a = parseVersion(left)
    const b = parseVersion(right)
    for (let i = 0; i < 3; i++) {
      if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i] ? 1 : -1
    }
    if (a.pre.length === 0 || b.pre.length === 0) {
      if (a.pre.length === b.pre.length) return 0
      return a.pre.length === 0 ? 1 : -1
    }
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
      if (i >= a.pre.length) return -1
      if (i >= b.pre.length) return 1
      const x = a.pre[i]
      const y = b.pre[i]
      const numericX = /^\d+$/.test(x)
      const numericY = /^\d+$/.test(y)
      if (numericX && numericY) {
        if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1
        continue
      }
      if (numericX !== numericY) return numericX ? -1 : 1
      if (x !== y) return x > y ? 1 : -1
    }
    return 0
  }
  const descending = versions.every((value, index) => index === 0 || compareVersions(versions[index - 1], value) > 0)
  check('versioning: CHANGELOG versions strictly descend', descending, versions.join(' '))
  check('versioning: no duplicate CHANGELOG version', new Set(versions).size === versions.length)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
