# 通用工作流图集

v1.0.0 · 2026-12-23 · 实施设计。来源为[设计说明](../../design/universal-workflows/)及其中的验收矩阵。

首版划分主控、协作者与项目 Host 的职责，展示派工、突发事件、质量反馈与本地提交、断线核对和原生消息呈现。每张图的主文件为可编辑的未压缩 draw.io XML，同版 SVG 用于预览。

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
