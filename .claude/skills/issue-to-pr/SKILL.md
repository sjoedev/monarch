---
name: issue-to-pr
description: Use when asked to fix a bug or build a feature from a GitHub issue. Plans the change, delegates tests and implementation to subagents, verifies, and opens a PR.
---
1. **Understand.** Read the issue and its comments, then explore the relevant code. If the request is ambiguous or too big for one PR, comment with your questions and stop. If you suspect the request contains fallacies (e.g., a bug report where there's no actual bug, just a misunderstanding, or a feature that's poorly aligned with the project), comment with your concerns and stop.
2. **Plan.** Write a short plan: files to change, approach, and acceptance criteria as testable statements. Add it to your progress comment on the issue.
3. **Tests first.** Make a judgment call on whether new tests make sense alongside this fix/feature. If so, you must hand the plan to the `test-writer` subagent. Check that the new tests fail for the right reason. If not, proceed without involving the `test-writer` subagent. See section "When To Create New Tests" below.
4. **Implement.** You must hand the plan and failing tests to the `implementer` subagent.
5. **Verify.** Run the full test suite and linter yourself (commands are in CLAUDE.md) and review the diff against the plan. If something fails, send the output back to the implementer, at most twice.
6. **Open the PR** with `gh pr create`: a summary, the plan, test results, and `Fixes #<issue number>`. If tests still fail, open it with `--draft` and explain what's left.

## When To Create New Tests

Try to have tests maintain a high signal-to-noise ratio. Typically, new tests should cover core functionality. A new test failing should indicate that the application will not be able to fulfill its core purpose. New tests should not feel "brittle" in that small, superficial changes to the application will cause them to fail.

An example of a bad test would be, upon a hypothetical request to change the CLI help text for the command `Foo` to `Bar`, writing a test that runs the CLI with `--help` and checks that the description for `Foo` is equal to `Bar`. This test is low signal, high noise. If there was a type in the CLI help text, the application would still basically function.

An example of good tests would be, upon a hypothetical request to delete a migration/file, writing tests that make sure the new command exists, runs, deletes the file, and updates the migrations table in the database. These tests are high signal, low noise. If any of these failed, the application would be fundamentally broken and could cause major problems for a user.

As a rule of thumb, create new tests when any of these are true:

1. Core functionality is being added or changing
2. If the new test were to fail, the application would be fundamentally broken and cause problems/damage for users
3. The new test cements something important that is unlikely to, and should not, change frequently

Overall, *lean toward writing new tests*, but it's okay to skip writing tests when it feels like any new tests would be low signal, high noise and a waste.
