import { claudeCode, type LoggingOption, type SandboxHooks } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RunReport } from "./report.mts";
import type { FactoryConfig, Role } from "./types.mts";

/** Everything a stage needs; built once in main.mts and threaded through. */
export interface FactoryContext {
  cfg: FactoryConfig;
  report: RunReport;
  /** Aborted on SIGINT so in-flight agents stop and worktrees are preserved. */
  signal: AbortSignal;
  /** Stream agent output to the terminal instead of log files. */
  verbose: boolean;
  /** Host branch at startup — the integration target for every issue branch. */
  baseBranch: string;
}

export const makeProvider = (cfg: FactoryConfig) =>
  cfg.sandbox.imageName ? docker({ imageName: cfg.sandbox.imageName }) : docker();

export const makeHooks = (cfg: FactoryConfig): SandboxHooks | undefined =>
  cfg.sandbox.setup.length === 0
    ? undefined
    : {
        sandbox: {
          onSandboxReady: cfg.sandbox.setup.map((command) => ({
            command,
            timeoutMs: cfg.sandbox.setupTimeoutMs,
          })),
        },
      };

/** Only copy paths that exist on the host; Sandcastle fails on a missing source. */
export const copyList = (cfg: FactoryConfig): string[] | undefined => {
  const present = cfg.sandbox.copyToWorktree.filter((p) =>
    existsSync(join(process.cwd(), p)),
  );
  return present.length > 0 ? present : undefined;
};

export const agentFor = (cfg: FactoryConfig, role: Role) => {
  const effort = cfg.effort[role];
  return claudeCode(cfg.models[role], effort ? { effort } : {});
};

export const promptPath = (cfg: FactoryConfig, file: string): string =>
  join(cfg.paths.prompts, file);

export const loggingFor = (ctx: FactoryContext): LoggingOption | undefined =>
  ctx.verbose ? { type: "stdout" } : undefined;

export const gatesList = (cfg: FactoryConfig): string =>
  cfg.gates.length > 0
    ? cfg.gates.map((g) => `- \`${g}\``).join("\n")
    : "- (no gates configured)";

/** Keep the end of a long output — compiler and test failures sit at the tail. */
export const tail = (text: string, max: number): string =>
  text.length <= max
    ? text
    : `…(${text.length - max} earlier characters omitted)\n${text.slice(-max)}`;

export const describeError = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
