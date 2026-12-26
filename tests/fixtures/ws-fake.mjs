// 一个假 `ws`，用来单测 lib/ws-timing.js 对 `WebSocket.prototype.send` 的包装。
//
// 为什么要临时目录里生成，而不是把 fixture 提交进仓库：lib 只认两种探测路径 ——
// 插件自身能 require 到 `ws`，或者从 `process.argv[1]` 上跳一级找 package.json 再
// require `ws`。后者要求那个目录下有个可解析的 `node_modules/ws`，而仓库 `.gitignore`
// 第 1 行就是 `node_modules/`：提交进去要么被挡掉（维护者拿到一个跑不起来的新套件），
// 要么在仓库里留一个假的 node_modules（更糟）。所以现场物化到临时目录。
//
// 必须是 **CJS**：lib 里是 `proto.send = wrapper`，而 ESM 命名空间对象的导出绑定
// 不可写（严格模式下抛 `Cannot assign to read only property 'default'`）。
//
// `package.json` 里的 `exports` 是必需的：lib 用 `require.resolve('ws/package.json')`
// 定位宿主目录，没有 `./package.json` 导出会被 ERR_PACKAGE_PATH_NOT_EXPORTED 挡掉。

import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

const ROOT = join(tmpdir(), 'dsh-lpp-ws-timing-fixture')
const WS_DIR = join(ROOT, 'node_modules', 'ws')
const BIN_DIR = join(ROOT, 'fake-bin')

const HOST_PKG = JSON.stringify(
  { name: 'ws-timing-fixture-host', version: '0.0.0', private: true, exports: { './package.json': './package.json' } },
  null, 2,
) + '\n'

const WS_PKG = JSON.stringify(
  { name: 'ws', version: '0.0.0-fake', main: 'index.js', exports: { '.': './index.js', './package.json': './package.json' } },
  null, 2,
) + '\n'

// 只保留 send 的形状：记录原生收到的参数，并在下一个微任务里回调（真 ws 也是异步的，
// 所以测试断言前必须让出一个宏任务，见 test_ws_timing.mjs 的 flush()）。
const WS_INDEX = `'use strict'
const state = { calls: [] }

class WebSocket {
  send(...args) {
    state.calls.push(args)
    const cb = typeof args[1] === 'function' ? args[1]
      : typeof args[2] === 'function' ? args[2] : null
    if (cb) queueMicrotask(() => cb(void 0))
  }
}

module.exports = { WebSocket, state }
`

const BIN = '// 占位：lib 只需要这个文件存在，好让 argv[1] 上跳一级落到 ROOT。\nexport default true\n'

if (!existsSync(join(WS_DIR, 'index.js'))) {
  mkdirSync(WS_DIR, { recursive: true })
  mkdirSync(BIN_DIR, { recursive: true })
  writeFileSync(join(ROOT, 'package.json'), HOST_PKG)
  writeFileSync(join(WS_DIR, 'package.json'), WS_PKG)
  writeFileSync(join(WS_DIR, 'index.js'), WS_INDEX)
  writeFileSync(join(BIN_DIR, 'fake-bin.mjs'), BIN)
}

// 走 require 而不是 import：要与 lib 拿到同一个模块实例（CJS 缓存保证同一份 state）。
const fixtureRequire = createRequire(join(ROOT, 'package.json'))
const fakeWs = fixtureRequire('ws')

export const state = fakeWs.state
export const FakeWebSocket = fakeWs.WebSocket
export const fakeArgv1 = join(BIN_DIR, 'fake-bin.mjs')
