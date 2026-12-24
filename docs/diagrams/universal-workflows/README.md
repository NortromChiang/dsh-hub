# 通用工作流图集

v1.1.0 · 2026-12-25 · 开发前设计。来源为[通用协作设计](../../design/universal-workflows/)、[原生 Plan 和运行中变更](../../design/universal-workflows/plan-approval.md)与[验收矩阵](../../design/universal-workflows/acceptance.md)。

本版保留 v1.0 的节点标识与布局，更新架构、派工、研发与中断恢复图。第七至九张新增方案审批、执行范围调整和多次返工。每张图的主文件为可编辑的未压缩 draw.io XML，同版 SVG 用于预览。

## 架构与职责边界

[编辑主文件](architecture.drawio) · [查看大图](architecture.svg)

![架构与职责边界](architecture.svg)

## 主会话启动与派工

[编辑主文件](flow-dispatch.drawio) · [查看大图](flow-dispatch.svg)

![主会话启动与派工](flow-dispatch.svg)

## 请示、合并与原窗口续做

[编辑主文件](flow-message-wakeup.drawio) · [查看大图](flow-message-wakeup.svg)

![请示、合并与原窗口续做](flow-message-wakeup.svg)

## 评审、阶段验收和一任务一补丁

[编辑主文件](flow-development.drawio) · [查看大图](flow-development.svg)

![评审、阶段验收和一任务一补丁](flow-development.svg)

## 故障重启和投递核对

[编辑主文件](flow-recovery.drawio) · [查看大图](flow-recovery.svg)

![故障重启和投递核对](flow-recovery.svg)

## 原生 Markdown 与结构化回执

[编辑主文件](flow-rendering.drawio) · [查看大图](flow-rendering.svg)

![原生 Markdown 与结构化回执](flow-rendering.svg)

## 原生 Plan、总师审批与原窗口续做

[编辑主文件](flow-plan-approval.drawio) · [查看大图](flow-plan-approval.svg)

![原生 Plan、总师审批与原窗口续做](flow-plan-approval.svg)

## 在途变更与停点

[编辑主文件](flow-live-change.drawio) · [查看大图](flow-live-change.svg)

![在途变更与停点](flow-live-change.svg)

## 返工次数与独立复核

[编辑主文件](flow-recheck.drawio) · [查看大图](flow-recheck.svg)

![返工次数与独立复核](flow-recheck.svg)
