# Codingns4DSH · DSH Hub 订阅适配器

[English](README.en.md) · [上游工程](https://github.com/jingyi0605/Codingns4DSH) · [第三方声明](THIRD_PARTY_NOTICES)

本目录是 DSH Hub 维护的修改版。它通过本机已登录的 Codex CLI 和 Antigravity CLI 提供订阅会话，支持原生历史接手、Plan、工作流选模和会话权限。使用 DSH Hub 配套的历史目录、项目树与用量插件，具体版本见仓库的 `release/manifest.json`。

在输入框选择订阅、模型和思考强度。模型目录不可用时先检查该工作区所属 Host 的 CLI 登录和连接状态。通用设置中的正文字号同时作用于模型菜单和接手面板。代码和终端仍可单独调整。

## 来源和构建

2026-12-28 更新。UX35 修复界面字号作用域和大字号布局。完整构建要求见源码树中的 `source/plugins/codingns4dsh/BUILD.md`。由 DSH Hub 维护的版本仅启用部分上游功能，原版说明和界面预览见[上游基线](https://github.com/jingyi0605/Codingns4DSH/tree/2dc3e6d996953ec6b4f63626f16fac5b3958ea8a)。

## 鸣谢

感谢 **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** 的作者与社区，为多 Agent 集成提供灵感与实现参考。Codingns4DSH 是独立项目，与 CodexHost 无隶属关系。

感谢适配器贡献者及上游贡献者：

- [chenjunyi000](https://github.com/chenjunyi000)：MiniMax Code、ZCode（[#6](https://github.com/jingyi0605/Codingns4DSH/pull/6)、[#7](https://github.com/jingyi0605/Codingns4DSH/pull/7)）。
- [mouzhi](https://github.com/mouzhi)：CodeBuddy、Cursor CLI。
- [BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)：WorkBuddy、Qoder。
- [gy212](https://github.com/gy212)：Kiro CLI、Qoder、Antigravity。

---

## 许可证

本项目以 **GNU 通用公共许可证第 3 版或更高版本**（`GPL-3.0-or-later`）发布，完整条款见 [LICENSE](LICENSE)。

Copyright (C) 2026 jingyi0605
