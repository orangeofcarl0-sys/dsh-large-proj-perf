# 发布流程（npm）

> **验证边界**：本文的流程以 **dsh 0.4.0-rc.1**、npm 11.x 为基准。命令行为若变化，
> 以实际输出为准。

本文面向发布者：清单约定、发布前检查、发布与核验、版本号策略。

## 发布约定

| 项 | 约定 | 依据 |
|---|---|---|
| 包名 | 非 scoped，`dsh-` 前缀 | 与其他社区插件一致（`dsh-better-sidebar`、`dsh-spend` 等） |
| `publishConfig.access` | `public` | 所有权威插件都显式声明，防误设私有 / 发布被拒 |
| `type` | `module` | 与官方包一致（ESM） |
| `main` / `exports` | `lib/index.js`；显式暴露 `./locale/*.json`、`./cordis.patch.yml`、`./package.json` | 宿主经 Node 解析读取 locale 与 patch 子路径 |
| `files` | 白名单：`lib`、`scripts`、`docs/*.md`、`docs/assets`、`locale/*.json`、`icon.svg`、`cordis.patch.yml`、`README.md`、`CHANGELOG.md`、`LICENSE` | 避免发布测试、开发产物与 `docs/runtime-report` 历史归档 |
| `engines.node` | `>=22.15.0` | 依赖 `node:zlib` 的 zstd 接口 |
| `engines.dsh` | `>=0.3.0-alpha.1 <0.5.0-0` | dsh 0.2.1+ 的加载门禁只读此项（按 `includePrerelease` 判定）；2.0 支持 0.3.x 与 0.4.x |
| `peerDependencies` | dsh 范围与 `engines.dsh` 一致；`@deepseek-ai/cordis` 用 `^4.1.0 || ^4.2.2-alpha.3`（覆盖 0.3 的 4.2.x 与 0.4 的 4.2.2-alpha.3 / 4.3.0）；`@deepseek-ai/schemastery` 用 `^3.20.0-alpha.4 || ^3.20.2-alpha.3`（optional，同时在 `devDependencies` 镜像；`||` 第二段带同 tuple 预发布号才能被严格 semver 接受；覆盖 0.4 的 3.20.2-alpha.3 / 3.21.0） | 0.2.0 及之前的门禁读 dsh 项；宿主共享包由 runtime resolution 提供，不装副本 |
| `dependencies` | 运行期真实 import 的独立第三方包（当前无）；**不要放 `@deepseek-ai/*`** | 漏声明会导致能力静默降级；写进 dependencies 会被 pnpm 实体安装进 profile 根，遮蔽宿主（`undo_doctor` shadow） |
| `dsh.bundle.patch` | `./cordis.patch.yml` | dsh 加载插件的必需声明 |
| `icon` + `locale/*.json` | 双语标题、描述、图标 | 插件管理器的展示元数据 |
| `scripts.prepublishOnly` | `npm test` | 发布前强制跑全套测试 |

声明 `files` 白名单后，npm 只自动附带 `package.json`、`README*`、`LICENSE*` 与
`main` 指向的文件。`CHANGELOG.md`、`docs/` 必须显式列入白名单才会发布。

`tests/`、`tools/` 不在白名单内，因此不会发布——这是有意的：`tests/` 需要 junction
到全局 dsh，对终端用户无意义。

`@deepseek-ai/*` 宿主共享包（`dsh`、`dsh-session`、`cordis`、`schemastery`）只声明在
`peerDependencies`（可选的在 `devDependencies` 镜像），**不得写进 `dependencies`**：
dsh profile 用 pnpm hoisted 链接器安装，依赖会被实体安装到 profile 根
`node_modules/@deepseek-ai/*`（`schemastery` 还会带上传递依赖 `cosmokit`），在模块
解析序上比宿主自带副本更近，`undo_doctor` 会判为 shadow。

## 发布前检查清单

```sh
# 0) 前置：把全局 dsh 的嵌套依赖 junction 到仓库（否则下一步必失败）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\link-deps.ps1

# 1) 全套测试必须全绿（prepublishOnly 也会再跑一次）
npm test

# 2) 确认打包内容
npm pack --dry-run

# 3) 确认版本号与 CHANGELOG 对应
grep '"version"' package.json
```

打包内容应含：`LICENSE`、`README.md`、`CHANGELOG.md`、`cordis.patch.yml`、
`icon.svg`、`locale/*.json`、`docs/*.md`、`docs/assets/*`、`package.json`、
`lib/**`、`scripts/*.ps1`。
**不应**出现 `tests/`、`tools/`、`docs/runtime-report/`、`*.log`、`*.tgz`、`node_modules/`。

> `scripts/` 会被发布（用户需要 `start-dsh.ps1`）；**开发者专用脚本放 `tools/`**
> （不在白名单内）。当前 `scripts/` 下只有 PowerShell 脚本，若将来放入 shell 脚本，
> 注意 `files: ["scripts"]` 会把它们一并发布。

`prepublishOnly` 跑的是 `npm test` → `tests/run.mjs`，它让每个套件在独立子进程中
执行：早期版本把所有套件串在同一个 Node 进程里，重负载套件（zstd 压缩/解压数十 MB）
累积的堆碎片会在发布时偶发触发 V8 崩溃（实测 exit 134）。子进程隔离既消除该崩溃，
也让单个套件的失败不掩盖其余套件的结论。

## 发布

```sh
# 首次（或凭证过期后）：登录官方 registry
npm login --registry=https://registry.npmjs.org

# 发布（publishConfig.access=public 已声明，无需额外参数）
npm publish
```

**必须走官方 registry**（`registry.npmjs.org`）——镜像站只读，不可发布。若本机到
官方 registry 的直连不通，按你的网络环境自行配置代理，例如：

```sh
export npm_config_proxy=<your-proxy-url>
export npm_config_https_proxy=<your-proxy-url>
```

### 适配 dsh 测试版：默认预发布，满足条件可直接发稳定版

本轮适配目标是 dsh 的测试版（`-alpha.N` / `-beta.N` / `-rc.N` / `-dev.N`）时，
默认用预发布号并显式挂 `next`（规则见 [VERSIONING.md](VERSIONING.md) §4.1）：

```sh
# 1) 确认预发布号未被占用
npm view dsh-large-proj-perf@<X.Y.Z-dev.N> version

# 2) 发布到 next；latest 保持不变
npm publish --registry=https://registry.npmjs.org --tag next

# 3) 确认两个 tag 各自指向正确版本
npm view dsh-large-proj-perf dist-tags
# 期望：latest: <上一个稳定版>   next: <X.Y.Z-dev.N>

# 4) 测试者按精确版本安装（最稳）或 @next
dsh plugin --profile web add dsh-large-proj-perf@<X.Y.Z-dev.N>
```

如果已在当前 dsh 测试版上完成等价验证（上游作用点源码比对无变化、`npm test` 全绿、
真实进程基础冒烟通过），可按 §4.1 例外直接发布稳定版并移动 `latest`；在
`CHANGELOG` 中写明测试版版本与验证范围，并注明 `latest` 移动对旧 dsh 稳定版用户
的影响（会被 `engines.dsh` 门禁拒绝）。

### 发布后核验

```sh
# 1) 确认 dist-tag 指向新版本
npm view dsh-large-proj-perf dist-tags

# 2) 拉回 tarball 并比对 shasum（与发布输出里的 shasum 应一致）
npm pack dsh-large-proj-perf@<version>

# 3) 解包检查内容
tar -tzf dsh-large-proj-perf-<version>.tgz
```

`npm publish` 报成功后，registry 的完整元数据可能有数分钟传播延迟，期间 tarball
可能返回 404。此时**不要重复发布**（会因版本已存在而失败），按上面的命令轮询即可。

```sh
# 建 tag（建议）
git tag -a v<version> -m "<version>"
git push origin v<version>
```

## 版本号策略

选号规则、开发中的 `[Unreleased]` 约定、预发布号与发错处理见
[VERSIONING.md](VERSIONING.md)。发布相关的三条硬约束：

- **版本号只在发布时决定**：开发轮次不逐次改 `package.json`，变更先记在
  `CHANGELOG.md` 的 `[Unreleased]`；发布时再按变更性质选 MAJOR / MINOR / PATCH。
- **`engines.dsh` 收紧算 MAJOR**：即使用户代码零改动，旧 dsh 会被加载门禁拒绝。
- **适配 dsh 测试版默认走预发布**：目标 dsh 是 alpha / beta / rc / dev 时，插件默认用
  `X.Y.Z-dev.N` / `-rc.N` 并 `--tag next`；若已完成作用点源码比对、全套测试与真实
  进程冒烟等等价验证，可按 [VERSIONING.md](VERSIONING.md) §4.1 例外直接发布稳定版并
  移动 `latest`（须在 CHANGELOG 写明验证范围与影响）。

升级 dsh 大版本（如 0.3 → 0.4）时，**必须同步更新 `engines.dsh` 的上界并把这个
dsh 版本加入 `KNOWN_DSH_VERSIONS`**，否则 dsh 会因门禁跳过本插件（见
`docs/COMPATIBILITY.md`）；若新版本改变了宿主共享包的预发布版本号，peer 范围也要
用 `|| ^新版本` 显式补上同 tuple 的预发布号。

**版本号以 `package.json` 为唯一来源。** 文档中不写死版本号，避免漂移。
`CHANGELOG.md` 的第一个版本条目必须与它相等——`tests/verify_docs.mjs` 会断言。
