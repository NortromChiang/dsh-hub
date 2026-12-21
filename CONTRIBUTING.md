# Local development

Use a dedicated checkout on develop. Run `git config --local core.hooksPath .githooks` and `git config --local push.default nothing`. Configure a public-safe repository-local author identity before the first commit. Hooks are local conveniences. Always run the independent full audit before export.

1. Isolate one change, reproduce failures and add the associated tests.
2. Stage specific paths and review `git diff --cached`. Run relevant tests, including adapter regressions after workflow changes.
3. Commit locally on develop, recording scope, verification and recovery. Inspect the commit ID and status. A patch is one commit. Optional format-patch exports belong outside this repository.
4. Build an immutable source commit from a clean checkout. Check versions, profiles, checksums and unpacked contents. Verify in isolation before rolling out to idle targets.
5. Commit the release metadata separately, referencing the source commit. Only tag a verified set. Use git revert to undo changes. Restore running code from the matching package set separately, preserving current messages and database state.
