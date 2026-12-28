# 第三方来源与许可说明

本次核对的是 Codingns4DSH `0.2.3-beta.10.ux.35`（UX35）。Mac 和 Linux 共用同一份安装包。可按[构建与复核步骤](docs/reproducible-build.md)对照[发布清单](release/manifest.json)和 [SHA-256](release/SHA256SUMS)。各插件、宿主、订阅 CLI 与品牌素材分别核对。仓库尚未为其余自有部分指定统一的对外许可。

## Codingns4DSH

| 内容 | 来源与范围 |
| --- | --- |
| 插件 | [jingyi0605/Codingns4DSH](https://github.com/jingyi0605/Codingns4DSH) · [本地修改的上游基线](https://github.com/jingyi0605/Codingns4DSH/commit/2dc3e6d996953ec6b4f63626f16fac5b3958ea8a) |
| 许可 | [包声明](source/plugins/codingns4dsh/package.json) 标为 `GPL-3.0-or-later`。UX35 包内的 [GNU GPL v3 原文](source/plugins/codingns4dsh/LICENSE) 和[上游第三方声明](source/plugins/codingns4dsh/THIRD_PARTY_NOTICES) 与源码中的文件逐字节一致。 |
| 本地变更 | 2026-12-21 按 `0.2.3-beta.10.ux.29`（UX29）冻结源码导入。[构建说明](source/plugins/codingns4dsh/BUILD.md)保留导入时的源码与验收包摘要。DSH Hub 维护订阅适配、会话交接、Plan 隔离及工作流接口，UX35 增加插件界面字号同步。 |
| WorkBuddy 适配 | [初始化模块](source/plugins/codingns4dsh/src/host/cli-adapters/workbuddy-credential-bootstrap.ts) 和 [驱动](source/plugins/codingns4dsh/src/host/cli-adapters/codebuddy-driver.ts) 的对应逻辑参考或改造自 [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host/tree/78106589d07d3ad7af1079e3252afa30c2062477/packages/adapters/workbuddy/src)。上游第三方声明保留 LGPL v3 文本和改动范围。 |
| Linux 辅件 | [C 源码与 Makefile](source/plugins/codingns4dsh/dsh-hub-plan-sandbox/) 对应三个 Linux 执行端辅件。构建器单独校验编译产物，Makefile 指定动态链接 `libseccomp.so.2`。 |

上游第三方声明还覆盖其他版本或可选功能。UX35 包内文件及顺序与[打包清单](source/plugins/codingns4dsh/package-order.txt)一致。依赖锁用于还原构建环境，包含未随包分发的工具。

## UX35 客户端附带的代码

分别核对客户端源映射（含嵌套的 `sections`）和 JavaScript 模块注释，两者均指向同一组 33 个 npm 包。另计入 `client.rolldown-runtime.js` 的构建辅助代码，保留 [Rolldown 附带的其他版权声明](LICENSES/codingns4dsh-ux29/rolldown-third-party.txt)。

下表列出[依赖锁](source/plugins/codingns4dsh/pnpm-lock.yaml)对应的 34 个已安装包。与 UX29 相比，`@deepseek-ai/cordis`、`@deepseek-ai/cosmokit` 和 `@deepseek-ai/dsh-util-workspace-path` 分别从 `4.2.0-alpha.3`、`1.10.0-alpha.3`、`0.2.3-alpha.4` 更新到表中版本。逐包核对后，许可原文和 Rolldown 附带声明均与 [UX29 存档](LICENSES/codingns4dsh-ux29/)逐字节一致，因此沿用原文件及署名。

| 包 | 版本 | 许可原文 |
| --- | --- | --- |
| `@codemirror/autocomplete` | `6.20.4` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/commands` | `6.11.1` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-css` | `6.3.1` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-html` | `6.4.12` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-javascript` | `6.2.5` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-json` | `6.0.2` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-markdown` | `6.5.2` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-python` | `6.2.1` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lang-sql` | `6.10.0` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/language` | `6.13.1` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/lint` | `6.9.7` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/search` | `6.7.2` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/state` | `6.7.6` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@codemirror/view` | `6.43.15` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `@deepseek-ai/cordis` | `4.3.0` | [MIT](LICENSES/codingns4dsh-ux29/cordis-cosmokit.txt) |
| `@deepseek-ai/cosmokit` | `1.11.0` | [MIT](LICENSES/codingns4dsh-ux29/cordis-cosmokit.txt) |
| `@deepseek-ai/dsh-util-workspace-path` | `0.4.0-rc.1` | [MIT](LICENSES/codingns4dsh-ux29/deepseek-ai-dsh-util-workspace-path.txt) |
| `@lezer/common` | `1.5.5` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/css` | `1.3.9` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/highlight` | `1.2.5` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/html` | `1.3.13` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/javascript` | `1.5.6` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/json` | `1.0.3` | [MIT](LICENSES/codingns4dsh-ux29/lezer-json.txt) |
| `@lezer/lr` | `1.4.12` | [MIT](LICENSES/codingns4dsh-ux29/lezer-common.txt) |
| `@lezer/markdown` | `1.8.1` | [MIT](LICENSES/codingns4dsh-ux29/lezer-markdown.txt) |
| `@lezer/python` | `1.1.19` | [MIT](LICENSES/codingns4dsh-ux29/lezer-markdown.txt) |
| `@marijn/find-cluster-break` | `1.0.4` | [MIT](LICENSES/codingns4dsh-ux29/marijn-find-cluster-break.txt) |
| `@xterm/addon-fit` | `0.11.0` | [MIT](LICENSES/codingns4dsh-ux29/xterm-addon-fit.txt) |
| `@xterm/xterm` | `6.0.0` | [MIT](LICENSES/codingns4dsh-ux29/xterm-xterm.txt) |
| `codemirror` | `6.0.2` | [MIT](LICENSES/codingns4dsh-ux29/codemirror.txt) |
| `crelt` | `1.0.7` | [MIT](LICENSES/codingns4dsh-ux29/crelt.txt) |
| `rolldown` | `1.2.16` | [MIT](LICENSES/codingns4dsh-ux29/rolldown.txt) |
| `style-mod` | `4.1.4` | [MIT](LICENSES/codingns4dsh-ux29/style-mod.txt) |
| `w3c-keyname` | `2.2.8` | [MIT](LICENSES/codingns4dsh-ux29/w3c-keyname.txt) |

## 对外提供前核对

- UX35 所含 21 个[服务标识图标](source/plugins/codingns4dsh/assets/provider-icons/)与源码逐字节一致。上游第三方声明单列了 [R4 Coder 图标](source/plugins/codingns4dsh/assets/provider-icons/r4.svg)的来源和权利归属。全部品牌素材的独立授权与可分发范围仍需逐项确认。
- 核对其余自有插件、脚本和文档的权属及对外许可。DeepSeek Harness、Codex CLI 与 AGY CLI 由用户另行安装。
- 若另行提供安装包，同步准备该版本的完整对应源码、构建输入说明、变更记录、许可原文及本清单。核对实际分发内容后再发布。更换版本或更新客户端依赖时，重新比对包内源映射与许可目录。
