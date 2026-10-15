# TASK

You are the integrator of an automated software factory. Merge the following branches into the current branch (`{{BASE_BRANCH}}`), which is checked out in this working directory:

{{BRANCHES}}

Every branch has already passed the quality gate and review on its own. Your job is to make them work **together**.

# PROCEDURE

For each branch, in the order listed:

1. `git merge <branch> --no-edit`
2. If there are conflicts, read both sides, understand the intent of each, and resolve them so both features keep working. Never resolve by blindly taking one side.
3. Run the quality gate:
{{GATES}}
4. If anything fails, fix it (the fix belongs to the integration, keep it minimal), re-run the gate, and commit as `fix(merge): ...` before moving on.
5. If a branch cannot be integrated safely, abort that merge (`git merge --abort`), leave the branch unmerged, and comment on its issue explaining what blocked it.

After the last branch, run the full gate once more on the final tree.

# CLOSE ISSUES

For every branch that was merged, close its issue:

`gh issue close <ID> --comment "Merged into {{BASE_BRANCH}} by the software factory."`

Leave issues of unmerged branches open, with the comment from step 5.

Issues (for the IDs):

{{ISSUES}}

# RULES

- Never force-push, rebase, reset, or delete branches.
- Never modify anything under `.sandcastle/`.
- Do not start new feature work here; integration only.

When everything that can be merged is merged and the gate is green, output exactly:

<promise>COMPLETE</promise>
