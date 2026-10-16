import { run } from "@ai-hero/sandcastle";
import { log } from "../log.mts";
import { emptyUsage, usageOf } from "../report.mts";
import {
  agentFor,
  describeError,
  gatesList,
  hostSafeNodeModules,
  loggingFor,
  makeHooks,
  makeProvider,
  promptPath,
  type FactoryContext,
} from "../runtime.mts";
import type { IssueRef } from "../types.mts";

/**
 * Merge: one agent integrates every merge-ready branch into the host's current
 * branch, resolves conflicts, re-runs the gates and closes the issues. Runs
 * with Sandcastle's `head` strategy, i.e. directly against the host checkout.
 */
export async function runMerge(
  ctx: FactoryContext,
  issues: readonly IssueRef[],
  round: number,
): Promise<boolean> {
  const { cfg } = ctx;
  const started = Date.now();

  try {
    const result = await run({
      name: "merger",
      sandbox: makeProvider(cfg, hostSafeNodeModules()),
      agent: agentFor(cfg, "merger"),
      maxIterations: 1,
      hooks: makeHooks(cfg),
      promptFile: promptPath(cfg, "merge-prompt.md"),
      promptArgs: {
        BASE_BRANCH: ctx.baseBranch,
        BRANCHES: issues.map((i) => `- ${i.branch}`).join("\n"),
        ISSUES: issues
          .map((i) => `- #${i.id}: ${i.title} (branch \`${i.branch}\`)`)
          .join("\n"),
        GATES: gatesList(cfg),
      },
      signal: ctx.signal,
      idleTimeoutSeconds: cfg.limits.idleTimeoutSeconds,
      logging: loggingFor(ctx),
    });

    ctx.report.stage({
      stage: "merge",
      round,
      status: "ok",
      durationMs: Date.now() - started,
      usage: usageOf(result.iterations),
      commits: result.commits.length,
      note: `${issues.length} branch(es) into ${ctx.baseBranch}`,
      logFile: result.logFilePath,
    });
    log.ok(`Merge finished: ${result.commits.length} commit(s) on ${ctx.baseBranch}`);
    return true;
  } catch (e) {
    const note = describeError(e);
    ctx.report.stage({
      stage: "merge",
      round,
      status: "failed",
      durationMs: Date.now() - started,
      usage: emptyUsage(),
      commits: 0,
      note,
    });
    log.error(`Merge failed: ${note}`);
    return false;
  }
}
