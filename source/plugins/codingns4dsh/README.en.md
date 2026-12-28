# Codingns4DSH for DSH Hub

[简体中文](README.md) · [Upstream repository](https://github.com/jingyi0605/Codingns4DSH) · [Third-party notices](THIRD_PARTY_NOTICES)

DSH Hub maintains this modified distribution for subscription sessions using Codex CLI and Antigravity CLI. It supports native session handoff, Plan mode, workflow model selection and session permissions. The Hub repository pins compatible packages in `release/manifest.json`.

Select a subscription, model and effort in the composer. If the model list is unavailable, check the CLI sign-in and network on the host running the workspace. The conversation text preference also sizes the model picker and handoff dialog. Code and terminal settings remain independent.

## Source and build

Updated on 2026-12-28. UX35 fixes font inheritance and layout at larger sizes. See `source/plugins/codingns4dsh/BUILD.md` in the source tree for build requirements. DSH Hub enables a subset of the upstream features. The [upstream revision](https://github.com/jingyi0605/Codingns4DSH/tree/2dc3e6d996953ec6b4f63626f16fac5b3958ea8a) has the original guide and screenshots.

## Acknowledgements

Thanks to **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** and its community for the inspiration and implementation references for multi-Agent integration. Codingns4DSH is an independent project and is not affiliated with CodexHost.

Thanks to the adapter contributors and upstream contributors:

- [chenjunyi000](https://github.com/chenjunyi000): MiniMax Code, ZCode ([#6](https://github.com/jingyi0605/Codingns4DSH/pull/6), [#7](https://github.com/jingyi0605/Codingns4DSH/pull/7)).
- [mouzhi](https://github.com/mouzhi): CodeBuddy, Cursor CLI.
- [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI): WorkBuddy, Qoder.
- [gy212](https://github.com/gy212): Kiro CLI, Qoder, Antigravity.

---

## License

Released under the **GNU General Public License version 3 or later** (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for the full terms.

Copyright (C) 2026 jingyi0605
