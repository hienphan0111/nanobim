---
name: factory
description: Drive the software factory (Sandcastle) from Claude Code - doctor, intake, plan, build, run, release, image, report. Costs tokens and can merge code, so it only runs when the user types /factory.
argument-hint: "[auto|doctor|intake|plan|build|run|release|image|report] [args]"
disable-model-invocation: true
allowed-tools: Bash(npm run factory:*) Bash(env FACTORY_LABEL=*) Bash(git branch --show-current) Bash(git status --short) Bash(git fetch:*) Bash(git switch:*) Bash(git pull --ff-only:*) Bash(git push -u origin feature/*) Bash(git log:*) Bash(gh issue list:*) Bash(gh label list:*) Bash(gh pr list:*) Bash(gh pr create:*) Read Glob
---

# /factory

Arguments: `$ARGUMENTS`. The first word is the subcommand, the rest are its arguments.
No arguments or `help`: print the table below and stop. Unknown subcommand: say so, print the table, stop.
Reply in the user's language. Full operating guide: `SOFTWARE_FACTORY.md`.

| Subcommand | Runs | Notes |
| --- | --- | --- |
| `auto` | see `auto` below | Builds the next whole feature hands-off and stops only when its PR is ready for the user's review. |
| `doctor` | `npm run factory:doctor` | Pre-flight only. Free. Foreground. |
| `image` | `npm run factory:image` | Rebuilds the sandbox image; needed after any `Dockerfile` change. Minutes. |
| `intake <prd.md>` | `npm run factory:intake -- --prd <prd.md>` | PRD (markdown inside the repo) to labelled issues. Ask for the path if missing. |
| `plan [flags]` | `npm run factory:plan -- <flags>` | Prints what the planner would pick and builds nothing (still spends planner tokens). |
| `build <issue#> [--merge] [--title "..."]` | `npm run factory:build -- --issue <issue#> [...]` | One issue: implement, gate, review. Leaves branch `factory/issue-<N>`; `--merge` integrates it. |
| `run [flags]` | `npm run factory -- <flags>` | The full loop. Safe defaults below. |
| `release` | `npm run factory:release` | CHANGELOG and version bump on the current branch. Never pushes or tags. |
| `report` | none | Summarise the newest `.sandcastle/reports/run-*.md`. Read-only, free. |

## `run` defaults

Unless the user passed that flag themselves, add `--rounds 1 --max-parallel 1 --merge-mode pr`: one observable round whose branches become pull requests, nothing lands on a shared branch. Other flags pass through unchanged: `--issues N`, `--no-review`, `--release`, `--verbose`, `--skip-doctor`. A full configured loop is the user's call, e.g. `/factory run --rounds 10 --merge-mode local`.

Before running with `--merge-mode local`, check `git branch --show-current` and `git status --short`. On `main` or `master`, or with a dirty tree, stop and ask for explicit confirmation first: local mode merges AI-written code straight into the current branch.

## `auto`

A feature is every open issue carrying a GitHub label `f<N>-<slug>` (e.g. `f2-bridge-core`). The user approves once per feature, by reviewing its PR; everything before that is yours to handle without asking. Do the steps in order:

1. **Gate.** If `gh pr list --state open --json headRefName` shows any `feature/*` head, stop: tell the user that PR awaits their review. A dirty `git status --short` also stops you; say which files.
2. **Pick.** Of the `gh label list` labels matching `f<N>-*`, take the lowest `N` that still has open issues (`gh issue list --label <label> --state open`). None left: say the backlog is done and stop.
3. **Branch.** `git switch main`, `git pull --ff-only`, then `git switch feature/<slug>` if it exists (resume), else `git switch -c feature/<slug>`.
4. **Build.** In the background: `env FACTORY_LABEL=<label> npm run factory -- --merge-mode local`. Local mode merges green issues into `feature/<slug>` and closes them, round after round, so dependencies inside the feature unlock themselves.
5. **Recover.** When it finishes, read the newest report. For each issue of the feature still open with status `error`, `gate_failed` or `no_changes`, run `env FACTORY_LABEL=<label> npm run factory:build -- --issue <N> --merge` once (a rerun resumes the branch's existing commits). Then, if open issues remain that were never attempted (blocked only by issues closed since), run step 4 once more. Never retry `rejected`, and never retry anything a second time.
6. **Hand off.** `git push -u origin feature/<slug>`, then `gh pr create --base main --head feature/<slug> --title "Feature <N>: <slug>"` with a body listing: issues done, issues still open with status and reason, report file names, total tokens. Then `git switch main`.
7. **Stop.** Give the user the PR link, what to look at first, and the unresolved issues. After they merge it, the next `/factory auto` takes the next feature.

A doctor `FAIL` stops `auto` at any step: show the `FAIL` lines and hints. That is the only other reason to stop.

## Running

- `intake`, `plan`, `build`, `run`, `release` and `image` take minutes: start them with `run_in_background`, say what was started, and do not poll. `doctor` and `report` run in the foreground.
- The CLI runs its own doctor first and exits non-zero on a `FAIL`. Show the `FAIL` lines with their hints and stop. Never add `--skip-doctor` yourself and never work around a failure.
- On a non-zero exit show the tail of the output and stop. Do not retry on your own; every retry spends tokens. (`auto` follows its own step 5 instead.)
- Add no flag the user did not ask for, other than the `run` defaults above.

## When a run finishes

Read the newest `.sandcastle/reports/run-*.md` (`Glob`, newest first) and summarise it: status per issue (`merge_ready`, `pr_opened`, `no_changes`, `gate_failed`, `rejected`, `error`), PR links, blocked issues, token use, and the one next action the user should take. Section 5 of `SOFTWARE_FACTORY.md` maps each status to what the user does.
After `intake`, also list the new issues with `gh issue list --label Sandcastle` and remind the user to read, edit or delete them before running the factory.

## Never

Edit anything under `.sandcastle/`, commit, switch branches, or run any git command that changes history. Those belong to the user and to the factory's own agents. Only `auto` may switch branches, create and push `feature/*`, and open its PR, exactly as its steps say. Nothing ever pushes to or merges into `main`.
