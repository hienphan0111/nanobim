import { claudeCode, codex, type LoggingOption, type SandboxHooks } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "./log.mts";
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

/** Codex needs its auth file mounted; Claude-only runs must not require it. */
export const usesCodex = (cfg: FactoryConfig): boolean =>
  Object.values(cfg.providers).includes("codex");

type Mount = { hostPath: string; sandboxPath: string };

export const makeProvider = (cfg: FactoryConfig, extraMounts: Mount[] = []) => {
  const mounts: Mount[] = [
    // Codex authenticates from a file rather than an env token, so the sandbox
    // gets its own CODEX_HOME. Writable: Codex refreshes the OAuth token there.
    ...(usesCodex(cfg) ? [{ hostPath: cfg.sandbox.codexHome, sandboxPath: "~/.codex" }] : []),
    ...extraMounts,
  ];
  return docker({
    ...(cfg.sandbox.imageName ? { imageName: cfg.sandbox.imageName } : {}),
    ...(mounts.length > 0 ? { mounts } : {}),
  });
};

/**
 * Mount for agents that run against the host checkout (the merger): their
 * in-container `npm install` lands in a separate directory instead of
 * replacing the host's node_modules with Linux-only links.
 */
export const hostSafeNodeModules = (): Mount[] => {
  const hostPath = join(process.cwd(), ".sandcastle", "merger-node_modules");
  mkdirSync(hostPath, { recursive: true });
  return [{ hostPath, sandboxPath: "/home/agent/workspace/node_modules" }];
};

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
  if (cfg.providers[role] === "codex") {
    if (effort === "max")
      throw new Error(`Codex does not support effort "max" (role ${role})`);
    // No stage resumes a session, and capture would write rollout files into
    // the mounted CODEX_HOME on every run.
    return codex(cfg.models[role], { captureSessions: false, ...(effort ? { effort } : {}) });
  }
  return claudeCode(cfg.models[role], effort ? { effort } : {});
};

/**
 * Codex authenticates from a file and refreshes that token on the host, which
 * leaves a copy behind: the sandbox then dies mid-run with a 401. Re-seed from
 * the host's Codex home on every start, so the host stays the one source of
 * truth. Also writes the credentials-store setting the sandbox needs, since a
 * container has no OS keyring to fall back on.
 */
export const syncCodexAuth = (cfg: FactoryConfig): void => {
  if (!usesCodex(cfg)) return;
  const source = join(homedir(), ".codex", "auth.json");
  if (!existsSync(source)) return; // doctor reports this with a usable hint

  mkdirSync(cfg.sandbox.codexHome, { recursive: true });
  copyFileSync(source, join(cfg.sandbox.codexHome, "auth.json"));

  const config = join(cfg.sandbox.codexHome, "config.toml");
  if (!existsSync(config)) writeFileSync(config, 'cli_auth_credentials_store = "file"');

  log.info(`Codex credentials synced into ${cfg.sandbox.codexHome}/`);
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
