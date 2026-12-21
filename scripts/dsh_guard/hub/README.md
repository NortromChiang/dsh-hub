# Hub 扩展回放

在仓库根目录使用 Node 24、Python 3 和 Git。运行前在 PATH 中选择 Node 24。临时文件位于仓库内的 `_tmp/`，回放结束后自动清理。

```sh
guard=scripts/dsh_guard/hub
export DSH_GUARD_SOURCE="$PWD/_tmp/candidate/src"
python3 -B "$guard/check.py"
python3 -B "$guard/check.py" --source "$DSH_GUARD_SOURCE" --runtime "$runtime"
```

先将待检版本的源码准备到指定目录，包括 `tree`、`history-mac`、`history-web`、`ledger-mac`、`ledger-web`。命令行参数 `--source` 优先于环境变量。套件不自动读取其他版本。

默认读取私有配置 `desktop.runtime` 对应的 Linux x64 安装包，按照 [验收记录](../../../release/acceptance.json) 校验 SHA-256 后解包。如指定 `--runtime`，则直接使用解包后的 `app/node_modules/@deepseek-ai`，不加载私有配置。两种方式都核对 Host 版本和 `app/package-lock.json`。Mac 还会验证官方 App 的版本、签名和团队标识，在隔离目录链接签名应用中的原生文件锁模块。不会修改调用方的运行库。

## 验证范围

- 20a 的[已读回放](tests/task-journal.test.mjs)覆盖旧记录、回执迟到、保存失败和跨重启的新提醒。审批、问题、待发送内容和待核实的执行仍保留。
- 19i 的[桌面入口回放](tests/git-panel.test.mjs)加载 Mac 和 Web 的真实插件入口，使用内存中的界面和请求替身。检查「变更」「上下文」及自动弹出入口已移除，状态页能核对主任务和侧聊回执，历史预览里接入侧聊时保留草稿且不发消息。旧版单独执行原有面板测试。
- [任务日志与队列](tests/task-journal.test.mjs)覆盖日程变更通知和实际投递。只有来源、消息结构及格式均匹配的通知才从可见排队数中扣除。「状态」单列通知，「待处理 → 队列中」仍能显示实际投递和普通排队消息。原始队列数量继续用于交接和停机检查。不能识别的内容保留计数。
- [工作树与回执](tests/review-host.test.mjs)检查普通会话不再挂载 Git 快照和等待钩子，旧绑定在重启后仍生效，目录替换或未完成绑定会阻止继续。使用临时仓库回放宿主的权限、评论、提交和恢复逻辑。[Git 服务测试](tests/git-workflow.test.mjs)可显式创建测试快照，只向本机临时裸仓库推送。服务测试通过不代表桌面仍有这些操作入口，也不表示已验证真实 HTTPS 或 SSH 推送。
- Mac 角色运行完整套件。Linux 角色另跑历史来源、任务日志、回执与计划审批等测试。角色表示选取哪一份插件源码。真实主机验收仍需通过外层回放完成。
- Python 复核队列扫描与 Observer 对冷会话、待接收、已领取、已中断和不支持格式的判断。
- 搜索性能使用 8 个隔离工作区和 30 组固定关键词，远端传输由夹具模拟。输出不代表真实网络和桌面耗时。
- Node 跳过、取消、待办和失败均会令回放失败。两项桌面检查只做语法校验，均不计入通过数。默认回放不会启动桌面、连远端或发模型请求。

## 单独检查桌面

**退出与恢复**只在 macOS 执行。显式提供已暂存的隔离桌面插件配置，路径必须位于仓库上一级的 `_tmp/dsh-…/` 内，以 `stage/dsh-home/profiles/desktop` 结尾。请使用仅有插件、没有工作区数据的 seed，不能传日常配置或符号链接。可选第二个参数为 1 到 30 次重启。指定候选源码后同时核对队列保护模块摘要。

```sh
export TMPDIR="$(dirname "$PWD")/_tmp"
node "$guard/queue/desktop-exit.mjs" "$seed" 30
```

此命令在单独的临时目录启动签名 App 的 Desktop Host 子进程，禁止外连，仅对临时本机会话执行空的 `/plan` 命令。按轮核对退出握手、压缩日志字节及队列顺序，发现实际模型回合、队列取消或异常退出就会失败。它与操作图形界面的验收分开。

**桌面搜索**由已有授权的隔离桌面回放程序导入 `tests/search-desktop.mjs`，执行 `await measureFinder(app, {trials: 30})`。需要默认的 8 个工作区均已就绪，且没有打开的对话框。此项会经搜索界面向就绪工作区发送固定的公共测试词，仅返回计数与时间。不会自行启动桌面或切换环境。
