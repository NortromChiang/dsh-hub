---
name: standard-development
title: 标准研发
version: 1.1.1
description: 分任务开发和独立评审，可按阶段验收，按用户授权逐任务交付。
checks: [{"id":"review","level":"task","worker":"reviewer","repairs":1},{"id":"accept","level":"group","worker":"acceptor","repairs":1}]
---
读取用户指定的计划，明确本轮任务和阶段。create_run 时一次给出有序 tasks，每项含 id、title、group 和 dependsOn。计划有顺序时应串行执行。用户要求逐任务本地提交时配置 delivery，核对起始分支与工作树。
每项先派 developer 设计开发。需要先审方案时在任务或派工上指定 plan:true，经总师批准后由原开发者实施。方案评议与交付检查分开。收到结果后派 reviewer 独立检查实际候选。若退回，主控必须 record_decision，逐条写明理由。全部驳回可裁定放行。存在采纳项时用 repairOf 指向原检查派工，交给开发者修复。任务与阶段各默认返工一次。阶段最后一项交付前派 acceptor 检查整组。若用户另定次数，先按本轮用户指令用 adjust_run 调整对应检查上限。返工后检查为 recheck-required 时，必须重新 dispatch 同一检查角色，由新的独立窗口复核最新候选，复核通过或处理退回后才能继续。最后一次返工后明确标注未复审或未复验。未经授权不推送。
用户要求一项一提交时，提交前先检查目标所属阶段。若为本轮阶段末项，先派 acceptor，等阶段检查及其退回项全部处理。普通任务完成评审处理即可进入提交。核对最终候选的自测证据，区分局部重测和完整回归，核对最终版本的实际退出码，不能把未复核的返工写成独立通过。

派原开发者以 commit:true 提交，合并授权范围内的阶段收尾，沿用最终候选消息。不得额外产生阶段提交。核对提交号、文件与工作树后 update_task 完成，再开始下一项。最后一个目标命中停点时只需汇总，不得继续派工。全部目标结清后 finish 并给出 Markdown 总结，列出每项证据、风险和待人工签核内容。
