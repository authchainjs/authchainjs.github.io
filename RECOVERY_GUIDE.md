# Temporary Recovery Guide

> This file is temporary. Delete it after the recovery review is complete and the recovered changes have been accepted or rejected.

## Recovery scope

Recover and review only the 19 commits dated **2026-12-21 through 2026-12-27**, inclusive.

- First commit in scope: `2b380e3138b4875349e870807827852c4cb9610a` (2026-12-21 07:15:34 UTC).
- Last commit in scope: `fb302d686129c81951a356622dd64ae30fe5c3bf` (2026-12-27 16:50:29 UTC).
- Parent immediately before the authorized interval: `9fabbb3ab94c74a9dcb47f6fddf7c6ceee07f134`. This commit and all its ancestors are read-only context and must not be modified or recovered as part of this task.
- `690c598d4c912faad3d8582fe6072106b2646814` (`refractory stage`) is a separate refactoring commit whose parent is `10474c0536f9269f78c172af9dfdcecda0ca6dd4`; it is a comparison point, not the start or end of the authorized date range.
- The task is to identify changes in the 19 in-scope commits that were lost or incompletely carried into the current `master`.
- **Strict scope boundary:** inspect and recover only commits and changes belonging to this date interval. Do not modify, rewrite, revert, cherry-pick, or otherwise alter commits or changes from before 2026-12-21. Earlier commits may be consulted only as read-only context when needed to understand dependencies or establish the starting state. Do not expand the task to unrelated issues discovered outside the interval.

## Branch and repository rules

- `master` is the source of truth and must remain unchanged during this review.
- Use only `recovery/pre-refactoring-gap` as the recovery work branch.
- Keep the existing PR #1 open during review.
- Do not create additional branches or pull requests.
- Treat historical commits as read-only references.
- The user has authorized making all necessary corrections directly on this recovery branch, provided every correction remains strictly within the 2026-12-21 through 2026-12-27 recovery scope.

## Review procedure

Review every changed file in the recovery branch against:
1. Current `master`.
2. The 19 commits in the authorized recovery period only.
3. Current dependencies, callers, data formats, and API contracts.

Do not rely on mechanical or regex-based transformations as proof of correctness. Trace affected functions and their consumers.

Classify each recovered change as:

- **Preserve** — valid historical change and compatible with current architecture.
- **Correct** — valid change that needs a specific compatibility correction.
- **Discard** — unnecessary, unrelated, or harmful change.
- **Investigate** — insufficient evidence to decide.

Report findings file by file, with concrete evidence and the reason for each classification. Do not claim functional validation merely because syntax checks or CI workflows pass.

## Architecture constraints

- Canonical identity uses coordinates **X and Y**, not the legacy ID as the identity model.
- All application IndexedDB access must use the project's current abstraction and wrappers (including `MISH` and the current database access layer). Do not introduce direct IndexedDB access.
- Do not add database migrations, version upgrades, or object stores.
- Do not use `localStorage` for backbones.
- Do not change signaling-server/backend code when the requested work concerns only the wallet frontend.
- Preserve the current project APIs and contracts; inspect dependencies before proposing changes.

## Final validation

After user-authorized corrections:
- Review the complete diff against current `master`.
- Run and inspect the relevant tests and GitHub Actions workflows.
- Report exactly what passed, what failed, and what remains unverified.
- Do not merge the PR without the user's explicit authorization.

## Temporary-file cleanup

After the recovery review is complete, ask for or obtain the user's authorization to delete this guide, then remove it from this branch.
