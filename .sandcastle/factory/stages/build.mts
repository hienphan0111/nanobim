import {
  claudeCode,
  createSandbox,
  type Sandbox,
  type SandboxRunResult,
} from "@ai-hero/sandcastle";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { log } from "../log.mts";
import { addUsage, emptyUsage, usageOf } from "../report.mts";
import {
  agentFor,
  copyList,
  describeError,
  loggingFor,
  makeHooks,
  makeProvider,
  promptPath,
  tail,
  type FactoryContext,
} from "../runtime.mts";
import { sh, shq } from "../shell.mts";
import { parseTagged, TagOutputError } from "../structured.mts";
import type { BuildOutcome, BuildStatus, IssueRef, Usage } from "../types.mts";

const reviewSchema = z.object({
  verdict: z.enum(["approved", "fixed", "rejected"]),
  summary: z.string(),
  findings: z.array(z.string()).default([]),
});
type ReviewVerdict = z.infer<typeof reviewSchema>;

type GateResult = { ok: true } | { ok: false; command: string; output: string };

/** Run every gate command in order; stop at the first failure. */
async function runGates(sandbox: Sandbox, gates: readonly string[]): Promise<GateResult> {
  for (const command of gates) {
    const r = await sandbox.exec(command);
    if (r.exitCode !== 0) {
      return {
        ok: false,
        command,
        output: `$ ${command}\n(exit code ${r.exitCode})\n\n${r.stdout}\n${r.stderr}`.trim(),
      };
    }
  }
  return { ok: true };
}

/**
 * On Windows, closing a sandbox can drop the git worktree but leave its directory
 * (locked or long-path files), and the next build of that branch then fails with
 * "already exists". Delete the directory only when git no longer tracks it, so a
 * worktree preserved for uncommitted work is never touched.
 */
async function clearStaleWorktree(branch: string): Promise<void> {
  const name = branch.replaceAll("/", "-");
  const dir = resolve(process.cwd(), ".sandcastle", "worktrees", name);
  if (!existsSync(dir)) return;
  const list = await sh("git", ["worktree", "list", "--porcelain"]);
  if (list.code !== 0) return;
  const norm = (p: string): string =>
    process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  const tracked = list.stdout
    .split(/\r?\n/)
    .some((line) => line.startsWith("worktree ") && norm(line.slice(9).trim()) === norm(dir));
  if (tracked) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (e) {
    // Node cannot unlink Linux symlinks created inside the container; PowerShell can.
    const ps =
      process.platform === "win32"
        ? await sh("powershell", [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Remove-Item -LiteralPath '${dir.replaceAll("'", "''")}' -Recurse -Force`,
          ])
        : undefined;
    if (ps?.code !== 0 || existsSync(dir)) {
      log.warn(`could not remove stale worktree directory ${dir}: ${describeError(e)}`);
      return;
    }
  }
  log.warn(`removed stale worktree directory ${join(".sandcastle", "worktrees", name)}`);
}

/** Leave a note on the issue. Body goes over stdin so long text is safe. */
async function commentOnIssue(sandbox: Sandbox, id: string, body: string): Promise<void> {
  const r = await sandbox.exec(`gh issue comment ${shq(id)} --body-file -`, { stdin: body });
  if (r.exitCode !== 0) log.warn(`#${id} could not post comment: ${r.stderr.trim()}`);
}

/** PR mode: push the branch and open (or reuse) a pull request against the base branch. */
async function openPullRequest(
  sandbox: Sandbox,
  issue: IssueRef,
  base: string,
  body: string,
): Promise<string> {
  await sandbox.exec("gh auth setup-git");

  const push = await sandbox.exec(`git push -u origin ${shq(issue.branch)}`);
  if (push.exitCode !== 0) throw new Error(`git push failed: ${push.stderr.trim()}`);

  const existing = await sandbox.exec(
    `gh pr list --head ${shq(issue.branch)} --state open --json url --jq '.[0].url'`,
  );
  if (existing.exitCode === 0 && existing.stdout.trim()) return existing.stdout.trim();

  const title = shq(`${issue.title} (#${issue.id})`);
  const created = await sandbox.exec(
    `gh pr create --head ${shq(issue.branch)} --base ${shq(base)} --title ${title} --body-file -`,
    { stdin: body },
  );
  if (created.exitCode !== 0) throw new Error(`gh pr create failed: ${created.stderr.trim()}`);
  return created.stdout.trim().split(/\r?\n/).pop() ?? "";
}

/**
 * Build one issue end to end inside a single warm sandbox:
 *
 *   implement -> gate -> (fix -> gate)* -> review -> gate -> [push + PR]
 *
 * Every hop that can fail returns a typed `BuildStatus` instead of throwing, so
 * the pipeline can report it and keep the other issues moving.
 */
export async function buildIssue(ctx: FactoryContext, issue: IssueRef): Promise<BuildOutcome> {
  const { cfg } = ctx;
  const tag = `#${issue.id}`;
  const started = Date.now();
  let usage: Usage = emptyUsage();
  let commits = 0;
  const logFiles: string[] = [];

  const finish = (status: BuildStatus, extra: Partial<BuildOutcome> = {}): BuildOutcome => ({
    issue,
    status,
    commits,
    usage,
    durationMs: Date.now() - started,
    logFiles,
    ...extra,
  });

  const track = (result: SandboxRunResult): SandboxRunResult => {
    usage = addUsage(usage, usageOf(result.iterations));
    commits += result.commits.length;
    if (result.logFilePath) logFiles.push(result.logFilePath);
    return result;
  };

  let sandbox: Sandbox | undefined;
  try {
    await clearStaleWorktree(issue.branch);
    sandbox = await createSandbox({
      branch: issue.branch,
      sandbox: makeProvider(cfg),
      hooks: makeHooks(cfg),
      copyToWorktree: copyList(cfg),
    });

    const common = {
      signal: ctx.signal,
      idleTimeoutSeconds: cfg.limits.idleTimeoutSeconds,
      logging: loggingFor(ctx),
    };
    const baseArgs = {
      TASK_ID: issue.id,
      ISSUE_TITLE: issue.title,
      BRANCH: issue.branch,
      BASE_BRANCH: ctx.baseBranch,
    };

    // 1. Implement
    log.info(`${tag} implementer started on ${issue.branch}`);
    const implemented = track(
      await sandbox.run({
        ...common,
        name: `implementer ${tag}`,
        maxIterations: cfg.limits.implementIterations,
        agent: agentFor(cfg, "implementer"),
        promptFile: promptPath(cfg, "implement-prompt.md"),
        promptArgs: baseArgs,
      }),
    );
    if (implemented.commits.length === 0) {
      // A rerun resumes the branch: commits from an earlier run still need gate + review.
      const ahead = await sandbox.exec(`git rev-list --count ${shq(ctx.baseBranch)}..HEAD`);
      if (!(Number(ahead.stdout.trim()) > 0)) {
        log.warn(`${tag} implementer produced no commits`);
        return finish("no_changes", { note: "implementer made no commits" });
      }
      log.info(`${tag} resuming ${ahead.stdout.trim()} commit(s) from an earlier run`);
    } else {
      log.info(`${tag} implementer made ${implemented.commits.length} commit(s)`);
    }

    // 2. Quality gate with a bounded fix loop
    let gate = await runGates(sandbox, cfg.gates);
    for (let attempt = 1; !gate.ok && attempt <= cfg.limits.fixAttempts; attempt++) {
      log.warn(
        `${tag} gate failed (${gate.command}); fixer attempt ${attempt}/${cfg.limits.fixAttempts}`,
      );
      track(
        await sandbox.run({
          ...common,
          name: `fixer ${tag}`,
          maxIterations: cfg.limits.fixIterations,
          agent: agentFor(cfg, "fixer"),
          promptFile: promptPath(cfg, "fix-prompt.md"),
          promptArgs: {
            ...baseArgs,
            ATTEMPT: attempt,
            MAX_ATTEMPTS: cfg.limits.fixAttempts,
            GATE_OUTPUT: tail(gate.output, cfg.limits.gateOutputChars),
          },
        }),
      );
      gate = await runGates(sandbox, cfg.gates);
    }
    if (!gate.ok) {
      await commentOnIssue(
        sandbox,
        issue.id,
        `**Software factory:** branch \`${issue.branch}\` still fails the quality gate after ${cfg.limits.fixAttempts} fix attempt(s). Left unmerged for a human.\n\n\`\`\`\n${tail(gate.output, 4000)}\n\`\`\``,
      );
      return finish("gate_failed", { note: `gate failed: ${gate.command}` });
    }
    log.ok(`${tag} quality gate passed`);

    // 3. Review
    let reviewSummary: string | undefined;
    if (cfg.review.enabled) {
      const review = (agent: ReturnType<typeof agentFor>, name: string) =>
        sandbox!.run({
          ...common,
          name,
          maxIterations: 1,
          agent,
          promptFile: promptPath(cfg, "review-prompt.md"),
          promptArgs: baseArgs,
        });
      let reviewed: SandboxRunResult;
      let fallbackNote = "";
      try {
        reviewed = track(await review(agentFor(cfg, "reviewer"), `reviewer ${tag}`));
      } catch (e) {
        const fallback = cfg.review.fallbackModel;
        if (cfg.providers.reviewer !== "codex" || fallback === "off" || ctx.signal.aborted) throw e;
        log.warn(`${tag} codex review failed (${describeError(e)}); re-running review on ${fallback}`);
        // Drop any half-written edits from the crashed review; its commits stay.
        await sandbox.exec("git checkout -- . && git clean -fd");
        reviewed = track(
          await review(
            claudeCode(fallback, cfg.effort.reviewer ? { effort: cfg.effort.reviewer } : {}),
            `reviewer-fallback ${tag}`,
          ),
        );
        fallbackNote = `[review by fallback ${fallback} after codex failed] `;
      }
      let verdict: ReviewVerdict;
      try {
        verdict = parseTagged(reviewed.stdout, "review", reviewSchema);
      } catch (e) {
        if (!(e instanceof TagOutputError)) throw e;
        // The reviewer worked but skipped the verdict block: infer from its commits.
        log.warn(`${tag} reviewer emitted no usable <review> block (${e.message}); continuing`);
        verdict = {
          verdict: reviewed.commits.length > 0 ? "fixed" : "approved",
          summary: "reviewer emitted no verdict block",
          findings: [],
        };
      }
      reviewSummary = fallbackNote + verdict.summary;
      log.info(`${tag} review verdict: ${verdict.verdict} — ${verdict.summary}`);

      if (verdict.verdict === "rejected") {
        await commentOnIssue(
          sandbox,
          issue.id,
          `**Software factory:** review rejected branch \`${issue.branch}\`.\n\n${verdict.summary}\n\n${verdict.findings.map((f) => `- ${f}`).join("\n")}`,
        );
        return finish("rejected", { reviewSummary });
      }
      if (verdict.verdict === "fixed") {
        gate = await runGates(sandbox, cfg.gates);
        if (!gate.ok) {
          await commentOnIssue(
            sandbox,
            issue.id,
            `**Software factory:** reviewer changes on \`${issue.branch}\` broke the quality gate. Left unmerged for a human.\n\n\`\`\`\n${tail(gate.output, 4000)}\n\`\`\``,
          );
          return finish("gate_failed", {
            reviewSummary,
            note: `gate failed after review: ${gate.command}`,
          });
        }
      }
    }

    // 4. Hand-off
    if (cfg.merge.mode === "pr") {
      const body = [
        `Closes #${issue.id}`,
        "",
        `Opened by the software factory. Branch \`${issue.branch}\` passed the quality gate${cfg.review.enabled ? " and AI review" : ""}.`,
        reviewSummary ? `\n**Review summary:** ${reviewSummary}` : "",
      ].join("\n");
      const prUrl = await openPullRequest(sandbox, issue, ctx.baseBranch, body);
      log.ok(`${tag} pull request: ${prUrl}`);
      return finish("pr_opened", { reviewSummary, prUrl });
    }
    return finish("merge_ready", { reviewSummary });
  } catch (e) {
    const note = describeError(e);
    log.error(`${tag} build error: ${note}`);
    return finish("error", { note });
  } finally {
    if (sandbox) {
      const closed = await sandbox.close().catch((e: unknown) => {
        log.warn(`${tag} sandbox close failed: ${describeError(e)}`);
        return undefined;
      });
      if (closed?.preservedWorktreePath) {
        log.warn(`${tag} worktree preserved (uncommitted changes): ${closed.preservedWorktreePath}`);
      } else if (closed) {
        await clearStaleWorktree(issue.branch);
      }
    }
  }
}
