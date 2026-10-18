import type { ClaudeCodeOptions } from "@ai-hero/sandcastle";

export type Effort = NonNullable<ClaudeCodeOptions["effort"]>;

/** Every agent role the factory can dispatch. One prompt file per role. */
export type Role =
  | "intake"
  | "planner"
  | "implementer"
  | "fixer"
  | "reviewer"
  | "merger"
  | "release";

/** Agent backend per role. `claude`: Claude Code. `codex`: OpenAI Codex. */
export type AgentProviderName = "claude" | "codex";

/** `local`: merge green branches into the current branch. `pr`: push and open a PR per branch. */
export type MergeMode = "local" | "pr";
export type Bump = "none" | "patch" | "minor";

export interface FactoryConfig {
  /** GitHub label that marks issues the factory may pick up. */
  tracker: { label: string };
  /** Model id per role (interpreted by that role's provider). */
  models: Record<Role, string>;
  /** Agent backend per role; roles left out default to `claude`. */
  providers: Partial<Record<Role, AgentProviderName>>;
  /** Optional reasoning effort per role. */
  effort: Partial<Record<Role, Effort>>;
  limits: {
    /** Plan -> build -> merge cycles per run (forced to 1 in PR mode). */
    rounds: number;
    /** Issues taken from the planner's selection per round. */
    issuesPerRound: number;
    /** Sandboxes alive at the same time. */
    maxParallel: number;
    /** Agent iterations the implementer may use per issue. */
    implementIterations: number;
    /** Agent iterations the fixer may use per attempt. */
    fixIterations: number;
    /** Fix rounds after a failed quality gate before giving up on the branch. */
    fixAttempts: number;
    /** Seconds without agent output before a run is aborted. */
    idleTimeoutSeconds: number;
    /** Characters of gate output (tail) handed to the fixer. */
    gateOutputChars: number;
    /** Upper bound on issues the intake agent may create from one PRD. */
    intakeMaxIssues: number;
  };
  /** Shell commands run inside the sandbox; all must exit 0 for a branch to pass. */
  gates: string[];
  review: {
    enabled: boolean;
    /** Claude model that re-runs the review when a Codex review crashes; "off" disables. */
    fallbackModel: string;
  };
  merge: { mode: MergeMode };
  release: { enabled: boolean; bump: Bump };
  sandbox: {
    /** Docker image; defaults to Sandcastle's `sandcastle:<repo-dir>`. */
    imageName?: string;
    /** Commands run inside every fresh sandbox before the agent starts. */
    setup: string[];
    setupTimeoutMs: number;
    /** Host paths copied into each worktree (skipped when absent). */
    copyToWorktree: string[];
    /**
     * Host directory bind-mounted as the sandbox's `~/.codex`, holding the
     * `auth.json` Codex authenticates from. Only mounted when a role uses the
     * `codex` provider. Kept separate from the developer's real `~/.codex` so
     * the agent cannot write to their sessions, memories or global state.
     */
    codexHome: string;
  };
  /** Branch name = prefix + issue number. Deterministic so progress survives re-runs. */
  branchPrefix: string;
  paths: { prompts: string; reports: string };
}

export interface IssueRef {
  id: string;
  title: string;
  branch: string;
}

export interface Usage {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
}

export type BuildStatus =
  | "merge_ready"
  | "pr_opened"
  | "no_changes"
  | "gate_failed"
  | "rejected"
  | "error";

export interface BuildOutcome {
  issue: IssueRef;
  status: BuildStatus;
  commits: number;
  usage: Usage;
  durationMs: number;
  reviewSummary?: string;
  prUrl?: string;
  note?: string;
  logFiles: string[];
}

export interface BlockedIssue {
  id: string;
  title: string;
  blockedBy: string[];
}

export interface PlanRecord {
  round: number;
  selected: IssueRef[];
  blocked: BlockedIssue[];
  usage: Usage;
  durationMs: number;
}

export type StageStatus = "ok" | "failed" | "skipped";

export interface StageRecord {
  stage: string;
  round?: number;
  status: StageStatus;
  durationMs: number;
  usage: Usage;
  commits: number;
  note?: string;
  logFile?: string;
}
