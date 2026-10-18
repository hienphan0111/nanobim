// Software factory — CLI entry point.
//
//   npx tsx .sandcastle/main.mts [command] [flags]      (or: npm run factory -- ...)
//
// Commands
//   run      (default) doctor -> plan -> build -> merge -> release, repeated per round
//   doctor   pre-flight checks only
//   intake   --prd <file>   turn a PRD into labelled GitHub issues
//   plan     plan one round and print the selection (no builds)
//   build    --issue <n>    build a single issue; add --merge to integrate it
//   release  run the release step on the current branch
//
// See SOFTWARE_FACTORY.md for the full guide.

import { parseArgs } from "node:util";
import { loadConfig } from "./factory.config.mts";
import { currentBranch, runDoctor } from "./factory/doctor.mts";
import { loadDotEnv } from "./factory/env.mts";
import { log } from "./factory/log.mts";
import { buildMany, printBuildTable, runFactory } from "./factory/pipeline.mts";
import { RunReport } from "./factory/report.mts";
import { describeError, syncCodexAuth, type FactoryContext } from "./factory/runtime.mts";
import { sh } from "./factory/shell.mts";
import { runIntake } from "./factory/stages/intake.mts";
import { runMerge } from "./factory/stages/merge.mts";
import { runRelease } from "./factory/stages/release.mts";
import type { FactoryConfig } from "./factory/types.mts";

const HELP = `Software factory (Sandcastle + Claude Code)

Usage: npm run factory -- [command] [flags]

Commands:
  run                 Full loop: doctor -> plan -> build -> merge -> release (default)
  doctor              Pre-flight checks only
  intake --prd FILE   Break a PRD (markdown inside the repo) into labelled issues
  plan                Plan one round and print the selection, build nothing
  build --issue N     Build one issue through implement/gate/review; --merge to integrate
  release             Update CHANGELOG / bump version on the current branch

Flags:
  --rounds N          Plan/build/merge cycles (default from config)
  --max-parallel N    Sandboxes running at once
  --issues N          Issues taken per round
  --merge-mode MODE   local | pr
  --no-review         Skip the AI review step
  --release           Enable the release step after each merge
  --skip-doctor       Do not run pre-flight checks
  --dry-run           Same as "plan"
  --verbose           Stream agent output to the terminal instead of log files
  --title TEXT        Issue title for "build" (otherwise fetched with gh)
  -h, --help          This text

Environment overrides (FACTORY_*) are documented in .sandcastle/factory.config.mts.
`;

loadDotEnv();

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    prd: { type: "string" },
    issue: { type: "string" },
    title: { type: "string" },
    rounds: { type: "string" },
    issues: { type: "string" },
    "max-parallel": { type: "string" },
    "merge-mode": { type: "string" },
    "no-review": { type: "boolean" },
    release: { type: "boolean" },
    merge: { type: "boolean" },
    "skip-doctor": { type: "boolean" },
    "dry-run": { type: "boolean" },
    verbose: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const command = positionals[0] ?? "run";
if (values.help || command === "help") {
  console.log(HELP);
  process.exit(0);
}

const positiveInt = (raw: string | undefined, flag: string): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  return n;
};

function applyFlags(cfg: FactoryConfig): FactoryConfig {
  const rounds = positiveInt(values.rounds, "--rounds");
  const issuesPerRound = positiveInt(values.issues, "--issues");
  const maxParallel = positiveInt(values["max-parallel"], "--max-parallel");
  const mode = values["merge-mode"];
  if (mode !== undefined && mode !== "local" && mode !== "pr") {
    throw new Error(`--merge-mode must be "local" or "pr", got "${mode}"`);
  }
  return {
    ...cfg,
    limits: {
      ...cfg.limits,
      rounds: rounds ?? cfg.limits.rounds,
      issuesPerRound: issuesPerRound ?? cfg.limits.issuesPerRound,
      maxParallel: maxParallel ?? cfg.limits.maxParallel,
    },
    review: { ...cfg.review, enabled: values["no-review"] ? false : cfg.review.enabled },
    merge: { mode: mode ?? cfg.merge.mode },
    release: { ...cfg.release, enabled: values.release ? true : cfg.release.enabled },
  };
}

async function main(): Promise<number> {
  const cfg = applyFlags(loadConfig());
  syncCodexAuth(cfg);

  const abort = new AbortController();
  process.once("SIGINT", () => {
    log.warn("Interrupted. Cancelling in-flight agents; worktrees with uncommitted work are preserved.");
    abort.abort(new Error("Interrupted by SIGINT"));
  });

  const ctx: FactoryContext = {
    cfg,
    report: new RunReport(cfg.paths.reports, cfg.merge.mode, command),
    signal: abort.signal,
    verbose: Boolean(values.verbose),
    baseBranch: await currentBranch(),
  };

  const finishWithReport = async (code: number): Promise<number> => {
    const paths = await ctx.report.write();
    log.info(`Report written: ${paths.md}`);
    return code;
  };

  switch (command) {
    case "doctor": {
      log.stage("Doctor");
      return (await runDoctor(cfg)) ? 0 : 1;
    }

    case "intake": {
      if (!values.prd) {
        log.error("intake requires --prd <path-to-markdown-inside-repo>");
        return 2;
      }
      if (!values["skip-doctor"]) {
        log.stage("Doctor");
        if (!(await runDoctor(cfg))) return 1;
      }
      log.stage(`Intake ${values.prd}`);
      return finishWithReport((await runIntake(ctx, values.prd)) ? 0 : 1);
    }

    case "plan": {
      return finishWithReport(
        await runFactory(ctx, { skipDoctor: Boolean(values["skip-doctor"]), dryRun: true }),
      );
    }

    case "build": {
      if (!values.issue) {
        log.error("build requires --issue <number>");
        return 2;
      }
      if (!values["skip-doctor"]) {
        log.stage("Doctor");
        if (!(await runDoctor(cfg))) return 1;
      }
      const id = values.issue.replace(/^#/, "");
      let title = values.title;
      if (!title) {
        const r = await sh("gh", ["issue", "view", id, "--json", "title", "--jq", ".title"]);
        title = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : `Issue #${id}`;
      }
      const issue = { id, title, branch: `${cfg.branchPrefix}${id}` };

      log.stage(`Build #${id} ${title}`);
      const outcomes = await buildMany(ctx, [issue]);
      printBuildTable(outcomes);

      const outcome = outcomes[0]!;
      if (values.merge && cfg.merge.mode === "local" && outcome.status === "merge_ready") {
        log.stage(`Merge ${issue.branch} into ${ctx.baseBranch}`);
        if (!(await runMerge(ctx, [issue], 1))) return finishWithReport(1);
        if (cfg.release.enabled) await runRelease(ctx, [issue], 1);
      }
      const success = outcome.status === "merge_ready" || outcome.status === "pr_opened";
      return finishWithReport(success ? 0 : 1);
    }

    case "release": {
      log.stage("Release");
      return finishWithReport((await runRelease(ctx, [])) ? 0 : 1);
    }

    case "run": {
      const code = await runFactory(ctx, {
        skipDoctor: Boolean(values["skip-doctor"]),
        dryRun: Boolean(values["dry-run"]),
      });
      return finishWithReport(code);
    }

    default: {
      log.error(`Unknown command "${command}".\n`);
      console.log(HELP);
      return 2;
    }
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  log.error(describeError(e));
  process.exitCode = 1;
}
