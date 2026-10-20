import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { log } from "./log.mts";
import { usesCodex } from "./runtime.mts";
import { sh } from "./shell.mts";
import type { FactoryConfig } from "./types.mts";

interface CheckResult {
  ok: boolean;
  detail: string;
  hint?: string;
}

interface Check {
  name: string;
  critical: boolean;
  run: () => Promise<CheckResult>;
}

const ok = (detail: string): CheckResult => ({ ok: true, detail });
const fail = (detail: string, hint?: string): CheckResult => ({ ok: false, detail, hint });

/**
 * `npm run x --if-present` exits 0 when `x` does not exist, so a gate list can
 * look healthy while verifying nothing. Return only the gates that really run.
 */
const effectiveGates = (gates: readonly string[]): string[] => {
  let scripts: Record<string, unknown>;
  try {
    scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts ?? {};
  } catch {
    return [...gates]; // no package.json to judge by; assume they all run
  }
  return gates.filter((gate) => {
    const guard = /^test ! -f (\S+) \|\|/.exec(gate.trim())?.[1];
    if (guard !== undefined) return existsSync(guard);
    // `npm run x` and the `npm test` shorthand both honour --if-present.
    const script = /^npm (?:run\s+)?([\w:.-]+)/.exec(gate.trim())?.[1];
    if (script === undefined) return true; // not an npm script; assume it runs
    return !gate.includes("--if-present") || script in scripts;
  });
};

export const PROMPT_FILES = [
  "intake-prompt.md",
  "plan-prompt.md",
  "implement-prompt.md",
  "fix-prompt.md",
  "review-prompt.md",
  "merge-prompt.md",
  "release-prompt.md",
] as const;

/** Same derivation Sandcastle uses for `docker()` when no imageName is given. */
export const defaultImageName = (dir = process.cwd()): string => {
  const sanitized = basename(dir).toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  return `sandcastle:${sanitized || "local"}`;
};

export async function currentBranch(): Promise<string> {
  const r = await sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : "";
}

/** Pre-flight: fail fast on the host before any tokens are spent. */
export async function runDoctor(cfg: FactoryConfig): Promise<boolean> {
  const image = cfg.sandbox.imageName ?? defaultImageName();

  const checks: Check[] = [
    {
      name: "Git repository",
      critical: true,
      run: async () => {
        const r = await sh("git", ["rev-parse", "--is-inside-work-tree"]);
        return r.code === 0 && r.stdout.trim() === "true"
          ? ok("inside a work tree")
          : fail(
              "not a git repository",
              "Sandcastle needs branches and worktrees. Run `git init`, make a commit, add a GitHub remote.",
            );
      },
    },
    {
      name: "Current branch",
      critical: true,
      run: async () => {
        const branch = await currentBranch();
        if (!branch) return fail("cannot resolve HEAD", "Make at least one commit first.");
        if (branch === "HEAD") return fail("detached HEAD", "Check out a branch (e.g. `git switch main`).");
        return ok(branch);
      },
    },
    {
      name: "Clean working tree",
      critical: false,
      run: async () => {
        const r = await sh("git", ["status", "--porcelain"]);
        const dirty = r.stdout.trim();
        return dirty
          ? fail(
              `${dirty.split("\n").length} uncommitted change(s)`,
              "Commit or stash so the merger starts from a known state.",
            )
          : ok("clean");
      },
    },
    {
      name: "GitHub remote",
      critical: cfg.merge.mode === "pr",
      run: async () => {
        const r = await sh("git", ["remote", "get-url", "origin"]);
        return r.code === 0
          ? ok(r.stdout.trim())
          : fail(
              "no `origin` remote",
              "`git remote add origin <url>` — gh needs it to find the repo; PR mode pushes to it.",
            );
      },
    },
    {
      name: "Docker daemon",
      critical: true,
      run: async () => {
        const r = await sh("docker", ["info", "--format", "{{.ServerVersion}}"]);
        return r.code === 0 ? ok(`server ${r.stdout.trim()}`) : fail("not reachable", "Start Docker Desktop.");
      },
    },
    {
      name: `Sandbox image ${image}`,
      critical: true,
      run: async () => {
        const r = await sh("docker", ["image", "inspect", image, "--format", "{{.Id}}"]);
        return r.code === 0 ? ok("present") : fail("missing", "Run `npm run factory:image`.");
      },
    },
    {
      name: "Claude credentials",
      critical: true,
      run: async () =>
        process.env.CLAUDE_CODE_OAUTH_TOKEN
          ? ok("CLAUDE_CODE_OAUTH_TOKEN")
          : process.env.ANTHROPIC_API_KEY
            ? ok("ANTHROPIC_API_KEY")
            : fail(
                "missing",
                "Put CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY in .sandcastle/.env",
              ),
    },
    {
      name: "Codex credentials",
      critical: usesCodex(cfg),
      run: async () => {
        if (!usesCodex(cfg)) return ok("no role uses codex");
        const auth = join(cfg.sandbox.codexHome, "auth.json");
        return existsSync(auth)
          ? ok(auth)
          : fail(
              `${auth} missing`,
              `Log in once on the host with \`codex login\`, then seed the factory's Codex home:\n        mkdir ${cfg.sandbox.codexHome}; copy $HOME\\.codex\\auth.json ${cfg.sandbox.codexHome}\\`,
            );
      },
    },
    {
      // The sandbox has no OS keyring, so Codex must read the token from a file.
      // Default behaviour varies by version; setting it explicitly is reliable.
      name: "Codex credentials store",
      critical: false,
      run: async () => {
        if (!usesCodex(cfg)) return ok("not applicable");
        const file = join(cfg.sandbox.codexHome, "config.toml");
        const setToFile =
          existsSync(file) &&
          /^\s*cli_auth_credentials_store\s*=\s*"file"/m.test(readFileSync(file, "utf8"));
        return setToFile
          ? ok(`file store set in ${file}`)
          : fail(
              `${file} does not set cli_auth_credentials_store = "file"`,
              `Codex in the sandbox cannot reach an OS keyring. Add the line:\n        'cli_auth_credentials_store = "file"' | Out-File -Encoding utf8 ${file}`,
            );
      },
    },
    {
      name: "GitHub token",
      critical: true,
      run: async () =>
        process.env.GH_TOKEN
          ? ok("GH_TOKEN set")
          : fail(
              "GH_TOKEN missing",
              "Fine-grained PAT: Issues read/write, Metadata read; PR mode also needs Contents + Pull requests read/write.",
            ),
    },
    {
      name: "GitHub access",
      critical: false,
      run: async () => {
        const r = await sh("gh", ["api", "user", "-q", ".login"]);
        if (r.code === 127) return fail("gh not on host PATH", "Optional on the host — the sandbox ships its own gh.");
        return r.code === 0
          ? ok(`token works (${r.stdout.trim()})`)
          : fail("token rejected", r.stderr.trim().split("\n")[0] ?? "");
      },
    },
    {
      name: `Label "${cfg.tracker.label}"`,
      critical: false,
      run: async () => {
        const r = await sh("gh", ["label", "list", "--limit", "200", "--json", "name", "--jq", ".[].name"]);
        if (r.code !== 0) return fail("could not list labels", "Needs an origin remote and gh on the host.");
        return r.stdout.split(/\r?\n/).includes(cfg.tracker.label)
          ? ok("exists")
          : fail(
              "missing",
              `gh label create ${cfg.tracker.label} --color 0E8A16 --description "Picked up by the software factory"`,
            );
      },
    },
    {
      name: "Quality gate",
      // A silent gate in `local` mode puts unverified code on the branch.
      critical: cfg.merge.mode === "local",
      run: async () => {
        if (cfg.gates.length === 0)
          return fail("no gates configured", "Set FACTORY_GATES, or the factory verifies nothing.");
        const live = effectiveGates(cfg.gates);
        return live.length > 0
          ? ok(`${live.length}/${cfg.gates.length} gate(s) actually run`)
          : fail(
              "every gate is a no-op (`--if-present`, no such script)",
              "Add a real typecheck/lint/test script to package.json or set FACTORY_GATES. Until then the gate passes without checking anything.",
            );
      },
    },
    {
      name: "Merge target",
      critical: false,
      run: async () => {
        if (cfg.merge.mode === "pr") return ok("pr mode - a human reviews each branch");
        const branch = await currentBranch();
        return branch === "main" || branch === "master"
          ? fail(
              `local mode merges straight into \`${branch}\``,
              "Use `--merge-mode pr`, or run the factory from a dedicated integration branch.",
            )
          : ok(`local mode merges into \`${branch}\``);
      },
    },
    {
      name: "Prompt files",
      critical: true,
      run: async () => {
        const missing = PROMPT_FILES.filter((f) => !existsSync(join(cfg.paths.prompts, f)));
        return missing.length > 0
          ? fail(`missing ${missing.join(", ")}`, `Expected under ${cfg.paths.prompts}/`)
          : ok(`${PROMPT_FILES.length} prompts under ${cfg.paths.prompts}/`);
      },
    },
  ];

  const results = await Promise.all(checks.map((c) => c.run()));
  let healthy = true;
  for (const [i, result] of results.entries()) {
    const check = checks[i]!;
    const hint = result.hint ? `\n        -> ${result.hint}` : "";
    if (result.ok) log.ok(`${check.name}: ${result.detail}`);
    else if (check.critical) {
      healthy = false;
      log.error(`${check.name}: ${result.detail}${hint}`);
    } else log.warn(`${check.name}: ${result.detail}${hint}`);
  }
  return healthy;
}
