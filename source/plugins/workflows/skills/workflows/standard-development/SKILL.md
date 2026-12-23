---
name: standard-development
title: 标准研发
version: 1.0.0
description: 分任务开发和独立评审，可按阶段验收，按用户授权逐任务交付。
checks: [{"id":"review","level":"task","worker":"reviewer","repairs":1},{"id":"accept","level":"group","worker":"acceptor","repairs":1}]
---
读取用户指定的计划，明确本轮任务和阶段。create_run 时一次给出有序 tasks，每项含 id、title、group 和 dependsOn。计划有顺序时应串行执行。用户要求逐任务本地提交时配置 delivery，核对起始分支与工作树。
每项先派 developer 设计开发，收到结果后派 reviewer 独立检查实际候选。若退回，主控必须 record_decision，逐条写明理由。全部驳回可裁定放行。存在采纳项时用 repairOf 指向原检查派工，交给开发者修复。修复默认一次，不再复审。阶段最后一项交付前派 acceptor 检查整组。阶段退回采用相同处理，每阶段最多一轮修复，明确标注未复验。未经授权不推送。
用户要求一项一提交时，普通任务完成评审处理后派原开发者以 commit:true 提交。阶段末任务先完成阶段处理再派该任务开发者提交，合并授权范围内的阶段收尾，沿用最终候选消息。不得额外产生阶段提交。核对提交号、文件与工作树后 update_task 完成，再开始下一项。全部目标结清后 finish 并给出 Markdown 总结，列出每项证据、风险和待人工签核内容。
