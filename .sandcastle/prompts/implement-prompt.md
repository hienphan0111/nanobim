# TASK

Implement issue #{{TASK_ID}}: {{ISSUE_TITLE}}

The full issue, body and every comment (comments may add decisions that change the scope, and later comments win):

<issue>

!`gh issue view {{TASK_ID}} --json body,comments --jq '.body, (.comments[] | "\n--- comment (\(.createdAt)) ---\n\(.body)")'`

</issue>

If it references a PRD file or other issues, read those for context, but implement **only** this issue.

You are on branch `{{BRANCH}}`; it branches from `{{BASE_BRANCH}}`. Commit your work here.

# CONTEXT

## Recent history on {{BASE_BRANCH}}

!`git log -n 10 --format="%h %ad %s" --date=short`

## Work already on this branch (empty on a first attempt)

!`git log {{BASE_BRANCH}}..{{BRANCH}} --oneline 2>/dev/null || true`

If the list above is not empty, a previous attempt exists: it was interrupted, or it was **rejected by review**. Passing tests do not prove it is done. Check the existing commits against every acceptance criterion and every "Decisions" section in the issue and its comments, one by one; implement whatever is missing (with its tests), keep what is right, and continue instead of starting over. Signal completion only after that check, never with zero new commits when a Decisions section asks for changes.

# WORKFLOW

1. **Explore**: read the relevant code and especially the tests that touch it. Learn the project's conventions (package.json scripts, lint/format config, existing patterns) before writing anything.
2. **Implement test-first** where the project has tests: RED (one failing test) -> GREEN (minimal implementation) -> repeat -> REFACTOR.
3. **Verify** before every commit with the project's own checks (typecheck, lint, test — whatever package.json defines). Do not commit red.
4. **Commit** in small, meaningful steps using Conventional Commits with the issue as scope:
   - `feat(#{{TASK_ID}}): add rate limiting to login`
   - `fix(#{{TASK_ID}}): ...`, `test(#{{TASK_ID}}): ...`, `refactor(#{{TASK_ID}}): ...`
   - Body: what changed and why, key decisions, anything the reviewer should know.

# RULES

- Only this issue. No drive-by refactors, no unrelated formatting changes.
- Never modify anything under `.sandcastle/`.
- Never commit secrets, `.env` files, build output, or large generated artifacts.
- Do not delete or skip tests to get green. Do not weaken types with `any` or casts to hide errors.
- When the issue is ambiguous, choose the most reasonable interpretation, state the assumption in the commit body, and keep going.
- If the issue genuinely cannot be done (missing prerequisite, contradiction), comment on it with `gh issue comment {{TASK_ID}} --body-file -` explaining why, make no commits, and stop.

# HAND-OFF

If work remains when you stop, leave a progress comment on the issue (what is done, what is left, where to look). Never close the issue; the factory does that after merge.

When the issue is fully implemented, all checks pass, and everything is committed, output exactly:

<promise>COMPLETE</promise>
