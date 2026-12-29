# DSH Hub

一套运行在 Mac 上的 DeepSeek Harness 插件。桌面项目树汇总本地和远端会话，可直接打开项目、查找历史、查看用量和启动多角色工作流。当前验收环境有两个本地工作区和六个已登记远端，连接信息由使用者在本机配置。插件独立维护版本，用一份清单固定可共同运行的安装包。

**支持边界**　当前只验证 Apple silicon、macOS 27.0.1（26A434）、DSH 0.4.0-rc.1。其他 macOS 版本和架构未验证。Linux 是受管的 Web 执行端。工具版本见 [requirements/toolchain.json](requirements/toolchain.json)。

启动时自动登录已登记的远端，并行同步工作区与会话列表。无需先展开项目。正文在点选后读取，后台同步不会新建会话或清除未读标记。

[六端启动与首点实测](docs/verification/desktop-1.9.1.md) · [0.4.0-rc.1 发布说明](release/notes/dsh-0.4.0-rc.1.md) · [升级时的原始验收](docs/verification/dsh-0.4.0-rc.1.md)

## 接入自己的项目

`develop` 源码支持纯本地、纯远端和混合配置。一个 Linux Web Host 可以登记多个项目。项目数量按私有配置读取。Codex 和 AGY 可以分别停用、直连或使用回环代理。

- 只使用本机时，从[单项目示例](config/local.example.toml)开始，不需要 SSH 或订阅代理。
- 连接已有远端时，参考[同一主机多个项目](config/projects.example.toml)。先核对工作区 UUID 和真实路径。
- 按[配置指南](docs/project-registration.md)生成供核对的私有配置。现有 v1 登记可以继续使用。图形化管理和新主机自动部署见[后续设计](docs/design/project-registry.md)。

当前提供源码和离线构建步骤。下表的版本与原验收记录保持对应。本阶段没有发布新的安装包。

## 调整字号

打开「设置 → 通用设置 → 字号大小」。项目和会话列表、菜单、历史、用量、模型选择、侧聊和工作流面板会随会话内容一起调整。已连接的远端页面会同步更新。设回 14 px 可恢复默认大小。

标题、正文和辅助信息保留各自的比例。小窗口中的紧凑控件会限制字号或换行。「更多字体设置」中的代码和终端仍可单独调整。

## 使用工作流

在已登记项目的空白会话中，输入 `/wor` 并选中 `/workflow` 命令标签，确认“总师模式”或“调度模式”。在主输入框写目标与范围，直接发送。第一轮结束后，继续在同一主框提问或下达新目标。普通追问保留最近完成的工作流及进度。新工作流创建后，右栏切换到新任务。退出工作流会解除绑定，原有记录仍可查看。

- **总师**可以在会话权限内自己完成工作，也可委派协作者。**调度员**本人只读，可以按用户授权委派写入。普通问题不创建空任务。
- 主控根据 Skill 和当前指令选择流程与角色。内置标准研发、专题调查和独立复核，支持扩展。协作者在真实任务窗口接收本次任务说明，可以中途请示。主控答复后，原协作者在原线程继续。
- 标准研发按任务评审，按阶段验收。退回意见先交主控。总师逐项决定采纳或驳回，硬条件必须满足。调度员转交全部退回意见。任务与阶段默认各允许返工一次，修复后分别标明有无复审、复验。
- 需要逐项提交时，在当轮明确本地分支和范围。由原开发者按最终候选和提交说明提交。阶段末项等待验收和必要修复完成。下一轮重新读取默认角色配置，临时选模和提交授权不自动延续。
- 左侧保留独立任务，右侧工作台显示实际任务、角色、等待事项、裁决和提交。普通消息按 Markdown 展示，内部说明和历史回执可展开。通常只需与主控交流，干预子任务后请先核对在途请求。

[设计方案](docs/design/universal-workflows/) · [架构与关键流程图](docs/diagrams/universal-workflows/) · [验收清单](docs/design/universal-workflows/acceptance.md)

[工作流说明](source/plugins/workflows/README.md) · [接口边界](source/common/README.md)

## 插件索引

| 源码工程 | Mac 桌面 | 远端 Web |
| --- | --- | --- |
| [项目树与 Guest](source/plugins/desktop-projects/) | Desktop 1.9.2 | Guest 1.9.1 |
| [历史目录](source/plugins/history-catalog/) | 0.10.19 | 0.10.18 |
| [用量账本](source/plugins/usage-ledger/) | 0.2.20 | 0.2.19 |
| [Codingns4DSH](source/plugins/codingns4dsh/BUILD.md) | UX35 | UX35 |
| [Workflows](source/plugins/workflows/) | 1.2.5 | 1.2.5 |

共五个工程、六个插件身份、八个不同安装包。最后两项跨端共用同一份包。桌面和远端各安装五个。历史和用量按角色分别构建。

## 从干净检出开始

`develop` 保留逐次提交的开发历史，公开版将业务样例换成虚构的图册项目，并移除个人环境标识。历史验收记录只保留核验结果与测试覆盖。发布清单中的 `sourceCommit` 和包摘要对应当时实际验收的构建。公开历史经过脱敏，提交哈希与原始发布历史可能不同。

以下命令检查源码与测试样例，使用 [工具版本](requirements/toolchain.json) 中的 Node 和 Python，无需部署插件。需要构建时，参见[离线构建步骤](docs/reproducible-build.md)。个人配置、依赖和安装包均在 Git 之外维护。

```sh
umask 077
mkdir -p "$PWD/../_tmp"
export TMPDIR="$(cd ../_tmp && pwd -P)" PYTHONDONTWRITEBYTECODE=1
python3 -B scripts/privacy.py history
python3 -B -m unittest discover -s tests -p 'test*.py'
node --test source/plugins/desktop-projects/test/*.test.mjs
node --test source/plugins/workflows/tests/atlas-gate.test.mjs
```

## 本机连接与发布

公开源码在仓库上一级的 `_tmp/dsh-runtime/` 下查找 `node/bin/node`、`agy/bin/agy` 和 `tools/bin/`。旧版 v1 继续校验两个独立的订阅代理。新版 v2 默认停用未配置的订阅。远端入口依赖已准备好的 Linux Web 环境。

1. 根据[项目接入指南](docs/project-registration.md)在仓库根准备权限为 0600 的 `dsh.local.toml`。已有安装保留原登记、密钥及历史目录。
2. 用 `python3 -B scripts/hub_config.py` 检查声明。首次准备使用 `scripts/prepare_projects.py`，核对已有安装使用 `scripts/project_runtime.py`。两者只向新目标导出。
3. 依照[验收与回退手册](scripts/dsh_guard/README.md)检查安装、选择模型和工作流。授权的四个桌面入口维持原位置，模板位于 [scripts/entrypoints](scripts/entrypoints/)。正式 profile 引用仓库外按摘要保管的包，切换 Git 分支不会回滚运行中的插件。
4. 从本地 `develop` 逐补丁提交，参阅 [CONTRIBUTING.md](CONTRIBUTING.md)、[版本清单](release/manifest.json)、[验收数据](release/acceptance.json) 和 [SHA-256](release/SHA256SUMS)。公开分发前检查[第三方声明](THIRD_PARTY_NOTICES.md)及自有部分的授权范围。

## 共享 Skill

每次发布先从仓库根运行 `python3 -B scripts/hub_skill.py check`。它核对上方两列插件版本、Host 和工作流命令，检查本机 `~/.agents/skills/dsh-hub/SKILL.md` 是否匹配[规则模板](skills/dsh-hub/SKILL.md.in)及当前检出路径，并逐字节比较 `references/README.md` 与本文。

首次安装或有差异时，按[同步步骤](CONTRIBUTING.md#共享-skill-同步)复核后，在日常主检出执行 `python3 -B scripts/hub_skill.py sync`。完整 Mac 验收和正向冷切准备会拒绝不同步的 Skill。独立克隆可直接执行离线检查，无需安装共享 Skill。
