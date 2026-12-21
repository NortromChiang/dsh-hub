# Development contract

Use the local develop branch. Inspect the existing worktree before editing. Each independently reversible change, including a documentation or test change, requires a separate local commit. Stage named paths, run relevant tests and inspect the resulting commit. Leave unrelated work intact. Never push without a separate authorization.

Use project-local temporary storage under _tmp. No production credentials, machine identifiers, personal paths, chat data, profile backups, installer archives or release binaries in Git. Do not stage private configuration. Review Git objects, source exports and unpacked archives before release.

Maintain shared skill instructions in skills/dsh-hub/SKILL.md.in. Check the README index against both release profiles. Before rollout and at acceptance, run `python3 -B scripts/hub_skill.py check` from the primary checkout. Follow CONTRIBUTING.md to reconcile changes. Never sync a temporary checkout over the shared installation.

The only supported desktop is the tested Apple silicon Mac. Remote Linux hosts are managed execution endpoints. Keep the original host and subscription identity checks. Never stop busy hosts or discard queues. Tests use synthetic data by default. Live tests are confined to isolated acceptance workspaces with the lowest explicitly offered Terra or Hydrogen effort. Never switch accounts or models silently.
