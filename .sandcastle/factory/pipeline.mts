import { mapLimit } from "./concurrency.mts";
import { runDoctor } from "./doctor.mts";
import { log } from "./log.mts";
import { emptyUsage, fmtDuration, fmtTokens, totalTokens } from "./report.mts";
import { describeError, type FactoryContext } from "./runtime.mts";
import { buildIssue } from "./stages/build.mts";
import { runMerge } from "./stages/merge.mts";
import { runPlan } from "./stages/plan.mts";
import { runRelease } from "./stages/release.mts";
import type { BuildOutcome, IssueRef } from "./types.mts";

export interface RunFactoryOptions {
  skipDoctor: boolean;
  /** Plan only — print the selection and exit without building. */
  dryRun: boolean;
}

const errorOutcome = (issue: IssueRef, reason: unknown): BuildOutcome => ({
  issue,
  status: "error",
  commits: 0,
  usage: emptyUsage(),
  durationMs: 0,
  logFiles: [],
  note: describeError(reason),
});

export function printBuildTable(outcomes: readonly BuildOutcome[]): void {
  log.table([
    ["Issue", "Status", "Commits", "Tokens", "Time", "Note"],
    ...outcomes.map((o) => [
      `#${o.issue.id}`,
      o.status,
      String(o.commits),
      fmtTokens(totalTokens(o.usage)),
      fmtDuration(o.durationMs),
      (o.prUrl ?? o.note ?? o.reviewSummary ?? "").slice(0, 80),
    ]),
  ]);
}

/** Build a set of issues with bounded concurrency; never throws. */
export async function buildMany(
  ctx: FactoryContext,
  issues: readonly IssueRef[],
): Promise<BuildOutcome[]> {
  const settled = await mapLimit(issues, ctx.cfg.limits.maxParallel, (issue) =>
    buildIssue(ctx, issue),
  );
  const outcomes = settled.map((s, i) =>
    s.status === "fulfilled" ? s.value : errorOutcome(issues[i]!, s.reason),
  );
  for (const o of outcomes) ctx.report.build(o);
  return outcomes;
}

/**
 * The factory loop:
 *
 *   doctor -> [ plan -> build (parallel) -> merge -> release ] x rounds
 *
 * In PR mode a single round runs: issues stay open until humans merge the
 * PRs, so re-planning would only re-select them.
 */
export async function runFactory(ctx: FactoryContext, opts: RunFactoryOptions): Promise<number> {
  const { cfg } = ctx;

  if (!opts.skipDoctor) {
    log.stage("Doctor");
    if (!(await runDoctor(cfg))) {
      log.error("Pre-flight failed. Fix the items above or pass --skip-doctor.");
      return 1;
    }
  }

  const attempted = new Set<string>();
  const rounds = cfg.merge.mode === "pr" ? 1 : cfg.limits.rounds;
  let exitCode = 0;

  for (let round = 1; round <= rounds; round++) {
    if (ctx.signal.aborted) break;

    log.stage(`Round ${round}/${rounds} - Plan`);
    const plan = await runPlan(ctx, { round, skipIds: [...attempted] });
    if (!plan) {
      exitCode = 1;
      break;
    }
    if (plan.selected.length === 0) {
      log.info("No unblocked issues left. Backlog is drained or fully blocked.");
      break;
    }
    if (opts.dryRun) {
      log.info("Dry run: stopping after planning.");
      break;
    }

    log.stage(
      `Round ${round}/${rounds} - Build ${plan.selected.length} issue(s), ${cfg.limits.maxParallel} in parallel`,
    );
    const outcomes = await buildMany(ctx, plan.selected);
    for (const o of outcomes) attempted.add(o.issue.id);
    printBuildTable(outcomes);

    if (cfg.merge.mode === "pr") {
      const opened = outcomes.filter((o) => o.status === "pr_opened");
      log.info(`${opened.length} pull request(s) opened; humans take it from here.`);
      break;
    }

    const ready = outcomes.filter((o) => o.status === "merge_ready").map((o) => o.issue);
    if (ready.length === 0) {
      log.warn("Nothing merge-ready this round.");
      continue;
    }

    log.stage(`Round ${round}/${rounds} - Merge ${ready.length} branch(es) into ${ctx.baseBranch}`);
    const merged = await runMerge(ctx, ready, round);
    if (!merged) {
      exitCode = 1;
      break;
    }

    if (cfg.release.enabled) {
      log.stage(`Round ${round}/${rounds} - Release`);
      await runRelease(ctx, ready, round);
    }
  }

  return exitCode;
}
