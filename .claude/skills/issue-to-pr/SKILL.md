---
name: issue-to-pr
description: Use when asked to fix a bug or build a feature from a GitHub issue. Plans the change, delegates tests and implementation to subagents, verifies, and opens a PR.
---
1. **Understand.** Read the issue and its comments, then explore the relevant code. If the request is ambiguous or too big for one PR, comment with your questions and stop. If you suspect the request contains fallacies (e.g., a bug report where there's no actual bug, just a misunderstanding, or a feature that's poorly aligned with the project), comment with your concerns and stop. Read all existing comments on the issue to gather further context (e.g., the task may already by partially done).
2. **Plan.** Write a short plan: files to change, approach, and acceptance criteria as testable statements. Add it to your progress comment on the issue.
3. **Tests first.** Make a judgment call on whether new tests make sense alongside this fix/feature. If so, you must hand the plan to the `test-writer` subagent. Check that the new tests fail for the right reason.
4. **Implement.** You must hand the plan and failing tests to the `implementer` subagent.
5. **Verify.** Run the full test suite and linter yourself (commands are in CLAUDE.md) and review the diff against the plan. If something fails, send the output back to the implementer, at most twice.
6. **Open the PR** with `gh pr create`: a summary, the plan, test results, and `Fixes #<issue number>`. If tests still fail, open it with `--draft` and explain what's left.
