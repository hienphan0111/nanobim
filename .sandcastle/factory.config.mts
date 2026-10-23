// Software-factory configuration.
//
// Edit the defaults below, or override any of them per run with the
// FACTORY_* environment variables named next to each field (they can live in
// .sandcastle/.env). CLI flags override both — see `npm run factory -- --help`.

import { envBool, envInt, envList, envOr, oneOf } from "./factory/env.mts";
import type { FactoryConfig } from "./factory/types.mts";

export function loadConfig(): FactoryConfig {
  return {
    tracker: {
      // Only issues carrying this label are visible to the factory.
      label: envOr("FACTORY_LABEL", "Sandcastle"),
    },

    models: {
      // Reasoning-heavy roles get Opus; high-volume roles get Sonnet.
      intake: envOr("FACTORY_MODEL_INTAKE", "claude-opus-5-5"),
      planner: envOr("FACTORY_MODEL_PLANNER", "claude-opus-5-5"),
      implementer: envOr("FACTORY_MODEL_IMPLEMENTER", "claude-sonnet-5-5"),
      fixer: envOr("FACTORY_MODEL_FIXER", "claude-sonnet-5-5"),
      // Needs Codex CLI >= 0.153.0 (pinned in the Dockerfile).
      reviewer: envOr("FACTORY_MODEL_REVIEWER", "gpt-6-astra"),
      merger: envOr("FACTORY_MODEL_MERGER", "claude-sonnet-5-5"),
      release: envOr("FACTORY_MODEL_RELEASE", "claude-sonnet-5-5"),
    },

    // Reviewer runs on Codex; every other role defaults to Claude Code.
    providers: {
      reviewer: oneOf("FACTORY_PROVIDER_REVIEWER", ["claude", "codex"] as const, "codex"),
    },

    effort: {
      planner: "high",
      reviewer: "high",
    },

    limits: {
      rounds: envInt("FACTORY_ROUNDS", 10),
      issuesPerRound: envInt("FACTORY_ISSUES_PER_ROUND", 4),
      maxParallel: envInt("FACTORY_MAX_PARALLEL", 2),
      implementIterations: envInt("FACTORY_IMPLEMENT_ITERATIONS", 50),
      fixIterations: envInt("FACTORY_FIX_ITERATIONS", 5),
      fixAttempts: envInt("FACTORY_FIX_ATTEMPTS", 2),
      idleTimeoutSeconds: envInt("FACTORY_IDLE_TIMEOUT", 600),
      gateOutputChars: envInt("FACTORY_GATE_OUTPUT_CHARS", 12_000),
      intakeMaxIssues: envInt("FACTORY_INTAKE_MAX_ISSUES", 15),
    },

    // Deterministic quality gate, run by the orchestrator (not the agent) after
    // every implement/fix/review step. `--if-present` keeps projects without a
    // given script green. Separate entries with `;;` in FACTORY_GATES.
    // Test runners are bounded by `timeout` (exit 124): a deadlocked test once held a
    // gate for 2h38m, and the orchestrator has no gate timeout of its own.
    gates: envList("FACTORY_GATES", [
      "npm run typecheck --if-present",
      "npm run lint --if-present",
      "timeout -k 30s 20m npm test --if-present",
      // Python backend; skipped until apps/backend/pyproject.toml exists.
      "test ! -f apps/backend/pyproject.toml || (cd apps/backend && uv sync --frozen --quiet && uv run --frozen ruff check . && uv run --frozen ruff format --check . && uv run --frozen mypy && timeout -k 30s 20m uv run --frozen pytest -q)",
      // C# agent and Revit add-in; skipped until agent/NanoBIM.Agent.sln exists.
      "test ! -f agent/NanoBIM.Agent.sln || timeout -k 30s 20m dotnet test agent/NanoBIM.Agent.sln --nologo -v quiet",
    ]),

    review: {
      enabled: envBool("FACTORY_REVIEW", true),
      // A Codex review that crashes (usage limit, auth, CLI error) is re-run once
      // on this Claude model in the same sandbox, so the build is not lost.
      fallbackModel: envOr("FACTORY_REVIEW_FALLBACK_MODEL", "claude-opus-5-5"),
    },

    // local: merge green branches into the current branch and close issues.
    // pr:    push each green branch and open a pull request for humans.
    merge: { mode: oneOf("FACTORY_MERGE_MODE", ["local", "pr"], "local") },

    release: {
      enabled: envBool("FACTORY_RELEASE", false),
      bump: oneOf("FACTORY_RELEASE_BUMP", ["none", "patch", "minor"], "patch"),
    },

    sandbox: {
      imageName: process.env.FACTORY_IMAGE?.trim() || undefined,
      setup: envList("FACTORY_SETUP", ["npm install"]),
      setupTimeoutMs: envInt("FACTORY_SETUP_TIMEOUT_MS", 300_000),
      // Not on Windows: its node_modules (junctions, .cmd shims, win32 binaries)
      // fails to copy and is useless in the Linux sandbox; setup reinstalls anyway.
      copyToWorktree: envList(
        "FACTORY_COPY_TO_WORKTREE",
        process.platform === "win32" ? [] : ["node_modules"],
      ),
      // Seed it once from your ChatGPT login — see `npm run factory:doctor`.
      codexHome: envOr("FACTORY_CODEX_HOME", ".sandcastle/codex-home"),
    },

    branchPrefix: envOr("FACTORY_BRANCH_PREFIX", "factory/issue-"),

    paths: {
      prompts: ".sandcastle/prompts",
      reports: ".sandcastle/reports",
    },
  };
}
