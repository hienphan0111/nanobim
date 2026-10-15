# TASK

You are the release engineer of an automated software factory. Prepare the release bookkeeping for the work just merged into `{{BASE_BRANCH}}`.

Version bump policy: **{{BUMP}}** (`none` | `patch` | `minor`).

Merged issues:

{{ISSUES}}

# CONTEXT

!`git log -n 25 --format="%h %ad %s" --date=short`

!`head -60 CHANGELOG.md 2>/dev/null || echo "(no CHANGELOG.md yet)"`

!`node -p "require('./package.json').version" 2>/dev/null || echo "(no package.json version)"`

# PROCEDURE

1. **CHANGELOG.md** in [Keep a Changelog](https://keepachangelog.com) format; create it if missing.
   - Policy `none`: add entries under `## [Unreleased]`.
   - Policy `patch`/`minor`: bump the version with `npm version {{BUMP}} --no-git-tag-version`, then move the `Unreleased` entries plus the merged issues into `## [<new version>] - <today>`.
   - Group entries under Added / Changed / Fixed / Removed. One line per issue: `- <what changed> (#<issue>)`. Write for users of the project, not for the agents.
2. Run the quality gate:
{{GATES}}
3. Commit: `chore(release): v<version>` (or `docs(changelog): update unreleased` when the policy is `none`).

# RULES

- Do **not** push, tag, or publish. Humans do that.
- Do not touch application code or anything under `.sandcastle/`.

When committed, output exactly:

<promise>COMPLETE</promise>
