import { describe, expect, it, vi } from "vitest";
import {
  AgentSupervisor,
  type AgentChild,
  type AgentSupervisorDeps,
  type ListeningContext,
  type ListeningReport,
  type SpawnOptions,
} from "./agent-supervisor.js";

const HEX = "0123456789abcdef0123456789abcdef";
const PIPE = `\\\\.\\pipe\\mach-bim-agent-${HEX}`;
const HASH = "f".repeat(64);
const line = (pipe: string = PIPE) => `${JSON.stringify({ event: "listening", pipe })}\n`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

class FakeChild implements AgentChild {
  pid = 4242;
  stdinEnded = false;
  killed = 0;
  exitOnStdinEnd = false;
  private out: Array<(c: Uint8Array | string) => void> = [];
  private err: Array<(c: Uint8Array | string) => void> = [];
  private exitCbs: Array<(code: number | null, signal: string | null) => void> = [];
  private errorCbs: Array<(e: Error) => void> = [];
  stdin = {
    end: () => {
      this.stdinEnded = true;
      if (this.exitOnStdinEnd) this.exit(0);
    },
  };
  stdout = { on: (_e: "data", cb: (c: Uint8Array | string) => void) => void this.out.push(cb) };
  stderr = { on: (_e: "data", cb: (c: Uint8Array | string) => void) => void this.err.push(cb) };
  kill() {
    this.killed++;
  }
  on(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  on(event: string, cb: never) {
    if (event === "exit") this.exitCbs.push(cb);
    else this.errorCbs.push(cb);
  }
  write(c: Uint8Array | string) {
    for (const cb of this.out) cb(c);
  }
  writeErr(c: string) {
    for (const cb of this.err) cb(c);
  }
  exit(code: number | null, signal: string | null = null) {
    for (const cb of this.exitCbs) cb(code, signal);
  }
  fail() {
    for (const cb of this.errorCbs) cb(new Error("ENOENT"));
  }
}

function setup(over: Partial<AgentSupervisorDeps> = {}) {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
  const logs: string[] = [];
  const children: FakeChild[] = [];
  const spawnCalls: Array<{ path: string; args: string[]; opts: SpawnOptions }> = [];
  const listens: Array<{ ctx: ListeningContext; report: ListeningReport; close: ReturnType<typeof vi.fn> }> = [];
  const hashFile = vi.fn(async () => HASH);
  const deps: AgentSupervisorDeps = {
    platform: "win32",
    agentPath: "C:\\agent\\NanoBIM.Agent.exe",
    env: { SystemRoot: "C:\\Windows", TEMP: "t", SECRET_TOKEN: "s3cret", PATH: "p" },
    fileExists: async () => true,
    hashFile,
    spawn: (path, args, opts) => {
      const c = new FakeChild();
      children.push(c);
      spawnCalls.push({ path, args, opts });
      return c;
    },
    clock: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const t = { at: now + ms, fn, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    },
    log: (l) => void logs.push(l),
    onListening: (ctx, report) => {
      const close = vi.fn();
      listens.push({ ctx, report, close });
      return { close };
    },
    ...over,
  };
  const sup = new AgentSupervisor(deps);
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const next = timers.filter((t) => !t.cleared && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cleared = true;
      now = next.at;
      next.fn();
      await flush();
    }
    now = target;
    await flush();
  };
  const begin = async () => {
    await sup.start();
    await flush();
  };
  const ready = async (i = children.length - 1) => {
    children[i]!.write(line());
    listens[listens.length - 1]!.report.ready();
  };
  return { sup, deps, advance, begin, ready, logs, children, spawnCalls, listens, hashFile };
}

describe("AgentSupervisor", () => {
  it("never hashes or spawns off win32", async () => {
    const s = setup({ platform: "linux" });
    await s.begin();
    await s.advance(600_000);
    expect(s.spawnCalls).toHaveLength(0);
    expect(s.hashFile).not.toHaveBeenCalled();
    expect(s.sup.state()).toBe("OFFLINE");
  });

  it("reports AGENT_NOT_INSTALLED without retry when the file is missing", async () => {
    const s = setup({ fileExists: async () => false });
    await s.begin();
    await s.advance(600_000);
    expect(s.spawnCalls).toHaveLength(0);
    expect(s.sup.state()).toBe("OFFLINE");
    expect(s.logs).toEqual(['agent.state {"from":"OFFLINE","to":"OFFLINE","reason":"AGENT_NOT_INSTALLED"}']);
  });

  it("treats an unreadable executable as not installed", async () => {
    const s = setup({
      hashFile: async () => {
        throw new Error("EACCES");
      },
    });
    await s.begin();
    await s.advance(600_000);
    expect(s.spawnCalls).toHaveLength(0);
    expect(s.logs[0]).toContain("AGENT_NOT_INSTALLED");
  });

  it("spawns with fixed arguments and an allowlisted env", async () => {
    const s = setup({
      env: {
        SystemRoot: "r",
        SystemDrive: "C:",
        ProgramFiles: "pf",
        "ProgramFiles(x86)": "pf86",
        DOTNET_ROOT: "d",
        "DOTNET_ROOT(x86)": "d86",
        TEMP: "t",
        TMP: "m",
        USERPROFILE: "u",
        LOCALAPPDATA: "l",
        PATH: "x",
        HTTPS_PROXY: "y",
        SECRET_TOKEN: "z",
      },
    });
    await s.begin();
    const call = s.spawnCalls[0]!;
    expect(call.args).toEqual([]);
    expect(call.opts.shell).toBe(false);
    expect(call.opts.windowsHide).toBe(true);
    expect(call.opts.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(Object.keys(call.opts.env).sort()).toEqual(
      [
        "DOTNET_ROOT",
        "DOTNET_ROOT(x86)",
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "SystemDrive",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERPROFILE",
      ].sort(),
    );
    expect(s.sup.state()).toBe("STARTING");
  });

  it("omits allowlisted keys that are undefined", async () => {
    const s = setup({ env: { TEMP: "t", TMP: undefined } });
    await s.begin();
    expect(s.spawnCalls[0]!.opts.env).toEqual({ TEMP: "t" });
  });

  it("re-hashes before each restart", async () => {
    const s = setup();
    await s.begin();
    s.children[0]!.exit(1);
    await s.advance(1000);
    expect(s.hashFile).toHaveBeenCalledTimes(2);
    expect(s.spawnCalls).toHaveLength(2);
  });

  describe("ready line", () => {
    it("calls onListening once with the pipe, hash and pid, even with a second line", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(line());
      s.children[0]!.write(line());
      expect(s.listens).toHaveLength(1);
      expect(s.listens[0]!.ctx).toEqual({ pipePath: PIPE, expectedAgentBuildHash: HASH, childPid: 4242 });
      s.listens[0]!.report.ready();
      expect(s.sup.state()).toBe("READY");
    });

    it("accepts a line split across chunks and a trailing CR", async () => {
      const s = setup();
      await s.begin();
      const text = `${JSON.stringify({ event: "listening", pipe: PIPE })}\r\n`;
      s.children[0]!.write(text.slice(0, 10));
      s.children[0]!.write(Buffer.from(text.slice(10, 40)));
      expect(s.listens).toHaveLength(0);
      s.children[0]!.write(text.slice(40));
      expect(s.listens).toHaveLength(1);
    });

    it.each([
      ["uppercase hex", PIPE.replace("0123", "ABCD")],
      ["31 hex chars", PIPE.slice(0, -1)],
      ["other prefix", `\\\\.\\pipe\\other-${HEX}`],
    ])("rejects %s as INCOMPATIBLE", async (_n, pipe) => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(line(pipe));
      expect(s.sup.state()).toBe("INCOMPATIBLE");
      expect(s.listens).toHaveLength(0);
      expect(s.children[0]!.stdinEnded).toBe(true);
      expect(s.logs.at(-1)).toContain("READY_LINE_INVALID");
      await s.advance(600_000);
      expect(s.spawnCalls).toHaveLength(1);
    });

    it.each([
      ["extra keys", JSON.stringify({ event: "listening", pipe: PIPE, x: 1 })],
      ["wrong event", JSON.stringify({ event: "ready", pipe: PIPE })],
      ["not json", "hello"],
      ["array", "[]"],
    ])("rejects %s", async (_n, text) => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(`${text}\n`);
      expect(s.sup.state()).toBe("INCOMPATIBLE");
    });

    it("rejects 1025 bytes without a newline", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.write("a".repeat(1024));
      expect(s.sup.state()).toBe("STARTING");
      s.children[0]!.write("a");
      expect(s.sup.state()).toBe("INCOMPATIBLE");
    });

    it("goes OFFLINE and retries when no line arrives within 15 s", async () => {
      const s = setup();
      await s.begin();
      await s.advance(14_999);
      expect(s.sup.state()).toBe("STARTING");
      await s.advance(1);
      expect(s.sup.state()).toBe("OFFLINE");
      expect(s.logs.at(-1)).toContain("READY_LINE_TIMEOUT");
      expect(s.children[0]!.stdinEnded).toBe(true);
      s.children[0]!.exit(0);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(2);
    });
  });

  describe("exit mapping", () => {
    it.each([3, 4, 5])("exit %i is INCOMPATIBLE with no retry", async (code) => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(code);
      expect(s.sup.state()).toBe("INCOMPATIBLE");
      expect(s.logs).toContain(`agent.state {"from":"STARTING","to":"INCOMPATIBLE","reason":"AGENT_EXIT_${code}"}`);
      await s.advance(600_000);
      expect(s.spawnCalls).toHaveLength(1);
    });

    it.each([0, 1])("exit %i is OFFLINE and retried", async (code) => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(code);
      expect(s.sup.state()).toBe("OFFLINE");
      expect(s.logs.some((l) => l.includes(`AGENT_EXIT_${code}`))).toBe(true);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(2);
    });

    it("a signal is OFFLINE with AGENT_SIGNAL", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(null, "SIGKILL");
      expect(s.sup.state()).toBe("OFFLINE");
      expect(s.logs.some((l) => l.includes("AGENT_SIGNAL"))).toBe(true);
    });

    it("a spawn error is SPAWN_FAILED with back-off", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.fail();
      expect(s.sup.state()).toBe("OFFLINE");
      expect(s.logs.some((l) => l.includes("SPAWN_FAILED"))).toBe(true);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(2);
    });

    it("closes the listener handle when the child exits", async () => {
      const s = setup();
      await s.begin();
      await s.ready();
      s.children[0]!.exit(1);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
    });
  });

  describe("back-off", () => {
    it("doubles up to the 60 s cap", async () => {
      const s = setup();
      await s.begin();
      const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
      for (const [i, d] of delays.entries()) {
        s.children[i]!.exit(1);
        await s.advance(d - 1);
        expect(s.spawnCalls).toHaveLength(i + 1);
        await s.advance(1);
        expect(s.spawnCalls).toHaveLength(i + 2);
      }
    });

    it("resets after 5 minutes of READY", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(1);
      await s.advance(1000);
      s.children[1]!.exit(1);
      await s.advance(2000);
      await s.ready();
      await s.advance(5 * 60_000);
      s.children[2]!.exit(1);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(4);
    });

    it("does not reset after 4 minutes of READY", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(1);
      await s.advance(1000);
      s.children[1]!.exit(1);
      await s.advance(2000);
      await s.ready();
      await s.advance(4 * 60_000);
      s.children[2]!.exit(1);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(3);
      await s.advance(3000);
      expect(s.spawnCalls).toHaveLength(4);
    });
  });

  describe("restart shutdown ordering", () => {
    it("waits for the old child's kill and handle close before spawning a replacement", async () => {
      const s = setup();
      await s.begin();
      await s.ready();
      s.listens[0]!.report.offline("PING_FAILED");
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(1);
      expect(s.hashFile).toHaveBeenCalledTimes(1);
      await s.advance(3999);
      expect(s.spawnCalls).toHaveLength(1);
      await s.advance(1);
      expect(s.children[0]!.killed).toBe(1);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
      expect(s.spawnCalls).toHaveLength(2);
    });

    it("restarts after graceful exit when back-off has already elapsed", async () => {
      const s = setup();
      await s.begin();
      await s.ready();
      s.listens[0]!.report.offline("PING_FAILED");
      await s.advance(2000);
      expect(s.spawnCalls).toHaveLength(1);
      s.children[0]!.exit(0);
      await flush();
      expect(s.spawnCalls).toHaveLength(2);
      expect(s.children[0]!.killed).toBe(0);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
    });

    it("quit awaits shutdown and cancels a launch waiting for the previous child", async () => {
      const s = setup();
      await s.begin();
      await s.ready();
      s.listens[0]!.report.offline("PING_FAILED");
      await s.advance(1000);
      let done = false;
      const stopped = s.sup.stop().then(() => {
        done = true;
      });
      await flush();
      expect(done).toBe(false);
      await s.advance(3999);
      expect(done).toBe(false);
      await s.advance(1);
      await stopped;
      expect(s.children[0]!.killed).toBe(1);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
      await s.advance(600_000);
      expect(s.spawnCalls).toHaveLength(1);
    });
  });

  describe("reports", () => {
    it("offline() stops the child, closes the handle and retries", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(line());
      s.listens[0]!.report.offline("PING_FAILED");
      expect(s.sup.state()).toBe("OFFLINE");
      expect(s.logs.at(-1)).toContain("PING_FAILED");
      expect(s.children[0]!.stdinEnded).toBe(true);
      s.children[0]!.exit(0);
      await flush();
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
      expect(s.logs.filter((l) => l.startsWith("agent.state"))).toHaveLength(2);
      await s.advance(1000);
      expect(s.spawnCalls).toHaveLength(2);
    });

    it("incompatible() stops the child and never retries", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(line());
      s.listens[0]!.report.incompatible("NONCE_MISMATCH");
      expect(s.sup.state()).toBe("INCOMPATIBLE");
      expect(s.children[0]!.stdinEnded).toBe(true);
      await s.advance(5000);
      expect(s.children[0]!.killed).toBe(1);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
      await s.advance(600_000);
      expect(s.spawnCalls).toHaveLength(1);
    });

    it("ignores reports from a previous child", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.write(line());
      const old = s.listens[0]!.report;
      s.children[0]!.exit(1);
      await s.advance(1000);
      old.incompatible("LATE");
      old.ready();
      expect(s.sup.state()).toBe("STARTING");
    });

    it("a report made synchronously inside onListening still closes the handle", async () => {
      const close = vi.fn();
      const s = setup({
        onListening: (_c, report) => {
          report.incompatible("EARLY");
          return { close };
        },
      });
      await s.begin();
      s.children[0]!.write(line());
      s.children[0]!.exit(0);
      await flush();
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("a synchronous report waits for shutdown before closing the listener handle", async () => {
      const close = vi.fn();
      const s = setup({
        onListening: (_c, report) => {
          report.incompatible("EARLY");
          return { close };
        },
      });
      await s.begin();
      s.children[0]!.write(line());
      expect(s.children[0]!.stdinEnded).toBe(true);
      await s.advance(4999);
      expect(close).not.toHaveBeenCalled();
      await s.advance(1);
      expect(s.children[0]!.killed).toBe(1);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe("stop", () => {
    it("ends stdin and never kills a child that exits within 5 s", async () => {
      const s = setup();
      await s.begin();
      await s.ready();
      const stopped = s.sup.stop();
      await flush();
      expect(s.children[0]!.stdinEnded).toBe(true);
      await s.advance(4999);
      s.children[0]!.exit(0);
      await stopped;
      await s.advance(60_000);
      expect(s.children[0]!.killed).toBe(0);
      expect(s.listens[0]!.close).toHaveBeenCalledTimes(1);
      expect(s.sup.state()).toBe("READY");
    });

    it("kills at exactly 5 s", async () => {
      const s = setup();
      await s.begin();
      const stopped = s.sup.stop();
      await s.advance(4999);
      expect(s.children[0]!.killed).toBe(0);
      await s.advance(1);
      await stopped;
      expect(s.children[0]!.killed).toBe(1);
    });

    it("is idempotent and blocks a pending restart", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.exit(1);
      await s.sup.stop();
      await s.sup.stop();
      await s.advance(600_000);
      expect(s.spawnCalls).toHaveLength(1);
    });

    it("spawns nothing when stop() lands while hashing", async () => {
      let release!: (h: string) => void;
      const s = setup({ hashFile: () => new Promise<string>((r) => (release = r)) });
      const started = s.sup.start();
      await flush();
      await s.sup.stop();
      release(HASH);
      await started;
      expect(s.spawnCalls).toHaveLength(0);
    });
  });

  describe("logging", () => {
    it("logs one agent.state line per transition and no sensitive data", async () => {
      const s = setup();
      await s.begin();
      s.children[0]!.writeErr("STDERR_SENTINEL");
      s.children[0]!.write(`${line()}STDOUT_SENTINEL\n`);
      s.listens[0]!.report.ready();
      s.children[0]!.write("MORE_SENTINEL");
      s.children[0]!.exit(1);
      await s.advance(1000);
      const stopped = s.sup.stop();
      await s.advance(5000);
      await stopped;
      const states = s.logs.filter((l) => l.startsWith("agent.state"));
      expect(states).toEqual([
        'agent.state {"from":"OFFLINE","to":"STARTING","reason":"SPAWNED"}',
        'agent.state {"from":"STARTING","to":"READY","reason":"READY"}',
        'agent.state {"from":"READY","to":"OFFLINE","reason":"AGENT_EXIT_1"}',
        'agent.state {"from":"OFFLINE","to":"STARTING","reason":"SPAWNED"}',
      ]);
      const output = s.logs.filter((l) => l.startsWith("agent.output"));
      expect(output).toEqual([`agent.output {"stdoutBytes":${line().length + 16 + 13},"stderrBytes":15}`]);
      const all = s.logs.join("\n");
      for (const secret of [HASH, HEX, "STDERR_SENTINEL", "STDOUT_SENTINEL", "MORE_SENTINEL"]) {
        expect(all).not.toContain(secret);
      }
    });
  });
});
