# TASK

Branch `{{BRANCH}}` (issue #{{TASK_ID}}: {{ISSUE_TITLE}}) failed the factory's quality gate. This is fix attempt {{ATTEMPT}} of {{MAX_ATTEMPTS}}. Make the gate green.

# GATE OUTPUT

The orchestrator ran the gate commands inside this sandbox. The first failing command and the tail of its output:

<gate-output>
{{GATE_OUTPUT}}
</gate-output>

# CONTEXT

## Commits on this branch

!`git log {{BASE_BRANCH}}..{{BRANCH}} --oneline 2>/dev/null || true`

## Files changed vs {{BASE_BRANCH}}

!`git diff {{BASE_BRANCH}}...{{BRANCH}} --stat 2>/dev/null || true`

# RULES

- Fix the **root cause**. Do not delete, skip, or loosen tests; do not silence type errors with `any`, `@ts-ignore`, or casts; do not disable lint rules.
- Re-run the failing command yourself until it passes, then run the rest of the project's checks.
- Stay inside this issue's scope. If the failure is pre-existing on `{{BASE_BRANCH}}` and unrelated to your change, say so in a commit body or an issue comment and fix only what is yours.
- Commit the fix: `fix(#{{TASK_ID}}): <what was wrong>`.

When the checks pass and the fix is committed, output exactly:

<promise>COMPLETE</promise>
