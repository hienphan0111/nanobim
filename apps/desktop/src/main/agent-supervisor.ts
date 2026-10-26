import type { AgentState } from "@mach-bim/bridge-core";

export type { AgentState };

export interface AgentChild {
  pid?: number | undefined;
  stdin: { end(): void };
  stdout: { on(event: "data", cb: (chunk: Uint8Array | string) => void): unknown };
  stderr: { on(event: "data", cb: (chunk: Uint8Array | string) => void): unknown };
  kill(): void;
  on(event: "exit", cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
}

export interface SpawnOptions {
  stdio: ["pipe", "pipe", "pipe"];
  windowsHide: true;
  shell: false;
  env: Record<string, string>;
}

export interface ListeningContext {
  pipePath: string;
  expectedAgentBuildHash: string;
  childPid: number | undefined;
}

export interface ListeningReport {
  ready(): void;
  offline(reason: string): void;
  incompatible(reason: string): void;
}

export interface AgentClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AgentSupervisorDeps {
  platform: string;
  agentPath: string;
  env: Record<string, string | undefined>;
  fileExists(path: string): Promise<boolean>;
  hashFile(path: string): Promise<string>;
  spawn(path: string, args: string[], opts: SpawnOptions): AgentChild;
  clock: AgentClock;
  log(line: string): void;
  onListening(ctx: ListeningContext, report: ListeningReport): { close(): void };
}

export const READY_LINE_DEADLINE_MS = 15_000;
export const READY_LINE_MAX_BYTES = 1024;
export const STOP_GRACE_MS = 5_000;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const BACKOFF_RESET_AFTER_READY_MS = 5 * 60_000;

const ENV_ALLOWLIST = [
  "SystemRoot",
  "SystemDrive",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "DOTNET_ROOT",
  "DOTNET_ROOT(x86)",
] as const;

const PIPE_PATH = /^\\\\\.\\pipe\\mach-bim-agent-[0-9a-f]{32}$/;
const INCOMPATIBLE_EXIT_CODES = new Set([3, 4, 5]);

interface Running {
  child: AgentChild;
  selfCaused: boolean;
  exited: boolean;
  lineDone: boolean;
  chunks: Buffer[];
  buffered: number;
  stdoutBytes: number;
  stderrBytes: number;
  readyTimer: unknown;
  handle: { close(): void } | undefined;
  exitWaiters: Array<() => void>;
  stopping: Promise<void> | undefined;
}

function parseReadyLine(raw: Buffer): string | undefined {
  let text = raw.toString("utf8");
  if (text.endsWith("\r")) text = text.slice(0, -1);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "event" || keys[1] !== "pipe") return undefined;
  const obj = value as { event: unknown; pipe: unknown };
  if (obj.event !== "listening" || typeof obj.pipe !== "string" || !PIPE_PATH.test(obj.pipe)) return undefined;
  return obj.pipe;
}

export class AgentSupervisor {
  private current: AgentState = "OFFLINE";
  private started = false;
  private stopped = false;
  private stopPromise: Promise<void> | undefined;
  private cur: Running | undefined;
  private last: Running | undefined;
  private restartTimer: unknown;
  private attempts = 0;
  private readySince = 0;

  constructor(private readonly deps: AgentSupervisorDeps) {}

  state(): AgentState {
    return this.current;
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.deps.platform !== "win32") return;
    await this.launch();
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopped = true;
      this.stopPromise = (async () => {
        if (this.restartTimer !== undefined) this.deps.clock.clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
        const rec = this.cur;
        this.cur = undefined;
        if (rec) await this.stopChild(rec);
        if (this.last) await this.last.stopping;
      })();
    }
    return this.stopPromise;
  }

  private setState(to: AgentState, reason: string): void {
    const from = this.current;
    this.current = to;
    this.deps.log(`agent.state ${JSON.stringify({ from, to, reason })}`);
  }

  private async launch(): Promise<void> {
    const { deps } = this;
    // The previous child must release its singleton pipe before a replacement starts.
    if (this.last?.stopping) await this.last.stopping;
    if (this.dead()) return;
    let expectedAgentBuildHash: string;
    try {
      if (!(await deps.fileExists(deps.agentPath))) {
        if (!this.dead()) this.setState("OFFLINE", "AGENT_NOT_INSTALLED");
        return;
      }
      expectedAgentBuildHash = await deps.hashFile(deps.agentPath);
    } catch {
      if (!this.dead()) this.setState("OFFLINE", "AGENT_NOT_INSTALLED");
      return;
    }
    if (this.dead()) return;

    const env: Record<string, string> = {};
    for (const key of ENV_ALLOWLIST) {
      const value = deps.env[key];
      if (value !== undefined) env[key] = value;
    }
    let child: AgentChild;
    try {
      child = deps.spawn(deps.agentPath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false, env });
    } catch {
      this.setState("STARTING", "SPAWNED");
      this.failSpawn();
      return;
    }
    const rec: Running = {
      child,
      selfCaused: false,
      exited: false,
      lineDone: false,
      chunks: [],
      buffered: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      readyTimer: undefined,
      handle: undefined,
      exitWaiters: [],
      stopping: undefined,
    };
    this.cur = rec;
    this.last = rec;
    this.setState("STARTING", "SPAWNED");
    rec.readyTimer = deps.clock.setTimeout(() => {
      rec.readyTimer = undefined;
      this.fail(rec, "OFFLINE", "READY_LINE_TIMEOUT", true);
    }, READY_LINE_DEADLINE_MS);

    child.stdout.on("data", (chunk) => this.onStdout(rec, expectedAgentBuildHash, chunk));
    child.stderr.on("data", (chunk) => {
      rec.stderrBytes += Buffer.byteLength(chunk);
    });
    child.on("error", () => {
      rec.exited = true;
      this.releaseWaiters(rec);
      this.fail(rec, "OFFLINE", "SPAWN_FAILED", true, false);
    });
    child.on("exit", (code, signal) => this.onExit(rec, code, signal));
  }

  private dead(): boolean {
    return this.stopped || this.current === "INCOMPATIBLE";
  }

  private failSpawn(): void {
    this.setState("OFFLINE", "SPAWN_FAILED");
    this.scheduleRestart();
  }

  private onStdout(rec: Running, expectedAgentBuildHash: string, chunk: Uint8Array | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    rec.stdoutBytes += buf.length;
    if (rec.lineDone || rec !== this.cur) return;
    const nl = buf.indexOf(0x0a);
    const part = nl === -1 ? buf : buf.subarray(0, nl);
    rec.chunks.push(part);
    rec.buffered += part.length;
    if (rec.buffered > READY_LINE_MAX_BYTES) {
      rec.lineDone = true;
      this.fail(rec, "INCOMPATIBLE", "READY_LINE_INVALID", false);
      return;
    }
    if (nl === -1) return;
    rec.lineDone = true;
    const pipePath = parseReadyLine(Buffer.concat(rec.chunks));
    rec.chunks = [];
    if (pipePath === undefined) {
      this.fail(rec, "INCOMPATIBLE", "READY_LINE_INVALID", false);
      return;
    }
    if (rec.readyTimer !== undefined) this.deps.clock.clearTimeout(rec.readyTimer);
    rec.readyTimer = undefined;
    const report: ListeningReport = {
      ready: () => {
        if (rec !== this.cur || this.current !== "STARTING") return;
        this.readySince = this.deps.clock.now();
        this.setState("READY", "READY");
      },
      offline: (reason) => this.fail(rec, "OFFLINE", reason, true),
      incompatible: (reason) => this.fail(rec, "INCOMPATIBLE", reason, false),
    };
    let handle: { close(): void };
    try {
      handle = this.deps.onListening({ pipePath, expectedAgentBuildHash, childPid: rec.child.pid }, report);
    } catch {
      this.fail(rec, "OFFLINE", "LISTENER_FAILED", true);
      return;
    }
    rec.handle = handle;
    // A synchronous report may finish shutdown before the handle is assigned.
    // Preserve the exit/kill-before-close order even when shutdown is still pending.
    if (rec.selfCaused) void Promise.resolve(rec.stopping).then(() => this.closeHandle(rec));
  }

  private onExit(rec: Running, code: number | null, signal: string | null): void {
    rec.exited = true;
    this.deps.log(`agent.output ${JSON.stringify({ stdoutBytes: rec.stdoutBytes, stderrBytes: rec.stderrBytes })}`);
    this.releaseWaiters(rec);
    if (rec.selfCaused || rec !== this.cur) return;
    if (code !== null && INCOMPATIBLE_EXIT_CODES.has(code)) {
      this.fail(rec, "INCOMPATIBLE", `AGENT_EXIT_${code}`, false, false);
    } else {
      this.fail(rec, "OFFLINE", code === null ? "AGENT_SIGNAL" : `AGENT_EXIT_${code}`, true, false);
    }
  }

  private releaseWaiters(rec: Running): void {
    const waiters = rec.exitWaiters;
    rec.exitWaiters = [];
    for (const w of waiters) w();
  }

  private fail(rec: Running, to: AgentState, reason: string, retry: boolean, stopChild = true): void {
    if (rec !== this.cur || this.dead()) return;
    if (this.current === "READY" && this.deps.clock.now() - this.readySince >= BACKOFF_RESET_AFTER_READY_MS) {
      this.attempts = 0;
    }
    this.cur = undefined;
    this.setState(to, reason);
    if (stopChild) {
      void this.stopChild(rec);
    } else {
      rec.selfCaused = true;
      if (rec.readyTimer !== undefined) this.deps.clock.clearTimeout(rec.readyTimer);
      rec.readyTimer = undefined;
      this.closeHandle(rec);
    }
    if (retry) this.scheduleRestart();
  }

  private scheduleRestart(): void {
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** this.attempts, BACKOFF_MAX_MS);
    this.attempts += 1;
    this.restartTimer = this.deps.clock.setTimeout(() => {
      this.restartTimer = undefined;
      void this.launch();
    }, delay);
  }

  private closeHandle(rec: Running): void {
    const handle = rec.handle;
    rec.handle = undefined;
    try {
      handle?.close();
    } catch {
      // closing a dead connection must not break shutdown
    }
  }

  private stopChild(rec: Running): Promise<void> {
    if (rec.stopping) return rec.stopping;
    rec.selfCaused = true;
    if (rec.readyTimer !== undefined) this.deps.clock.clearTimeout(rec.readyTimer);
    rec.readyTimer = undefined;
    rec.stopping = (async () => {
      try {
        rec.child.stdin.end();
      } catch {
        // stdin may already be closed
      }
      if (!rec.exited) {
        await new Promise<void>((resolve) => {
          const timer = this.deps.clock.setTimeout(() => {
            try {
              rec.child.kill();
            } catch {
              // already gone
            }
            resolve();
          }, STOP_GRACE_MS);
          rec.exitWaiters.push(() => {
            this.deps.clock.clearTimeout(timer);
            resolve();
          });
        });
      }
      this.closeHandle(rec);
    })();
    return rec.stopping;
  }
}
