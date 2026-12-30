// v1.16 测试：客户端 bundle 的装载契约与生命周期对称性。
//
// 为什么需要它：`lib/client.js` 是经典脚本（不是 ESM），没有构建步骤，也没法在
// Node 里直接 import。浏览器冒烟只能证明「能用」，证明不了「关掉之后有没有残留」。
// 这里用 node:vm + 假 DOM 把 bundle 跑起来，逐项检查：
//
//   1. bundle 能被解析、注册 id、factory 不抛；
//   2. config 关闭时，采集设施（窗口/observer/监听器/__dshPerf*）全部拆干净，
//      且不碰应用的 `$stream`；
//   3. config 开启时，`$stream` 与 socket.send 被包裹；`stop()` 后**逐函数还原**，
//      highlighter 的 React root 被卸载，监听器全撤；
//   4. stop 之后再次 apply 能重装（幂等标志复位）。
//
// 只依赖 Node 内置模块：评审者 clone + npm install 就能跑，不需要 dsh 安装。

import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

let failures = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const settle = async (rounds = 3) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

// ---- 假 DOM ----

function makeElement(tag) {
  const listeners = new Map()
  const el = {
    tagName: tag,
    children: [],
    parentNode: null,
    style: {
      _props: {},
      setProperty(key, value) { this._props[key] = String(value) },
      removeProperty(key) { const old = this._props[key]; delete this._props[key]; return old ?? '' },
      getPropertyValue(key) { return Object.prototype.hasOwnProperty.call(this._props, key) ? this._props[key] : '' },
    },
    attributes: {},
    isConnected: true,
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 720,
    setAttribute(key, value) { el.attributes[key] = String(value) },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(el.attributes, key) ? el.attributes[key] : null },
    removeAttribute(key) { delete el.attributes[key] },
    hasAttribute(key) { return Object.prototype.hasOwnProperty.call(el.attributes, key) },
    appendChild(child) { el.children.push(child); child.parentNode = el; return child },
    removeChild(child) {
      const index = el.children.indexOf(child)
      if (index >= 0) el.children.splice(index, 1)
      if (child.parentNode === el) child.parentNode = null
      return child
    },
    querySelector() { return null },
    querySelectorAll() { return [] },
    getBoundingClientRect() { return { top: 0, bottom: 0 } },
    click() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type)
      if (set !== undefined) set.delete(fn)
    },
    listenerCount(type) { return type === undefined ? [...listeners.values()].reduce((n, set) => n + set.size, 0) : (listeners.get(type)?.size ?? 0) },
  }
  return el
}

function createHarness({ config, fetch: customFetch }) {
  const state = {
    styleEl: null,
    flows: [],
    observers: [],
    perfObservers: [],
    roots: [],
    unmounted: 0,
    fetchCalls: [],
    sent: [],
  }

  const documentElement = makeElement('html')
  const head = makeElement('head')
  const windowListeners = new Map()
  const windowObject = {
    __ModuleLoader__: { load(entry) { state.entry = entry } },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type)
      if (set !== undefined) set.delete(fn)
    },
  }

  const document = {
    documentElement,
    head,
    createElement(tag) {
      const el = makeElement(tag)
      if (tag === 'style') el.setAttribute('data-dsh-perf-style', '')
      return el
    },
    querySelector(selector) {
      if (selector === 'style[data-dsh-perf-style]') return state.styleEl !== null && state.styleEl.parentNode !== null ? state.styleEl : null
      if (selector === '[data-conversation-scroll]') return null
      if (selector === '[data-chat-history]') return null
      if (selector === 'nav') return null
      if (selector.startsWith('[data-chat-turn=')) return null
      return null
    },
    querySelectorAll(selector) {
      if (selector === '[data-slot="conversation.chat.flow"]') return state.flows
      return []
    },
  }

  // installContainment 的 style 节点要能被 querySelector 找到并 removeChild。
  const originalAppend = head.appendChild.bind(head)
  head.appendChild = (child) => {
    if (child.tagName === 'style') state.styleEl = child
    return originalAppend(child)
  }

  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.observed = false; this.disconnected = false; this.options = null; state.observers.push(this) }
    observe(target, options) { this.observed = true; this.options = options ?? null }
    disconnect() { this.disconnected = true }
    takeRecords() { return [] }
  }
  class FakePerformanceObserver {
    constructor(callback) { this.callback = callback; this.observed = false; this.disconnected = false; state.perfObservers.push(this) }
    observe() { this.observed = true }
    disconnect() { this.disconnected = true }
  }

  const rafQueue = []
  const flushRaf = () => {
    for (let round = 0; round < 8 && rafQueue.length > 0; round++) {
      const callbacks = rafQueue.splice(0)
      for (const callback of callbacks) callback()
    }
  }
  const sandbox = {
    window: windowObject,
    document,
    MutationObserver: FakeMutationObserver,
    PerformanceObserver: FakePerformanceObserver,
    performance: {
      now: () => Date.now(),
      memory: { usedJSHeapSize: 64 * 1048576 },
      getEntriesByType: () => [{ duration: 1234 }],
    },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      state.fetchCalls.push({ url, body: String(init?.body ?? '') })
      if (typeof customFetch === 'function') return customFetch(url, init, state)
      return { ok: true, json: async () => ({ ok: true, value: config }) }
    },
    console,
    URL,
  }
  sandbox.globalThis = sandbox
  const context = createContext(sandbox)
  runInContext(SOURCE, context, { filename: 'client.js' })

  const entry = state.entry
  const rootModule = {
    id: entry.id,
    factory: (require) => entry.factory(require),
  }

  const makeRemote = (options = {}) => {
    const socketListeners = new Map()
    const socket = {
      addEventListener(type, fn) {
        if (options.socketThrows === true) throw new Error('socket closed')
        if (!socketListeners.has(type)) socketListeners.set(type, new Set())
        socketListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        const set = socketListeners.get(type)
        if (set !== undefined) set.delete(fn)
      },
      send(data) { state.sent.push(data) },
      listenerCount() { return [...socketListeners.values()].reduce((n, set) => n + set.size, 0) },
    }
    const remote = {
      streams: options.noStreams === true ? null : { socket },
      $stream(options) { return { original: true, options } },
    }
    const originalStream = remote.$stream
    if (options.omitStream === true) delete remote.$stream
    return { remote, socket, originalStream }
  }

  const primitives = {
    MarkdownText: function MarkdownText() { return null },
    FenceMathBlock: function FenceMathBlock() { return null },
    extractMarkdownPlainText: (text) => text,
    useCodeHighlighter: () => function highlight(code) { return [code] },
  }
  const React = { createElement: (type, props) => ({ type, props }), memo: (component) => component }
  const ReactDOM = { flushSync: (fn) => fn() }
  const ReactDOMClient = {
    createRoot() {
      const root = { renders: 0, render() { root.renders++ }, unmount() { state.unmounted++ } }
      state.roots.push(root)
      return root
    },
  }
  const modules = {
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
    react: React,
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOMClient,
  }
  const requireStub = (name) => {
    if (!Object.prototype.hasOwnProperty.call(modules, name)) throw new Error(`unexpected module ${name}`)
    return modules[name]
  }

  const windowListenerCount = () => [...windowListeners.values()].reduce((n, set) => n + set.size, 0)
  const hasWindowListener = (type) => (windowListeners.get(type)?.size ?? 0) > 0
  const dispatchWindow = (type) => {
    const set = windowListeners.get(type)
    if (set !== undefined) for (const fn of [...set]) fn({ type })
  }

  return {
    state, document, windowObject, rootModule, requireStub,
    makeRemote, windowListenerCount, hasWindowListener, dispatchWindow, flushRaf,
    apply(configModule = rootModule) {
      const host = this
      const ctx = {
        get(name) { return name === 'remote' ? host.remote : undefined },
      }
      return configModule.factory(requireStub).apply(ctx)
    },
    attach(remoteBundle) {
      this.remote = remoteBundle.remote
      this.socket = remoteBundle.socket
      this.originalStream = remoteBundle.originalStream
      this.originalSend = remoteBundle.socket.send
    },
  }
}

// ---- 1. bundle 注册 ----
{
  const h = createHarness({ config: { renderTiming: false, clientContainment: false } })
  check('bundle: registers the package id', h.rootModule.id === 'dsh-large-proj-perf', h.rootModule.id)
  let mod = null
  let threw = null
  try { mod = h.rootModule.factory(h.requireStub) } catch (error) { threw = error }
  check('bundle: factory does not throw', threw === null, String(threw?.message ?? ''))
  check('bundle: exposes inject/apply', Array.isArray(mod?.inject) && typeof mod?.apply === 'function')
  check('bundle: injects remote', Array.isArray(mod?.inject) && mod.inject.includes('remote'))
}

// ---- 2. config 关闭：一切拆干净，且不碰 $stream ----
{
  const h = createHarness({ config: { renderTiming: false, clientContainment: false } })
  const remoteBundle = h.makeRemote()
  h.attach(remoteBundle)
  h.apply()
  await settle()

  check('off: __dshPerf removed', h.windowObject.__dshPerf === undefined)
  check('off: __dshPerfEmit removed', h.windowObject.__dshPerfEmit === undefined)
  check('off: idempotency flag reset', h.windowObject.__dshPerfClient === false)
  check('off: $stream untouched', h.remote.$stream === h.originalStream)
  check('off: socket.send untouched', h.socket.send === h.originalSend)
  check('off: socket listener removed', h.socket.listenerCount() === 0, String(h.socket.listenerCount()))
  check('off: window listeners removed', h.windowListenerCount() === 0, String(h.windowListenerCount()))
  check('off: mutation observers disconnected', h.state.observers.every((observer) => observer.disconnected))
  check('off: performance observers disconnected', h.state.perfObservers.every((observer) => observer.disconnected))
  check('off: no highlighter root created', h.state.roots.length === 0, String(h.state.roots.length))
}

// ---- 2b. config 关闭 + containment 开：两条开关互不牵连 ----
{
  const h = createHarness({ config: { renderTiming: false, clientContainment: true } })
  const flow = makeElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  for (let i = 0; i < 120; i++) {
    const row = makeElement('div')
    row.setAttribute('data-chat-flow-key', 'k' + i)
    flow.appendChild(row)
  }
  h.state.flows.push(flow)
  h.attach(h.makeRemote())
  h.apply()
  await settle()

  check('off+containment: style stays injected', h.state.styleEl !== null && h.state.styleEl.parentNode !== null)
  check('off+containment: dense attribute applied', flow.getAttribute('data-dsh-perf-dense') !== null)
  const css = h.state.styleEl.textContent
  check('off+containment: CSS targets offscreen rows after row 30',
    css.includes('[data-slot="conversation.chat.flow"][data-dsh-perf-dense] > [data-chat-flow-key]:nth-child(n+31)'),
    JSON.stringify(css))
  check('off+containment: CSS carries content-visibility and intrinsic size',
    css.includes('content-visibility: auto') && css.includes('contain-intrinsic-size: auto var(--dsh-perf-row-estimate, 120px)'))
  // 配置确认 renderTiming=false 后诊断设施从未创建；containment 的 observer 仍连接。
  const containmentObserver = h.state.observers.find((observer) => observer.options?.attributes !== true)
  const windowObserver = h.state.observers.find((observer) => observer.options?.attributes === true)
  check('off+containment: containment observer stays connected', containmentObserver?.disconnected === false)
  check('off+containment: no window observer created for timing off', windowObserver === undefined)
  check('off+containment: window listeners still removed', h.windowListenerCount() === 0, String(h.windowListenerCount()))
}

// ---- 2c. containment 阈值：80 行不触发，81 行在 observer 回调内同步触发，且不重复写属性 ----
{
  const h = createHarness({ config: { renderTiming: false, clientContainment: true } })
  const flow = makeElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  for (let i = 0; i < 80; i++) {
    const row = makeElement('div')
    row.setAttribute('data-chat-flow-key', 'k' + i)
    flow.appendChild(row)
  }
  let denseSets = 0
  let denseRemoves = 0
  const rawSet = flow.setAttribute
  const rawRemove = flow.removeAttribute
  flow.setAttribute = (key, value) => {
    if (key === 'data-dsh-perf-dense') denseSets++
    return rawSet(key, value)
  }
  flow.removeAttribute = (key) => {
    if (key === 'data-dsh-perf-dense') denseRemoves++
    return rawRemove(key)
  }
  h.state.flows.push(flow)
  h.attach(h.makeRemote())
  h.apply()
  await settle()
  check('containment threshold: exactly 80 rows stays normal', flow.getAttribute('data-dsh-perf-dense') === null && denseSets === 0)

  const extra = makeElement('div')
  extra.setAttribute('data-chat-flow-key', 'k80')
  flow.appendChild(extra)
  const observer = h.state.observers.find((item) => item.options?.childList === true && item.options?.subtree === true)
  observer?.callback()
  check('containment threshold: 81 rows becomes dense synchronously in observer callback', flow.getAttribute('data-dsh-perf-dense') !== null)
  check('containment threshold: dense attribute is written once', denseSets === 1, String(denseSets))
  observer?.callback()
  check('containment threshold: repeated observer callback does not rewrite attribute', denseSets === 1, String(denseSets))

  flow.removeChild(extra)
  observer?.callback()
  check('containment threshold: dropping below threshold removes attribute once', flow.getAttribute('data-dsh-perf-dense') === null && denseRemoves === 1, String(denseRemoves))
  observer?.callback()
  check('containment threshold: repeated callback does not rewrite removal', denseRemoves === 1, String(denseRemoves))
  h.dispatchWindow('pagehide')
}

// ---- 2d. clientIntrinsicHeightPx：配置的估算行高进入 CSS，非法值回退 120px ----
{
  const makeFlow = () => {
    const flow = makeElement('div')
    flow.setAttribute('data-slot', 'conversation.chat.flow')
    for (let i = 0; i < 120; i++) {
      const row = makeElement('div')
      row.setAttribute('data-chat-flow-key', 'k' + i)
      flow.appendChild(row)
    }
    return flow
  }
  const configured = createHarness({ config: { renderTiming: false, clientContainment: true, clientIntrinsicHeightPx: 300 } })
  configured.state.flows.push(makeFlow())
  configured.attach(configured.makeRemote())
  configured.apply()
  await settle()
  check('containment intrinsic: configured height used in CSS',
    configured.state.styleEl?.textContent.includes('contain-intrinsic-size: auto var(--dsh-perf-row-estimate, 300px)') === true)
  configured.dispatchWindow('pagehide')

  const invalid = createHarness({ config: { renderTiming: false, clientContainment: true, clientIntrinsicHeightPx: 0 } })
  invalid.state.flows.push(makeFlow())
  invalid.attach(invalid.makeRemote())
  invalid.apply()
  await settle()
  check('containment intrinsic: invalid height falls back to 120px',
    invalid.state.styleEl?.textContent.includes('contain-intrinsic-size: auto var(--dsh-perf-row-estimate, 120px)') === true)
  invalid.dispatchWindow('pagehide')
}

// ---- 2e. clientAutoIntrinsicHeight：首屏后采样前 30 行写入 CSS 变量；关闭/回落时清理 ----
{
  const makeMeasuredFlow = () => {
    const flow = makeElement('div')
    flow.setAttribute('data-slot', 'conversation.chat.flow')
    for (let i = 0; i < 120; i++) {
      const row = makeElement('div')
      row.setAttribute('data-chat-flow-key', 'k' + i)
      row.getBoundingClientRect = () => ({ top: 0, bottom: 200, height: 200 })
      flow.appendChild(row)
    }
    return flow
  }
  const auto = createHarness({ config: { renderTiming: false, clientContainment: true } })
  const flow = makeMeasuredFlow()
  auto.state.flows.push(flow)
  auto.attach(auto.makeRemote())
  auto.apply()
  await settle()
  check('containment auto estimate: not written before rAF sampling', flow.style.getPropertyValue('--dsh-perf-row-estimate') === '')
  auto.flushRaf()
  check('containment auto estimate: first 30 rows average written to CSS variable', flow.style.getPropertyValue('--dsh-perf-row-estimate') === '200px',
    flow.style.getPropertyValue('--dsh-perf-row-estimate'))

  while (flow.children.length > 80) flow.removeChild(flow.children[flow.children.length - 1])
  const observer = auto.state.observers.find((item) => item.options?.childList === true && item.options?.subtree === true)
  observer?.callback()
  check('containment auto estimate: clearing dense state removes estimate variable',
    flow.getAttribute('data-dsh-perf-dense') === null && flow.style.getPropertyValue('--dsh-perf-row-estimate') === '')
  auto.dispatchWindow('pagehide')

  const manual = createHarness({ config: { renderTiming: false, clientContainment: true, clientAutoIntrinsicHeight: false } })
  const manualFlow = makeMeasuredFlow()
  manual.state.flows.push(manualFlow)
  manual.attach(manual.makeRemote())
  manual.apply()
  await settle()
  manual.flushRaf()
  check('containment auto estimate: disabled keeps fixed fallback variable empty', manualFlow.style.getPropertyValue('--dsh-perf-row-estimate') === '')
  manual.dispatchWindow('pagehide')
}

// ---- 3. config 开启：包裹 → stop 还原 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  const remoteBundle = h.makeRemote()
  h.attach(remoteBundle)
  h.apply()
  await settle()

  check('on: __dshPerf exposed', h.windowObject.__dshPerf !== undefined)
  check('on: $stream wrapped', h.remote.$stream !== h.originalStream)
  check('on: socket.send wrapped', h.socket.send !== h.originalSend)
  check('on: socket listener attached', h.socket.listenerCount() === 1, String(h.socket.listenerCount()))
  check('on: highlighter root mounted', h.state.roots.length === 1, String(h.state.roots.length))
  const state = h.windowObject.__dshPerf.state()
  check('on: state() reports streams', state.streamsAvailable === true && state.streamsReason === null)
  check('on: state() reports timing on', state.timing === true)

  h.windowObject.__dshPerf.stop()

  check('stop: $stream restored to the exact original', h.remote.$stream === h.originalStream)
  check('stop: socket.send restored to the exact original', h.socket.send === h.originalSend)
  check('stop: socket listener removed', h.socket.listenerCount() === 0, String(h.socket.listenerCount()))
  check('stop: window listeners removed', h.windowListenerCount() === 0, String(h.windowListenerCount()))
  check('stop: highlighter root unmounted', h.state.unmounted === 1, String(h.state.unmounted))
  check('stop: mutation observer disconnected', h.state.observers.every((observer) => observer.disconnected))
  check('stop: performance observers disconnected', h.state.perfObservers.every((observer) => observer.disconnected))
  check('stop: __dshPerf removed', h.windowObject.__dshPerf === undefined)
  check('stop: __dshPerfEmit removed', h.windowObject.__dshPerfEmit === undefined)
  check('stop: idempotency flag reset', h.windowObject.__dshPerfClient === false)

  // stop 之后可以重装（页面内模块被重新物化时）。
  h.apply()
  await settle()
  check('re-apply: __dshPerf exposed again', h.windowObject.__dshPerf !== undefined)
  check('re-apply: $stream wrapped again', h.remote.$stream !== h.originalStream)
  h.windowObject.__dshPerf.stop()
}

// ---- 4. 重复 apply 幂等 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  h.attach(h.makeRemote())
  h.apply()
  await settle()
  const firstApi = h.windowObject.__dshPerf
  h.apply()
  await settle()
  check('idempotent: second apply keeps the first API object', h.windowObject.__dshPerf === firstApi)
  check('idempotent: only one highlighter root', h.state.roots.length === 1, String(h.state.roots.length))
  h.windowObject.__dshPerf.stop()
}

// ---- 5. 所有权：别人后来包的层不能被我们抹掉 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  h.attach(h.makeRemote())
  h.apply()
  await settle()

  const ours = h.remote.$stream
  const thirdStream = function (options) { return ours.call(this, options) }
  h.remote.$stream = thirdStream
  const thirdSend = function (data) { return h.originalSend.call(h.socket, data) }
  h.socket.send = thirdSend

  h.windowObject.__dshPerf.stop()
  check('ownership: later $stream wrapper survives stop', h.remote.$stream === thirdStream)
  check('ownership: later socket.send wrapper survives stop', h.socket.send === thirdSend)

  // 手工收尾，避免影响后续用例。
  h.remote.$stream = h.originalStream
  h.socket.send = h.originalSend
}

// ---- 6. createStreams 中途失败要回滚 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  h.attach(h.makeRemote({ socketThrows: true }))
  h.apply()
  await settle()

  check('rollback: $stream restored after a mid-install throw', h.remote.$stream === h.originalStream)
  check('rollback: socket.send untouched after a mid-install throw', h.socket.send === h.originalSend)
  check('rollback: state reports the hook failure', h.windowObject.__dshPerf.state().streamsAvailable === false)
  h.windowObject.__dshPerf.stop()
}

// ---- 7. pagehide 就是生命周期终点 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  h.attach(h.makeRemote())
  h.apply()
  await settle()
  check('pagehide: listener registered', h.hasWindowListener('pagehide'))

  h.dispatchWindow('pagehide')
  check('pagehide: $stream restored', h.remote.$stream === h.originalStream)
  check('pagehide: socket.send restored', h.socket.send === h.originalSend)
  check('pagehide: __dshPerf removed', h.windowObject.__dshPerf === undefined)
  check('pagehide: listeners all removed', h.windowListenerCount() === 0, String(h.windowListenerCount()))
}

// ---- 8. 配置挂起：在 config.get 返回前不创建诊断设施 ----
{
  let resolveConfig = null
  const h = createHarness({
    config: { renderTiming: false, clientContainment: true },
    fetch: (url) => {
      if (url.endsWith('config.get')) {
        return new Promise((resolve) => {
          resolveConfig = () => resolve({ ok: true, json: async () => ({ ok: true, value: { renderTiming: false, clientContainment: true } }) })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
    },
  })
  h.attach(h.makeRemote())
  const flow = makeElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  for (let i = 0; i < 120; i++) {
    const row = makeElement('div')
    row.setAttribute('data-chat-flow-key', 'k' + i)
    flow.appendChild(row)
  }
  h.state.flows.push(flow)
  h.apply()
  await settle()

  check('pending config: no mutation observers created', h.state.observers.length === 0, String(h.state.observers.length))
  check('pending config: no performance observers created', h.state.perfObservers.length === 0, String(h.state.perfObservers.length))
  check('pending config: no containment before config', h.state.styleEl === null && flow.getAttribute('data-dsh-perf-dense') === null)
  check('pending config: no __dshPerf exposed', h.windowObject.__dshPerf === undefined)
  check('pending config: $stream untouched', h.remote.$stream === h.originalStream)

  resolveConfig()
  await settle()
  check('config resolved: containment installed after confirmation', h.state.styleEl !== null && flow.getAttribute('data-dsh-perf-dense') !== null)
  check('config resolved: still no timing observers', h.state.observers.length === 1 && h.state.perfObservers.length === 0)
  h.dispatchWindow('pagehide')
}

// ---- 9. 配置解析前 pagehide：迟到的响应不得安装任何东西 ----
{
  let resolveConfig = null
  const h = createHarness({
    config: { renderTiming: true, clientContainment: true },
    fetch: (url) => {
      if (url.endsWith('config.get')) {
        return new Promise((resolve) => {
          resolveConfig = () => resolve({ ok: true, json: async () => ({ ok: true, value: { renderTiming: true, clientContainment: true } }) })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
    },
  })
  h.attach(h.makeRemote())
  h.apply()
  await settle()
  h.dispatchWindow('pagehide')
  resolveConfig()
  await settle()
  check('late config after pagehide: no observers', h.state.observers.length === 0 && h.state.perfObservers.length === 0)
  check('late config after pagehide: no globals', h.windowObject.__dshPerf === undefined && h.windowObject.__dshPerfClient === false)
  check('late config after pagehide: $stream untouched', h.remote.$stream === h.originalStream)
  check('late config after pagehide: no containment', h.state.styleEl === null)
}

// ---- 10. 配置请求失败：首次失败重试一次，最终失败后清理并释放幂等标志 ----
{
  const h = createHarness({
    config: { renderTiming: true },
    fetch: () => Promise.reject(new Error('network down')),
  })
  h.attach(h.makeRemote())
  h.apply()
  await settle()
  check('config failure: first failure waits for retry', h.windowObject.__dshPerfClient === true && h.windowObject.__dshPerf === undefined
    && h.state.observers.length === 0 && h.state.perfObservers.length === 0 && h.state.roots.length === 0)
  await new Promise((resolve) => setTimeout(resolve, 400))
  check('config failure: no observers/roots', h.state.observers.length === 0 && h.state.perfObservers.length === 0 && h.state.roots.length === 0)
  check('config failure: globals cleaned', h.windowObject.__dshPerf === undefined && h.windowObject.__dshPerfEmit === undefined)
  check('config failure: idempotency flag reset', h.windowObject.__dshPerfClient === false)
  check('config failure: window listeners removed', h.windowListenerCount() === 0)
  check('config failure: config.get attempted twice', h.state.fetchCalls.filter((call) => call.url.endsWith('config.get')).length === 2,
    String(h.state.fetchCalls.filter((call) => call.url.endsWith('config.get')).length))
}

// ---- 10b. 配置请求首次失败、重试成功：containment 正常安装 ----
{
  let attempts = 0
  const h = createHarness({
    config: { renderTiming: false, clientContainment: true },
    fetch: (url) => {
      if (url.endsWith('config.get')) {
        attempts += 1
        if (attempts === 1) return Promise.reject(new Error('transient'))
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, value: { renderTiming: false, clientContainment: true, clientIntrinsicHeightPx: 120 } }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
    },
  })
  h.attach(h.makeRemote())
  const flow = makeElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  for (let i = 0; i < 120; i++) {
    const row = makeElement('div')
    row.setAttribute('data-chat-flow-key', 'k' + i)
    flow.appendChild(row)
  }
  h.state.flows.push(flow)
  h.apply()
  await settle()
  check('config retry: first failure does not tear down boot', h.windowObject.__dshPerfClient === true && h.state.styleEl === null)
  await new Promise((resolve) => setTimeout(resolve, 400))
  check('config retry: second attempt installs containment', h.state.styleEl !== null && flow.getAttribute('data-dsh-perf-dense') !== null)
  check('config retry: config.get attempted twice', attempts === 2, String(attempts))
  h.dispatchWindow('pagehide')
}

// ---- 11. renderTiming 开启但 streams 不可用：flush/closeOpen 不得抛错 ----
{
  const h = createHarness({ config: { renderTiming: true, clientContainment: false } })
  const flow = makeElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  for (let i = 0; i < 10; i++) {
    const row = makeElement('div')
    row.setAttribute('data-chat-flow-key', 'k' + i)
    flow.appendChild(row)
  }
  h.state.flows.push(flow)
  h.attach(h.makeRemote({ omitStream: true }))
  h.apply()
  await settle()
  check('streams unavailable: __dshPerf exposed', h.windowObject.__dshPerf !== undefined)
  const state = h.windowObject.__dshPerf.state()
  check('streams unavailable: state reports reason', state.streamsAvailable === false && typeof state.streamsReason === 'string')
  let threw = null
  try { h.windowObject.__dshPerf.flush() } catch (error) { threw = error }
  check('streams unavailable: flush does not throw', threw === null, String(threw?.message ?? ''))
  const samples = h.windowObject.__dshPerf.state().samples
  const flushSample = samples.find((sample) => sample.kind === 'flush')
  check('streams unavailable: sample records null frames', flushSample !== undefined && flushSample.frameArrivalMs === null && flushSample.wsFrames === null,
    JSON.stringify(flushSample ?? null))
  h.windowObject.__dshPerf.stop()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
