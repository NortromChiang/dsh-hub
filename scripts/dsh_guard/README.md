# DSH Hub 升级验收

支持范围以[仓库说明](../../README.md)和[验收记录](../../release/acceptance.json)为准。已登记的 Linux Web Host 是 Mac 桌面的远端执行端。升级 DSH、插件、Codex CLI 或 AGY CLI 前后各跑一遍完整检查，保存两份结果。单独记录未部署、不可达、跳过和失败的环境。

仅需在干净检出中重建并核对安装包时，按[离线构建指引](../../docs/reproducible-build.md)操作。以下完整验收从包含 `dsh-hub/` 的工程根目录执行。使用 Python 3.9 或更高版本、Git 及本机已核验的依赖。先让 `PATH` 中的 Node 和 npm 匹配[已验证的工具链](../../requirements/toolchain.json)，版本检查失败时先切换工具链。

真实路径、主机和账号映射只放在权限为 `0600` 的 `dsh-hub/dsh.local.toml` 与私有存储中，结构见[配置指南](../../docs/project-registration.md)。运行日志、候选目录、包缓存和数据备份不提交 Git。

```sh
umask 077
export TMPDIR="$PWD/_tmp" PYTHONDONTWRITEBYTECODE=1
mkdir -p "$TMPDIR"
hub="$PWD/dsh-hub"
guard="$hub/scripts/dsh_guard"
release="$hub/release"
node -e '
  const expected = require(process.argv[1])
  const npm = require("node:child_process").execFileSync("npm", ["--version"], {encoding: "utf8"}).trim()
  console.log("Node", process.versions.node, "npm", npm)
  if (process.versions.node !== expected.node || npm !== expected.npm) process.exit(1)
' "$hub/requirements/toolchain.json"
```

确认工具链匹配后，继续在同一个终端执行。

```sh
python3 -B "$hub/scripts/hub_config.py"
python3 -B "$hub/scripts/hub_skill.py" check
python3 -B "$hub/scripts/check_hub.py" --mac --tests
python3 -B "$guard/check.py" --fleet
python3 -B "$guard/replay.py" --fleet
```

每条命令都要检查退出码。带 `--fleet` 的命令会访问当前配置中的全部远端，回放会在那里创建和清理临时测试。以上命令不向模型发送任务。完整发布验收依赖已安装的默认 Mac profile、签名应用和私有构建输入。缺少这些条件时可先做离线测试，不能据此认定实装通过。项目配置中禁用的订阅不执行在线 CLI 探测。

### 发布时核对 Skill

在主检出执行完整 Mac 验收（`--mac --tests`）时自动检查共享 Skill。正向冷切的 `stage` 和 `ready` 各检查一次，包括从上次核验到准备停机之间的变化。失败时先按[同步步骤](../../CONTRIBUTING.md#共享-skill-同步)处理，再继续发布。检查不会写入 Skill。远端单独更新也须从主检出完成发布前后核对。

独立克隆的离线检查、`promote.py` 和 `--candidate` 默认只核对仓内模板与发布索引。可显式加 `check_hub.py --skill` 核对共享安装。单独的 `--mac` 诊断、已停机后的 `activate`、`audit` 和 `--rollback` 不依赖本机 Skill。候选或诊断结果不能代替正式验收。

| 入口 | 覆盖范围 |
| --- | --- |
| [check_hub.py](../check_hub.py) | 分角色清单、八个包、签名桌面、实装字节、外层四个入口、工作区绑定与远端登记。加 `--tests` 跑脚本、客户端、工作流及回执测试。加 `--candidate` 会跳过日常安装核对，不能用于交付签收。 |
| [check.py](check.py) | 读取实际 Host 和 CLI，复查已登记的本机工作区、远端配置、历史归属和模型选择器。 |
| [replay.py](replay.py) | 在临时目录重建 Codingns4DSH，核对安装包与 Linux 锁文件。在真实运行库上回放压缩、历史接手、Plan、附件、权限及选模，附带 [Hub 扩展回放](hub/README.md)。 |
| [verify.py](verify.py) | 单独核对候选 Mac、Linux 运行库与分角色安装包。 |
| [deploy.py](deploy.py) | 对已有 Mac 安装执行同卷冷切与回退。不会退出、启动或热加载日常应用。 |

## 工作流与会话选模

在隔离项目的空白主会话中选中 `/workflow` 标签，检查模式选择和取消。编辑或取消时不派工。首轮直接发送后核实主会话身份，完成后用无前缀指令在同一原生线程续派。分轮回读原文、角色模型、文件和回执，确认本轮提交授权和临时选模不会自动延续。

Workflows 1.1 起需配套 Codingns4DSH UX31 或兼容更新版本。核对 `workflows/health` 的 `workflowPlan`。在隔离环境演练原生 Plan、退回改稿和同线程批准实施，验证协作工具能使用、写操作被拒绝。再验证调整范围及返工上限、独立复核、从后台恢复和线程不符时的保护。适配器声明只能证明可用性，实际执行仍要查原生日志。

检查所有本地工作区和每个远端项目的授权 `workflows/health`，确认登记的工作区一致，执行模式为 `native` 且 `sessionModels`、`workflowTools` 均为真。用 `workflows/team` 的 `includeSkills` 和 `workflows/preview` 核对角色权限、流程摘要、订阅、模型和强度。正式预设缺失时应明确提示，不能自动改用默认值。

按[协作验收清单](../../docs/design/universal-workflows/acceptance.md)区分总师直接写入、调度员只读与委派、中途请示和独立检查。模拟一项一提交时，逐项复核开发者最终说明、变更集、分支和父链。恢复前检查未决请求及原生回执，确认没有重复派工或重复提交。

模型或思考强度只剩默认项时，先核对已启用订阅的直连或代理路由及对应 Mac 的登记，再复查 `cli/models` 的预览与实时结果。只有缓存、占位或超时结果均需要继续排查。空白验收会话分别选择已启用订阅的具名模型和最低可用档，关闭菜单后重开检查回显，保留日常任务选择。

```sh
# 仅对已登记的远端运行，以第一个远端为例
python3 -B "$guard/picker.py" 1
python3 -B "$guard/workflows_mac.py" inspect
python3 -B "$guard/workflows_mac.py" verify
python3 -B "$guard/workflows_mac.py" audit
```

`inspect`、`audit` 读取现有桌面数据。只在 `verify` 中启动带合成配置的专用签名 Host，核验连续两次启动、服务注入、CLI RPC 和会话字节。该脚本已禁用旧的切换命令。签名 Host 需要仓库上一级 `scripts/` 中的入口与 [entrypoints](../entrypoints) 一致。入口缺失可能导致历史服务未注册，即使打包已成功。

### 离线样本

```sh
"$guard/工作流演练.command" --check
"$guard/工作流演练.command" --exercise
```

这条命令使用旧版协议的专用回放实例，无需订阅登录。新协作功能按上方清单单独验收。`--exercise` 覆盖八任务、暂停与重启恢复。依次用单任务、含返工的多任务、跨阶段场景核对进度、阶段停点和决策记录。工作流启动后在左侧核对协调者与各角色真实会话，设计和开发可共用同一任务窗口。默认只给协调者发指令。用合成任务模拟对子任务的意外输入或停止，状态不明时应提示核对。离线结果与真实模型实测分开记录。

## 新版验收顺序

1. 记录 Mac、各本地工作区和已登记远端的实际版本、运行路径、架构和 CLI 构建号。核验官方来源、更新通道、签名、团队标识、安装包摘要、Linux npm 完整性和锁文件。核对已登记的长连接开关，仅传递白名单字段，禁止复制进程的完整环境。
2. 在独立候选目录重建。冻结 Codingns4DSH 源码与配套依赖，补齐故障复现测试。只重建当前基线时可以使用以下命令。用私有配置读取已校验的 Codingns 依赖目录，并将 `sandbox` 指向配套沙箱依赖目录。

   ```sh
   coding_modules="$(PYTHONPATH="$hub/scripts" python3 -B -c 'from hub_config import load; print(load()["desktop"]["node_modules"])')"
   out="$(mktemp -d "$TMPDIR/dsh-rebuild-XXXXXXXX")"
   python3 -B "$hub/scripts/build.py" "$out/packages" \
     --node-modules "$coding_modules" --sandbox-dir "$sandbox" --verify
   ```

3. 候选升级在独立工作树中更新对应版本与清单，变更内容须升版。将 `C` 指向带依赖的冻结源码，`MAC` 指向签名候选 App，`X` 指向 Linux 包内的 `app/node_modules/@deepseek-ai`。`verify.py --manifest` 从脚本所在仓库的 `release/latest/` 读取实包，仅改变清单路径不会改变取包位置。

   ```sh
   python3 -B "$guard/verify.py" --target 0.4.0-rc.1 --source "$C" \
     --mac "$MAC" --linux-modules "$X" --manifest "$release/manifest.json"
   python3 -B "$hub/scripts/check_hub.py" --candidate --mac --tests
   ```

4. 用 Computer Use 在隔离桌面完成[桌面实测](#桌面实测)。先测本地，再验收独立远端工作区，逐台核对真实 Linux 上的平台专属项。检查主会话、侧聊、订阅适配、工作区历史、权限和日程。记录每个环境的结果和证据。CLI 或接口变化导致失败时，保留当前工作版本，修复后复测。
5. 任何切换均须先核对运行中回合、待输入、审批、工具、侧聊、自动任务、日程以及完整队列。已持久化的上下文通知仍算队列内容。存在未结束任务、未决状态、未知记录或近期到期的任务时，保持该 Host 运行并暂缓切换。保留同卷回退点、独立备份及原配置，逐台复查。
6. 完成逐处回读后重跑开头的完整检查，复核[版本指针](active_releases.py)、[清单](../../release/manifest.json)、[摘要](../../release/SHA256SUMS)和验收记录。所有适用环境通过、确认没有运行引用且回退窗口结束后，按项目约定清理被替换的旧包与旧源码。保留版本、校验摘要、验收证据、工作区和用户资料。不要将私有备份当作构建缓存清理。

### Mac 冷切与回退

常规流程适用于同一 Host 版本、插件成员相同的已有桌面安装。私有设置 `desktop.store` 必须和日常 profile 同卷。检查 `desktop.pnpm_cache` 和 `desktop.pnpm_store` 所指的离线缓存，未显式配置时核对 [deploy.py](deploy.py) 选取的默认目录。先保留受信任的上一版清单，设置 `previous` 为其绝对路径，`attempt` 为本次独有的简短标识。保留旧 profile 引用的归档和两个版本的清单直到回退窗口结束。

本次从 0.3.0-rc.4 到 0.4.0-rc.1 的升级同时移除一个插件。仅这对已固定的版本、旧清单摘要和新成员集可以使用联动切换。将已验签的候选应用放到 `desktop.store` 下，与日常应用和 profile 同卷。将其完整路径记为 `paired`。以下每步及回退都在动作名前加 `--paired-app "$paired"`。该路径在切换后原位保管旧版，切勿覆盖。其余版本组合不能复用这条路径。

1. `python3 -B "$guard/deploy.py" --previous "$previous" --attempt "$attempt" stage`。核对实际 `file:` 依赖、版本和摘要，将新包复制到私有按摘要分目录的缓存，离线安装并在签名隔离 Host 复验。日常应用保持运行。
2. 使用相同前缀，分别执行 `backup` 和 `ready`。备份会话、工作区、配置及 SQLite，校验原始队列、回执和工作流。任何一项不一致都要重新核查，严禁强制跳过。
3. 只有经授权且状态仍满足要求时，人工正常退出应用。再执行同一前缀的 `activate`。就绪凭证有效期十分钟。工具确认进程、数据库句柄和会话锁已释放后进行原子交换，核对原始会话前缀及允许追加的空关闭记录。验证失败时仅在应用仍关闭的条件下交换回原 profile。
4. 人工重新打开桌面，运行同一前缀的 `audit`，再运行 `check_hub.py --mac`。核对新 Host、配置、日程、会话、数据库、工作流和插件内容。检查异常时保存现场，不反复重启。
5. 要撤回已切换的插件，用同一组 `--previous` 和 `--attempt` 加 `--rollback`，从 `backup` 开始，依次重做 `ready`、经授权的正常退出、`activate`、人工重开及 `audit`。反向交换沿用最新偏好，不回写旧会话、日程或数据库。回退后按原版清单核验实装，单列其与新发布指针的差异。

联动切换先检查两份应用的签名、版本及 ASAR 摘要，停机后成对交换应用与 profile。第二次交换或后续离线检查失败时，按相反顺序撤销已完成的交换。0.4 首次启动会迁移工作区。验收时逐字段核对项目目录、归属、会话及全局设置。回退时只转换当前工作区登记，并保留转换前原件。遇到多根目录、共享环境、未完成迁移或无法无损映射的字段时会停止，不能用旧数据库代替当前数据。

### 远端核对

编号按私有配置的 `profile` 映射，不能按侧栏的展示顺序猜测。先核对远端身份、授权、队列和会话状态，再通过该 Host 已验收的部署流程切换。下列命令只负责检查，示例中的 1 表示第一个已登记的远端，可按实际配置传入多个编号。纯本地配置跳过指定远端的命令。对暂存实例使用 `--staged` 时，清单父目录名必须匹配远端暂存标识；只暂存插件且沿用原 Host 时另加 `--plugin-only`。

```sh
python3 -B "$guard/fleet.py" "$release/manifest.json" 1 --source "$C"
```

## 分角色验收和历史检索

Mac 与 Web 各用对应的历史和用量包。项目树仅属于 Mac，guest 仅属于远端。每个环境核对包名、版本、SHA-256、实际加载状态与授权工作区。同 Host 下的多个工作区分别核对。回执回放分别选择两个角色，真实 CLI 检查由 `check.py --fleet` 调用 [cli-probe.mjs](cli-probe.mjs)，验证订阅归属、当前与归档历史、正文、续聊预检、错误账号拒绝以及 AGY ACP。无样本、未确认和其他来源单列。

```sh
coding_modules="$(PYTHONPATH="$hub/scripts" python3 -B -c 'from hub_config import load; print(load()["desktop"]["node_modules"])')"
for role in mac linux; do
  DSH_CODINGNS_MODULES="$coding_modules" DSH_GUARD_ROLE="$role" node --test "$guard/receipt-replay.mjs"
done
python3 -B "$guard/search_fleet.py" --offline
python3 -B "$guard/search_fleet.py" --require-branch 1
```

搜索耗时只代表抽样范围。扩展回放的八工作区传输使用夹具，真实桌面搜索与系统通知须另外验证。

## 桌面实测

使用 Computer Use 操作实际签名应用或独立验收界面。记录每步的工作区、时间、动作、预期与可见结果，证据保存在私有目录。仅验证界面时不调用模型。

1. 在隔离项目新建空白会话，选定允许实测的订阅、模型和强度。依次输入 `正文/pla`、`正文。/pla`、`正文 /goa`，检查每种边界只出现一个菜单，选中后保留正文与附件。路径和 URL 不应误触发。取消草稿，不启动长期 Goal。另测 `/workflow` 标签、模式切换和取消。
2. 在 Plan 要求生成有随机标记的测试文件。打开计划卡片右上角预览，用「否，输入要求」替换标记。核对旧稿仍在、右栏显示新稿、文件尚未创建。点「是，执行」后读回修订标记，确认已退出 Plan 且只执行一次。过期卡片不可执行。
3. 打开 `/btw`，检查继承的订阅、模型、强度与同步范围。用合成双色图检查拖入、粘贴、预览和移除。在允许的隔离任务中切换另一订阅，选「仅本次提问」，核对答案、模型标记、主会话和附件状态。失败时保留草稿和图片。
4. 检查主输入框「状态」、原生「轨迹」、侧聊回执、日程通知和实际投递。让测试会话提出一次选择题，提交非默认项，核对应用内横幅与项目、任务标记。点击已知安全的 HTTPS 链接，验证浏览器地址和页面标题，不重发原任务。
5. 用测试会话 ID 和本地时间核对系统通知。下例仅适用于实际产生该组事件时。时间格式为 `YYYY-MM-DD HH:MM:SS`，窗口最长两小时。

```sh
python3 -B "$guard/notification_receipt.py" --session "$test_session" \
  --start "$start_local" --end "$end_local" --expected 5 --events plan,plan,done,question,done
```

可加 `--diagnose` 区分系统提交、已展示、被抑制或未确认。支持 `plan`、`done`、`question`、`approval`。只看到内部事件时将系统展示记为未验证。另核对横幅外观和点击跳转。启动期间遇到 HTTP 503，等待同一实例就绪后只读重试。

## 字号与访问验收

在隔离工作区准备一个无业务数据的随机文件，核对默认权限、主框、订阅权限和侧聊设置。保留用户明确指定的模式。先获得一次主会话回复，再让侧聊只读该文件并返回 Markdown，问题中不提供答案。检查标题、列表、加粗、代码节点和主会话游标。已挂载的远端页面修改主窗口字号后，比对正文和侧聊的实测字号、项目树尺寸并还原。

## 真实模型测试的边界

默认用离线夹具、内存回放及只读 RPC。只有获得相应授权后才在独立测试工作区实发。遵守 [smoke_choice](verify.py)，Codex 只用 Terra，AGY 只用 Hydrogen，优先选择明确存在的 `minimal`，其次是 `low`。发送前后都核对真实模型和档位。目录缺失时停止对应测试并记录，禁止自动换用默认模型、其他模型或 API。实发范围不含任何日常任务，不把这些测试限制写入用户的生产预设。
