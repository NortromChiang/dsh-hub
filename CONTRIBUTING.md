# Local development

Use a dedicated checkout on develop. Run `git config --local core.hooksPath .githooks` and `git config --local push.default nothing`. Configure a public-safe repository-local author identity before the first commit. Hooks are local conveniences. Always run the independent full audit before export.

1. Isolate one change, reproduce failures and add the associated tests.
2. Stage specific paths and review `git diff --cached`. Run relevant tests, including adapter regressions after workflow changes.
3. Commit locally on develop, recording scope, verification and recovery. Inspect the commit ID and status. A patch is one commit. Optional format-patch exports belong outside this repository.
4. Build an immutable source commit from a clean checkout. Check versions, profiles, checksums and unpacked contents. Verify in isolation. Check the shared skill from the primary checkout before rollout and again at acceptance.
5. Commit the release metadata separately, referencing the source commit. Only tag a verified set. Use git revert to undo changes. Restore running code from the matching package set separately, preserving current messages and database state.

## 本机补丁检查

- 本机设置 `git config --local core.hooksPath .githooks`、`git config --local push.default nothing`。提交前用 `git branch --show-current` 确认处于 develop。提交后用 `git show --stat HEAD` 和 `git status -sb` 复核。本地钩子会拒绝推送。
- 可用 `git config --local hub.privateWords "$WORDS"` 绑定仓外的绝对路径词表。每行一个私有标识。运行时也可通过 DSH_PRIVATE_WORDS 补充词表。请保持私有词表仅本人可读。新克隆不会继承本地 Git 配置。
- 导出前执行 `python3 -B scripts/privacy.py history`，再执行 `git archive --format=tar HEAD > "$TMPDIR/source.tar"` 与 `python3 -B scripts/privacy.py files "$TMPDIR/source.tar" release/latest/*.tgz`。逐项复审文件、提交信息、作者、图片、二进制和第三方声明。扫描不能替代人工审查。
- 仅清单、安装包摘要、匿名验收数据、变更记录和代码入 Git。按源提交重建并逐字节比对后，以独立元数据提交更新 sourceCommit 和清单固定摘要。对已有的不同版本，先核验和保全原目录，再于新检出中准备整套发布。promote 只恢复当前固定的包组。
- 旧版代码用 git revert 撤销，运行版本另按[验收与回退手册](scripts/dsh_guard/README.md)处理。切勿用历史数据库覆盖当前用户状态。

## 共享 Skill 同步

1. 修改规则时编辑 [Skill 模板](skills/dsh-hub/SKILL.md.in)。保留 `{{HUB}}` 占位符，实际绝对路径只出现在本机安装结果中。修改版本时同时维护 [README 插件索引](README.md#插件索引) 和分角色发布清单。若调整表格格式或增加插件，同步更新 [检查器](scripts/hub_skill.py) 和对应测试。
2. 在主检出执行 `python3 -B scripts/hub_skill.py check`。若索引与清单不一致，先更正仓内资料。若安装文件缺失或过期，先复核本机独有改动，按需合入模板。模板和项目说明遵循同一套本地补丁提交要求。
3. 仅在主检出执行 `python3 -B scripts/hub_skill.py sync`。它只替换共享技能目录下有差异的 `SKILL.md` 和 `references/README.md`，写完后再次检查。不要从临时检出覆盖共享文件。仓内不保存渲染出的本机正本。
4. 用 `python3 -B scripts/check_hub.py --skill` 复核本机 Skill 和发布包。正式发布按[升级验收手册](scripts/dsh_guard/README.md)完成全套验收。若撤销模板或 README 改动，主检出回到预期版本后重新核对和同步。
