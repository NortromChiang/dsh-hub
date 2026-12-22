# DSH Hub

一套运行在 Mac 上的 DeepSeek Harness 插件。桌面项目树连接两个本地工作区与六个已登记远端。插件独立维护版本，用一份清单固定可共同运行的安装包。

**支持边界**　当前只验证 Apple silicon、macOS 27.0.1（26A434）、DSH 0.3.0-rc.4。其他 macOS 版本和架构未验证。Linux 是受管的 Web 执行端。工具版本见 [requirements/toolchain.json](requirements/toolchain.json)。

## 使用工作流

在已登记项目的空白会话中，输入 `/workflow` 并选中命令标签，接着输入“总师模式，完成 A1、A2”或“调度模式，完成 A1”，发送后由当前会话统筹工作。预检通过会直接启动。完成后可在原主框直接输入“继续完成 B1”，也可提问、查询进度或退出工作流模式。工作台保留进度、证据、历史和高级设置，详见[多轮会话图](docs/diagrams/workflow-leads/)。

- 总师负责架构与取舍。调度员按授权顺序派工。两者每次只启用一个。
- 设计和开发默认共用任务窗口。评审按任务独立，验收按阶段独立。日常通过总师或调度员下达指令。子窗口保留原生输入和停止控件，外部干预后应核对在途回执。
- 角色窗口默认显示任务和执行结果。展开“工作流原文”或“工作流回执”可查看完整协议。旧会话无需迁移，原生复制和编辑保留完整消息。
- 新建总师工作流中，评审和阶段验收的退回意见先交总师逐项裁决。开发只收到采纳项的修复指令。全部驳回记作“总师裁定放行”，与独立通过分别统计。各执行角色可中途请示，总师答复后回原窗口继续。
- 两种模式中，每项任务评审和每个阶段验收默认各允许返工一次。修复后直接推进，任务标注“已修复、未复审”，阶段标注“已修复、未复验”。已有运行沿用启动时的规则。
- 需要历史退回依据时，见[已知限制及恢复步骤](docs/acceptance.md)。独立付费 API 当前没有可验证的硬限额与对账服务。默认上限为零，预检会拒绝不可满足的配置。

[工作流说明](source/plugins/workflows/README.md) · [接口边界](source/common/README.md) · [手机工作台](scripts/dsh_mobile/README.md)

## 插件索引

| 源码工程 | Mac 桌面 | 远端 Web |
| --- | --- | --- |
| [项目树与 Guest](source/plugins/desktop-projects/) | Desktop 1.8.4 | Guest 1.8.3 |
| [历史目录](source/plugins/history-catalog/) | 0.10.13 | 0.10.12 |
| [用量账本](source/plugins/usage-ledger/) | 0.2.16 | 0.2.15 |
| [手机流](source/plugins/mobile-stream/) | 0.3.4 | — |
| [Codingns4DSH](source/plugins/codingns4dsh/BUILD.md) | UX29 | UX29 |
| [Workflows](source/plugins/workflows/) | 0.3.1 | 0.3.1 |

共六个工程、七个插件身份、九个不同安装包。最后两项跨端共用同一份包。桌面六个、远端五个。历史和用量按角色分别构建。

## 从干净检出开始

从仓库根目录运行。准备 Node 24、npm、Python 3.9 或更高版本。没有 tomllib 时需要 tomli 或含对应模块的 pip。使用锁定的依赖树和三个已核准的 Linux Plan 辅件。准备方法见 [Codingns4DSH 构建说明](source/plugins/codingns4dsh/BUILD.md)。依赖、安装器及个人运行资料不会随 Git 分发。

```sh
umask 077
mkdir -p "$PWD/../_tmp"
export TMPDIR="$(cd ../_tmp && pwd -P)" PYTHONDONTWRITEBYTECODE=1
python3 -B scripts/privacy.py history
out="$(mktemp -d "$TMPDIR/hub-build.XXXXXXXX")/out"
python3 -B scripts/build.py "$out" --node-modules "$MODULES" --sandbox-dir "$SANDBOX" --verify
python3 -B scripts/promote.py "$out"
python3 -B scripts/check_hub.py --tests --mobile
python3 -B scripts/dsh_guard/search_fleet.py --offline
```

`MODULES` 和 `SANDBOX` 使用绝对路径。也可按构建说明用 `--store-dir` 代替 `--node-modules`。离线检查不依赖个人配置。工具只从清单匹配的构建恢复本机 `release/latest/`，不会启动或改动 DSH。使用 `(cd release/latest && shasum -a 256 -c ../SHA256SUMS)` 逐包复核。

## 本机连接与发布

1. 根据 [示例](config/dsh.example.toml) 在仓库根创建权限为 0600 的 `dsh.local.toml`。先确认文件不存在，避免覆盖已有登记。填写路径、工作区、主机映射与凭据引用。实际密钥、令牌和配对资料保留在原私有存储。
2. 运行 `python3 -B scripts/hub_config.py` 和 `python3 -B scripts/project_runtime.py` 验证映射。生成运行配置前核对项目根、登录身份、桌面安装和原入口权限。使用 `--output` 只会创建新文件，禁止覆盖现有映射。
3. 依照[验收与回退手册](scripts/dsh_guard/README.md)检查安装、选择模型和工作流。授权的四个桌面入口维持原位置，模板位于 [scripts/entrypoints](scripts/entrypoints/)。正式 profile 引用仓库外按摘要保管的包，切换 Git 分支不会回滚运行中的插件。
4. 从本地 `develop` 逐补丁提交，参阅 [CONTRIBUTING.md](CONTRIBUTING.md)、[版本清单](release/manifest.json)、[验收数据](release/acceptance.json) 和 [SHA-256](release/SHA256SUMS)。公开分发前检查[第三方声明](THIRD_PARTY_NOTICES.md)及自有部分的授权范围。

## 共享 Skill

每次发布先从仓库根运行 `python3 -B scripts/hub_skill.py check`。它核对上方两列插件版本、Host 和工作流命令，检查本机 `~/.agents/skills/dsh-hub/SKILL.md` 是否匹配[规则模板](skills/dsh-hub/SKILL.md.in)及当前检出路径，并逐字节比较 `references/README.md` 与本文。

首次安装或有差异时，按[同步步骤](CONTRIBUTING.md#共享-skill-同步)复核后，在日常主检出执行 `python3 -B scripts/hub_skill.py sync`。完整 Mac 验收和正向冷切准备会拒绝不同步的 Skill。独立克隆可直接执行离线检查，无需安装共享 Skill。
