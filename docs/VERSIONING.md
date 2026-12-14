# 版本号与发布节奏

> 本文是版本号规则的唯一来源。当前版本值只看 `package.json` 的 `version`；
> 本文不写死版本号，避免漂移。

## 1. 一句话

**版本号在发布时决定，不在每轮开发结束时决定。** 开发中的变更先累积在
[CHANGELOG.md](../CHANGELOG.md) 的 `[Unreleased]` 下；决定发布时，才按变更性质
选 MAJOR / MINOR / PATCH。

## 2. 为什么改

npm 上可见的版本序列是 `1.4.0 → 1.10.1 → 1.16.0`，看起来像跳号。实际原因是：

| npm 可见 | 本地 CHANGELOG | 说明 |
|---|---|---|
| 1.4.0 | 1.4.0 | 旧习惯发布 |
| — | 1.5–1.9 | 开发轮次，版本号每轮 +1，但从未 publish |
| 1.10.1 | 1.10.1 | 最后一次按旧习惯发布 |
| — | 1.11–1.15 | 开发轮次，未 publish |
| 1.16.0 | 1.16.0 | 当前发布；含 1.11–1.16 全部变更 |

内容没有丢，但版本号失去了发布语义，而且把破坏性变更（1.11.0 收紧
`engines.dsh`）埋进了 minor。从 1.16.0 起执行本文规则；**已发布的 1.16.0 不回滚、
不重发**。

## 3. 选号规则

| 变更性质 | 号 | 例子 |
|---|---|---|
| **破坏性**：`engines.dsh` 收紧到不兼容、移除配置键或能力、改变默认行为、导出变更 | **MAJOR** | 1.11.0 把 engines 从 `>=0.1.0-rc.6` 收紧到 `>=0.2.2-rc.1`，按本规则应为 2.0.0 |
| **新增能力**：新配置键（默认关）、新诊断字段、可观察的行为改进 | **MINOR** | 新增 `renderTiming` / `stats.render.sends` |
| **修复与杂项**：bug 修复、文档、元数据、只扩展支持的 dsh 版本且不改行为 | **PATCH** | 1.10.1 |

判定顺序：先看有没有破坏性，再看有没有新增能力，最后才是 patch。

**`engines.dsh` 的收紧一律算 MAJOR**，即使代码零改动——用户升级后插件会被加载
门禁拒绝，这是实实在在的破坏。

## 4. 开发中的版本

- 不逐轮改 `package.json`。内部轮次的变更全部写在 `## [Unreleased]`。
- 需要发布测试版时用预发布号：`X.Y.Z-dev.N` / `X.Y.Z-rc.N`，并显式
  `npm publish --tag next`；`latest` 只指向稳定版。
- 一个版本号只能发布一次。发布前先确认不存在：
  `npm view dsh-large-proj-perf@<version> version`。

### 4.1 上游 dsh 测试版适配：默认预发布，充分验证后可发稳定版

**默认做法**：本轮适配目标是 dsh 的测试版（`-alpha.N` / `-beta.N` / `-rc.N` /
`-dev.N` 等非稳定版本）时，先用插件预发布号发布：

1. 插件版本使用预发布号：`X.Y.Z-dev.N` 或 `X.Y.Z-rc.N`；
2. `npm publish` 显式 `--tag next`（或 `--tag alpha`），`latest` 保持在最后一个
   与**稳定版 dsh** 兼容的插件版本；
3. `CHANGELOG` 条目写明适配的 dsh 测试版，例如
   `适配 dsh 0.3.0-alpha.1（Session/data 分层）`。

**例外：充分验证后可直接发稳定版**。如果已在当前 dsh 测试版上确认插件作用链路
等价且测试全绿（至少：上游作用点源码比对无变化、`npm test` 全绿、真实进程基础冒烟
通过），可以直接按稳定版本号发布并移动 `latest`，不必等待上游稳定版，也不必重跑
未变化热路径的性能基准。采用该例外时必须在 `CHANGELOG` 写明：

- 适配的 dsh 测试版与验证范围（哪些链路实际验证、哪些因上游作用点未变而沿用既有
  测量）；
- `latest` 移动后，旧 dsh 稳定版用户会看到新版本但被 `engines.dsh` 加载门禁拒绝。

原因：dsh 测试版本身可能再次破坏接口，所以默认仍走预发布；版本号与 dist-tag 是
让 `npm install` 默认行为保持安全的机制。只有验证充分、且明确接受 `latest` 移动
的后果时才使用稳定版例外。

如果同一批改动里有一部分是稳定版 dsh 也需要的修复，应优先把那部分作为正常
PATCH 发布；测试版专属适配再单独处理。

## 5. 发布清单

1. `npm test` 全绿（`prepublishOnly` 会再跑一次）。
2. 把 `[Unreleased]` 改成 `## [X.Y.Z] — YYYY-MM-DD`，按 §3 选号；若目标 dsh 是
   测试版且未满足 §4.1 的稳定版例外，使用预发布号（`X.Y.Z-dev.N` / `-rc.N`）。
3. `package.json` 的 `version` 改成同一个值。
4. `npm pack --dry-run` 核对文件清单。
5. 提交 `release: X.Y.Z`，打 `vX.Y.Z` tag。
6. 稳定版（含 §4.1 例外）：`npm publish --registry https://registry.npmjs.org`；
   预发布：`npm publish --registry https://registry.npmjs.org --tag next`，**不要移动
   `latest`**。
7. `npm view dsh-large-proj-perf dist-tags` 确认 `latest` 指向预期版本；有预发布时
   额外确认 `next` 指向新预发布。
8. push commit 与 tag。

具体命令与 registry 注意事项见 [PUBLISHING.md](PUBLISHING.md)。

## 6. 发错了怎么办

- 优先**向前修**：发一个新的 PATCH / MINOR，而不是删版本。
- 只有发布 72 小时内、且属于安全 / 法律 / 不可修复的元数据错误时，才考虑
  `npm unpublish`；它会让已安装的用户看到版本消失。
- 已 push 的 tag 不删改；补一个新版本，tag 跟着新版本走。

## 7. 与文档的关系

- `package.json` 的 `version` 是当前值；`CHANGELOG.md` 的第一个版本条目必须与它
  相等。这条由 `tests/verify_docs.mjs` 断言。
- 文档正文不写死当前版本号；需要指代版本时用「当前发布」或相对描述。
- 历史条目保留发布当时的版本号与数字，不随新版本回改。
