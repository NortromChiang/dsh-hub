# DSH Workflows 0.2.1

适用于 DSH 0.3.0-rc.4 与 Codingns4DSH UX29。工作流作为独立插件运行，复用 DSH 的普通任务窗口。角色说明随包发布在 `skills/workflow-roles`。工作流不修改左侧项目树，也不依赖页面保持打开。

## 开始

1. 打开已登记项目的一条普通会话，输入 `/workflow` 并选择工作流。打开右栏不会启动模型。
2. 选择总师模式（Architect-led）或调度模式（Dispatcher-led）。填写目标，必要时填项目内相对路径，例如 `examples/atlas/B1-B5/plan.md`。任务栏可以填 `A1 A2 A3 | B1 B2 | C1 C2 C3`。请检查自动提取的编号，避免把标题中的里程碑误纳入执行。使用 Markdown 计划时，会检查任务编号并记录原文摘要。
3. 如需每项任务开工前审阅设计，选择“每个任务先由我确认计划”。下一停点填 `A3` 表示该项评审通过后停，填 `A` 表示阶段验收给出结论后停。
4. 核对预检页实际模型、思考强度、停点和执行范围，再启动。默认总师、设计、开发用 Gemini Neon xhigh，调度员用 DeepSeek V4.1 Flash max，评审用 GPT-6.2 Sol ultra，验收用 GPT-6.3 Astra ultra。测试预设只对本次生效，AGY 选 Hydrogen low，Codex 选 Terra low。未登录、档位缺失、目录不可验证或服务版本不符都会阻止投递。
5. 使用总师或调度员窗口的工作台暂停、补充指令、设置停点、继续或结束。运行中以工作台控制回执为准。任务完成后用“提交复盘问题”继续询问。总师记录关键决定及依据，调度员按既定顺序投递并汇报结果，技术问题由执行方给出推荐项。

## 交接和干预

- 左栏显示真实 DSH 会话。符合相同绑定的设计和开发共用同一窗口，每项评审、每个阶段验收独立。建议只打开子窗口看进度。它们保留原生输入、停止和审批控件。原生权限请求须在产生请求的窗口核对后处理。工作流不会自动替用户授权。
- 插件通过 Host 的 sessionController 和 Codingns4DSH 提供的 codingNsSessionModels v1 选择本会话模型，复用 AGY ACP、Codex app-server 或 DSH 原生账号。UI 不承担投递。默认使用已登录订阅。指定额外 CLI 身份需要身份核验服务。独立付费 API 在此版没有可核验的硬限额与对账服务，预检会拒绝，绝不降级换模。
- 在当前项目目录执行，开发会实际写文件。建议先准备干净分支或独立工作树，避免并发编辑。角色分工由任务单约束，普通 DSH 的权限设置仍然有效。评审和验收独立核验，需修改时退回开发。开发须列出文件路径，Host 在交接及评审结束时校验已申报文件的 SHA-256。它不替代 Git 全量审计或 CI。每份文件最多 16 MiB，累计 64 MiB、512 个路径。请拆分更大的交付。
- 同一工作区一次运行一个工作流。停令须等待在途动作核对。检测到其他输入、模型变更、丢失终态或文件变化会停止派工。请查看对应窗口、执行状态和文件差异。确认空闲、保留已有成果后再在工作台核对重试。能够匹配原完成回执时沿用原结果，其他情况下重试可能重新执行。改动原计划时应核清现状、结束旧任务并用新计划重新启动。外部操作检测有时序限制。
- 在登记项目所在 Host 运行，进度存入历史配置文件所在目录下的 `workflows/<工作区摘要>/runs.sqlite`。需要 Host 在线，机器休眠、权限请求、账号失效、订阅限额或来源中断均可能暂停进度。重启从私有账本核对在途任务。不要删除账本解除阻塞。升级前检查所有执行、原生审批、自动任务及工作流状态。

## 构建和复验

在工程根目录设 `TMPDIR="$PWD/_tmp"`、`PYTHONDONTWRITEBYTECODE=1`，准备 Node 24。运行 `DSH_WORKFLOW_CONTRACT="$PWD/dsh-hub" node --test dsh-hub/plugins/dsh-workflows/tests/*.test.mjs`。浏览器回放使用 WORKFLOW_PLAYWRIGHT 指定本机 Playwright 模块，DSH_WF_RC4_ARCHIVE 指定已核验的 Linux 归档。跳过项单列。

仅在独立 DSH_HOME 才可用 DSH_WORKFLOWS_CONFIG 指定私有配置，execution 为 isolated 时运行离线样本，live 用于带白名单的隔离试点。日常运行使用 Host 的 DSH_HISTORY_CATALOG_CONFIG 和登记项目与路径，execution 为 native。

从源码目录执行 `npm pack --offline --ignore-scripts`。用 `dsh-hub/scripts/dsh_guard/workflows_release.py` 的 stage 和 verify 检查源码清单、重建内容及安装包摘要。正式部署与验收见 DSH Hub 的工作流报告。
