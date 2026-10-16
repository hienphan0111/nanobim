import { Output, run, StructuredOutputError } from "@ai-hero/sandcastle";
import { z } from "zod";
import { log } from "../log.mts";
import { emptyUsage, usageOf } from "../report.mts";
import {
  agentFor,
  describeError,
  loggingFor,
  hostSafeNodeModules,
  makeProvider,
  promptPath,
  type FactoryContext,
} from "../runtime.mts";
import type { BlockedIssue, IssueRef } from "../types.mts";

const planSchema = z.object({
  selected: z.array(
    z.object({
      id: z.coerce.string(),
      title: z.string(),
      reason: z.string().optional(),
    }),
  ),
  blocked: z
    .array(
      z.object({
        id: z.coerce.string(),
        title: z.string(),
        blockedBy: z.array(z.coerce.string()),
      }),
    )
    .default([]),
});

export interface PlanResult {
  selected: IssueRef[];
  blocked: BlockedIssue[];
}

/**
 * Plan: read the labelled backlog, build the dependency graph, and return the
 * unblocked issues (capped at `issuesPerRound`). Branch names are assigned
 * here, deterministically, so a re-run resumes the same worktree.
 */
export async function runPlan(
  ctx: FactoryContext,
  opts: { round: number; skipIds: readonly string[] },
): Promise<PlanResult | undefined> {
  const { cfg } = ctx;
  const started = Date.now();

  try {
    const result = await run({
      name: "planner",
      sandbox: makeProvider(cfg, hostSafeNodeModules()),
      agent: agentFor(cfg, "planner"),
      maxIterations: 1,
      promptFile: promptPath(cfg, "plan-prompt.md"),
      promptArgs: {
        LABEL: cfg.tracker.label,
        SKIP_IDS:
          opts.skipIds.length > 0 ? opts.skipIds.map((id) => `#${id}`).join(", ") : "none",
        MAX_SELECT: cfg.limits.issuesPerRound,
      },
      output: Output.object({ tag: "plan", schema: planSchema, maxRetries: 1 }),
      signal: ctx.signal,
      idleTimeoutSeconds: cfg.limits.idleTimeoutSeconds,
      logging: loggingFor(ctx),
    });

    const output: z.infer<typeof planSchema> = result.output;
    const selected: IssueRef[] = output.selected
      .filter((i) => !opts.skipIds.includes(i.id))
      .slice(0, cfg.limits.issuesPerRound)
      .map((i) => ({ id: i.id, title: i.title, branch: `${cfg.branchPrefix}${i.id}` }));
    const blocked: BlockedIssue[] = output.blocked;
    const usage = usageOf(result.iterations);
    const durationMs = Date.now() - started;

    ctx.report.plan({ round: opts.round, selected, blocked, usage, durationMs });
    ctx.report.stage({
      stage: "plan",
      round: opts.round,
      status: "ok",
      durationMs,
      usage,
      commits: 0,
      note: `${selected.length} selected, ${blocked.length} blocked`,
      logFile: result.logFilePath,
    });

    if (selected.length > 0) {
      log.ok(`Planner selected ${selected.length} issue(s):`);
      for (const issue of selected) {
        log.info(`  #${issue.id}  ${issue.title}  -> ${issue.branch}`);
      }
    }
    for (const b of blocked) {
      log.dim(`  blocked #${b.id} ${b.title} (by ${b.blockedBy.map((x) => `#${x}`).join(", ")})`);
    }
    return { selected, blocked };
  } catch (e) {
    const note =
      e instanceof StructuredOutputError
        ? `planner emitted an invalid <plan> block: ${e.message}`
        : describeError(e);
    ctx.report.stage({
      stage: "plan",
      round: opts.round,
      status: "failed",
      durationMs: Date.now() - started,
      usage: emptyUsage(),
      commits: 0,
      note,
    });
    log.error(`Planning failed: ${note}`);
    return undefined;
  }
}
