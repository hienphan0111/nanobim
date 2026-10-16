import { Output, run, StructuredOutputError } from "@ai-hero/sandcastle";
import { existsSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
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

const intakeSchema = z.object({
  created: z.array(z.object({ number: z.coerce.number(), title: z.string() })),
  skipped: z.array(z.string()).default([]),
});

/**
 * Intake: turn a PRD (markdown file inside the repo) into labelled, dependency-
 * annotated GitHub issues the planner can schedule. The agent creates the
 * issues itself with `gh` so it can reference earlier numbers in "Depends on".
 */
export async function runIntake(ctx: FactoryContext, prdPath: string): Promise<boolean> {
  const { cfg } = ctx;
  const started = Date.now();

  const absolute = resolve(prdPath);
  if (!existsSync(absolute)) {
    log.error(`PRD not found: ${absolute}`);
    return false;
  }
  let inRepo = relative(process.cwd(), absolute).split(sep).join("/");
  if (inRepo.startsWith("..")) {
    log.error("The PRD must live inside the repository so the sandbox can read it.");
    return false;
  }

  if (statSync(absolute).isDirectory()) {
    const readme = join(absolute, "README.md");
    if (existsSync(readme)) {
      log.info(`PRD "${inRepo}" is a directory; using "${inRepo}/README.md"`);
      inRepo = `${inRepo}/README.md`;
    } else {
      log.error(`PRD "${inRepo}" is a directory and contains no README.md. Please specify a markdown file.`);
      return false;
    }
  }

  try {
    const result = await run({
      name: "intake",
      sandbox: makeProvider(cfg, hostSafeNodeModules()),
      agent: agentFor(cfg, "intake"),
      maxIterations: 1,
      promptFile: promptPath(cfg, "intake-prompt.md"),
      promptArgs: {
        PRD_PATH: inRepo,
        LABEL: cfg.tracker.label,
        MAX_ISSUES: cfg.limits.intakeMaxIssues,
      },
      output: Output.object({ tag: "intake", schema: intakeSchema, maxRetries: 1 }),
      signal: ctx.signal,
      idleTimeoutSeconds: cfg.limits.idleTimeoutSeconds,
      logging: loggingFor(ctx),
    });

    const { created, skipped }: z.infer<typeof intakeSchema> = result.output;
    ctx.report.stage({
      stage: "intake",
      status: "ok",
      durationMs: Date.now() - started,
      usage: usageOf(result.iterations),
      commits: 0,
      note: `${created.length} issue(s) created from ${inRepo}`,
      logFile: result.logFilePath,
    });

    log.ok(`Intake created ${created.length} issue(s) from ${inRepo}`);
    for (const issue of created) log.info(`  #${issue.number}  ${issue.title}`);
    for (const reason of skipped) log.dim(`  skipped: ${reason}`);
    return true;
  } catch (e) {
    const note =
      e instanceof StructuredOutputError
        ? `intake agent emitted an invalid <intake> block: ${e.message}`
        : describeError(e);
    ctx.report.stage({
      stage: "intake",
      status: "failed",
      durationMs: Date.now() - started,
      usage: emptyUsage(),
      commits: 0,
      note,
    });
    log.error(`Intake failed: ${note}`);
    return false;
  }
}
