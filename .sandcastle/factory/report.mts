import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IterationUsage } from "@ai-hero/sandcastle";
import type {
  BuildOutcome,
  MergeMode,
  PlanRecord,
  StageRecord,
  Usage,
} from "./types.mts";

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  outputTokens: 0,
});

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
  cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
});

export const usageOf = (
  iterations: ReadonlyArray<{ readonly usage?: IterationUsage }>,
): Usage =>
  iterations.reduce<Usage>(
    (acc, it) => (it.usage ? addUsage(acc, it.usage) : acc),
    emptyUsage(),
  );

export const totalTokens = (u: Usage): number =>
  u.inputTokens + u.cacheCreationInputTokens + u.cacheReadInputTokens + u.outputTokens;

export const fmtDuration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};

export const fmtTokens = (n: number): string =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(2)}M`
    : n >= 1_000
      ? `${(n / 1_000).toFixed(1)}k`
      : String(n);

const cell = (value: string): string =>
  value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Collects everything one factory invocation did and writes a JSON + Markdown report. */
export class RunReport {
  readonly id = new Date().toISOString().replace(/[:.]/g, "-");
  readonly startedAt = new Date();
  readonly stages: StageRecord[] = [];
  readonly plans: PlanRecord[] = [];
  readonly builds: BuildOutcome[] = [];

  constructor(
    readonly dir: string,
    readonly mode: MergeMode,
    readonly command: string,
  ) {}

  stage(record: StageRecord): void {
    this.stages.push(record);
  }

  plan(record: PlanRecord): void {
    this.plans.push(record);
  }

  build(record: BuildOutcome): void {
    this.builds.push(record);
  }

  get usage(): Usage {
    let total = emptyUsage();
    for (const s of this.stages) total = addUsage(total, s.usage);
    for (const b of this.builds) total = addUsage(total, b.usage);
    return total;
  }

  async write(): Promise<{ json: string; md: string }> {
    await mkdir(this.dir, { recursive: true });
    const base = join(this.dir, `run-${this.id}`);
    const payload = {
      id: this.id,
      command: this.command,
      mode: this.mode,
      startedAt: this.startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      usage: this.usage,
      plans: this.plans,
      builds: this.builds,
      stages: this.stages,
    };
    await writeFile(`${base}.json`, JSON.stringify(payload, null, 2), "utf8");
    await writeFile(`${base}.md`, this.toMarkdown(), "utf8");
    return { json: `${base}.json`, md: `${base}.md` };
  }

  toMarkdown(): string {
    const lines: string[] = [];
    const elapsed = Date.now() - this.startedAt.getTime();
    lines.push(`# Factory run ${this.id}`, "");
    lines.push(
      `- Command: \`${this.command}\``,
      `- Merge mode: \`${this.mode}\``,
      `- Started: ${this.startedAt.toISOString()}`,
      `- Duration: ${fmtDuration(elapsed)}`,
      `- Tokens (in / out / cache-read): ${fmtTokens(this.usage.inputTokens)} / ${fmtTokens(this.usage.outputTokens)} / ${fmtTokens(this.usage.cacheReadInputTokens)}`,
      "",
    );

    if (this.builds.length > 0) {
      lines.push("## Issues", "");
      lines.push(
        "| Issue | Title | Branch | Status | Commits | Tokens | Time | Note |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | --- |",
      );
      for (const b of this.builds) {
        const note = [b.prUrl, b.note, b.reviewSummary].filter(Boolean).join(" — ");
        lines.push(
          `| #${b.issue.id} | ${cell(b.issue.title)} | \`${b.issue.branch}\` | ${b.status} | ${b.commits} | ${fmtTokens(totalTokens(b.usage))} | ${fmtDuration(b.durationMs)} | ${cell(note)} |`,
        );
      }
      lines.push("");
    }

    if (this.plans.length > 0) {
      lines.push("## Plans", "");
      for (const p of this.plans) {
        const picked = p.selected.map((i) => `#${i.id}`).join(", ") || "none";
        lines.push(`- Round ${p.round}: selected ${picked}`);
        for (const b of p.blocked) {
          lines.push(
            `  - blocked #${b.id} ${cell(b.title)} <- ${b.blockedBy.map((x) => `#${x}`).join(", ")}`,
          );
        }
      }
      lines.push("");
    }

    if (this.stages.length > 0) {
      lines.push("## Stages", "");
      lines.push(
        "| Stage | Round | Status | Commits | Tokens | Time | Note |",
        "| --- | ---: | --- | ---: | ---: | ---: | --- |",
      );
      for (const s of this.stages) {
        const note = [s.note, s.logFile ? `log: ${s.logFile}` : undefined]
          .filter(Boolean)
          .join(" — ");
        lines.push(
          `| ${s.stage} | ${s.round ?? ""} | ${s.status} | ${s.commits} | ${fmtTokens(totalTokens(s.usage))} | ${fmtDuration(s.durationMs)} | ${cell(note)} |`,
        );
      }
      lines.push("");
    }

    return lines.join("\n");
  }
}
