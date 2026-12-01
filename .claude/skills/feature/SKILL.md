---
name: feature
description: Feature delivery, hands-off - take one feature request to a usable feature, proven in the running app, on a PR ready for the user's check, with no stops in between. Use when the user asks to build, add or make a new feature or capability in NanoBIM, or types /feature. Not for a factory sandbox agent working one issue.
argument-hint: "<what the feature should do>"
allowed-tools: Bash(npm run:*) Bash(env FACTORY_*) Bash(git status:*) Bash(git log:*) Bash(git diff:*) Bash(git fetch:*) Bash(git switch:*) Bash(git pull --ff-only:*) Bash(git add:*) Bash(git commit:*) Bash(git push -u origin feature/*) Bash(gh issue:*) Bash(gh label:*) Bash(gh pr list:*) Bash(gh pr view:*) Bash(gh pr create:*) Read Glob Grep Edit Write
---

# /feature

The request: `$ARGUMENTS`, or the user's message when they did not type the command.

On a `factory/issue-*` branch you are a factory agent with one issue: this skill is not yours, go back to your prompt.

The user checks a feature once, on its PR. Everything before that is yours: one request in, one **usable** feature out, one report at the end. Two words carry the method:

- **Walkthrough**: the numbered list of what a user does in the running app and what they then see, from opening the app to the feature having served its purpose, with the failure paths a user will meet. The feature is done when every step of it has been performed in the running app and seen to work.
- **Gap**: anything between the branch and a passing walkthrough. A missing piece, a bug, an item someone deferred, a step nobody can reach.

## Authority

- **Decisions are yours.** Where the PRD is silent, or another skill would stop for design approval, decide from `docs/prd`, the contracts and how the neighbouring code does it. Record each decision in the brief and repeat it in the final report.
- **One chance to ask**: before step 1 ends, and only when the request can mean two different features and the PRD does not settle which. Put every question in one message. After that you run to the end; the only later message to the user is "close Revit" (step 5).
- **Already approved**: factory tokens, labels, issues and edits to their bodies, the `feature/*` branch and its pushes, its PR, and contract changes under `docs/prd/contracts` that the walkthrough needs.
- **Guardrails**: `main` changes only when the user merges the PR. `.sandcastle/` stays as you found it. Gates and tests stay as strict as you found them.
- Commits follow the repo's Conventional Commits (`feat(#N): ...`). The `TASK-XXX step N` format and the one-step rule in the session-start state block bind only when that block names a TASK or an assigned step.

## Steps

1. **Scope.** Read the PRD chapters and contracts the request touches, then the code. Write the walkthrough. Scope is every layer a walkthrough step passes through: contracts, backend, desktop main and bridge, dev mock, renderer, agent, add-in. "Out of scope" may hold only a different capability, or work blocked by something outside this machine. Done when each walkthrough step names the screen or operation that will serve it.

2. **Brief.** `git switch main`, `git pull --ff-only`, then `git switch -c feature/<slug>` (or switch to it to resume). A feature that builds on an unmerged `feature/*` PR branches from that head instead, and its PR targets that branch. Write `docs/intake/<YYYY-MM-DD>-<slug>.md` in the shape of the newest brief there, with a `## Walkthrough` section added, and commit it: intake reads committed files only.

3. **Issues.** Create the label `f<N>-<slug>` (`N` = highest existing `f<N>-*` plus one, colour `1D76DB`). Run `npm run factory:intake -- --prd <brief>` in the background; for a feature of more than 15 issues prefix `env FACTORY_INTAKE_MAX_ISSUES=<n>`. Add the feature label to every issue the command's output lists as created (the report file holds only the count), read each issue against the brief, and edit the bodies that fall short. Done when you can map every walkthrough step to an acceptance criterion of some issue.

4. **Build.** In the background: `env FACTORY_LABEL=f<N>-<slug> npm run factory -- --merge-mode local`. Wait for its notification, then read the newest `.sandcastle/reports/run-*.md`. Each issue still open climbs this ladder:
   - Never attempted (its blockers closed during the run): run the same command again.
   - First `error`, `gate_failed` or `no_changes`: `env FACTORY_LABEL=f<N>-<slug> npm run factory:build -- --issue <n> --merge`, which resumes the branch's commits.
   - `rejected`, or a second failure: read the log and the review reason, then either repair the issue body and build it once more, or implement it yourself on `feature/<slug>` and close the issue.

   A doctor `FAIL` is yours to fix when this machine can fix it (start Docker Desktop, `npm run factory:image`, rerun to re-seed the Codex token). A `FAIL` that needs the user's credentials is the one reason to stop here.
   Done when `gh issue list --label f<N>-<slug> --state open` is empty.

5. **Finish.** On `feature/<slug>`, run the gates in `.sandcastle/factory.config.mts` for the stacks the feature touched. Launch the app and perform the walkthrough step by step, with a screenshot per step. Every step that fails or cannot be reached is a gap, and so is every "follow-up" or "deferred" note in a factory report. Close each gap:
   - Fits one commit: fix it on the branch test-first, then rerun the gate it touches.
   - Larger, or its gate needs a toolchain this host lacks: write an issue with both labels and acceptance criteria, then return to step 4.
   - Unreachable step: make it reachable. Seed the dev mock (`npm run dev:mock -w @mach-bim/desktop`), or run the real stack from `deploy/README.md`.
   - Step that needs Revit: it is yours, on this machine's Revit. If `Revit.exe` is running, tell the user to close it (their unsaved model is theirs to save, so the process is theirs to end), wait until it is gone, and work on other gaps meanwhile. Then install the add-in lane per `revit-addin/README.md`, start Revit, open a saved model (a copy, when the step writes to it), and perform the step through the Revit MCP tools.

   Done when the whole walkthrough passes in a single run from a clean start. A gap that survives three attempts, or needs something outside this machine (an SME sign-off, a production IdP), leaves the loop and enters the report with what you tried and the exact steps the user must take.

6. **Hand off.** `git push -u origin feature/<slug>`, then `gh pr create --base main --head feature/<slug> --title "Feature <N>: <slug>"`. The body has five parts: Done (issues), Walkthrough (each step with what you saw), Decisions, Needs you, Reports and tokens. `git switch main`. Then report to the user in their language: the PR link, how to start the app and repeat the walkthrough themselves, the decisions you took, and what still needs them.
