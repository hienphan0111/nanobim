import { run } from "@ai-hero/sandcastle";
import { log } from "../log.mts";
import { emptyUsage, usageOf } from "../report.mts";
import {
  agentFor,
  describeError,
  gatesList,
  loggingFor,
  makeHooks,
  hostSafeNodeModules,
  makeProvider,
  promptPath,
  type FactoryContext,
} from "../runtime.mts";
import type { IssueRef } from "../types.mts";

/**
 * Release: after a successful merge, update CHANGELOG.md and (optionally)
 * bump the package version, then commit. Never pushes or tags — that stays a
 * human decision.
 */
export async function runRelease(
  ctx: FactoryContext,
  issues: readonly IssueRef[],
  round?: number,
): Promise<boolean> {
  const { cfg } = ctx;
  const started = Date.now();

  try {
    const result = await run({
      name: "release",
      sandbox: makeProvider(cfg, hostSafeNodeModules()),
      agent: agentFor(cfg, "release"),
      maxIterations: 1,
      hooks: makeHooks(cfg),
      promptFile: promptPath(cfg, "release-prompt.md"),
      promptArgs: {
        BASE_BRANCH: ctx.baseBranch,
        BUMP: cfg.release.bump,
        ISSUES:
          issues.length > 0
            ? issues.map((i) => `- #${i.id}: ${i.title}`).join("\n")
            : "- (none listed — derive the entries from `git log` since the last release)",
        GATES: gatesList(cfg),
      },
      signal: ctx.signal,
      idleTimeoutSeconds: cfg.limits.idleTimeoutSeconds,
      logging: loggingFor(ctx),
    });

    ctx.report.stage({
      stage: "release",
      round,
      status: "ok",
      durationMs: Date.now() - started,
      usage: usageOf(result.iterations),
      commits: result.commits.length,
      note: `bump=${cfg.release.bump}`,
      logFile: result.logFilePath,
    });
    log.ok(`Release step finished: ${result.commits.length} commit(s)`);
    return true;
  } catch (e) {
    const note = describeError(e);
    ctx.report.stage({
      stage: "release",
      round,
      status: "failed",
      durationMs: Date.now() - started,
      usage: emptyUsage(),
      commits: 0,
      note,
    });
    log.error(`Release failed: ${note}`);
    return false;
  }
}
