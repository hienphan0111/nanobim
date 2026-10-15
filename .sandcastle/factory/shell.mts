import { execFile } from "node:child_process";

export interface ShellResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Run a host command without a shell. Never throws: a non-zero exit is
 * returned as `code`, and a missing binary yields 127.
 */
export function sh(
  cmd: string,
  args: readonly string[] = [],
  cwd?: string,
): Promise<ShellResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, env: process.env, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === "number" ? err.code : 127;
        resolve({ stdout: String(stdout), stderr: String(stderr), code });
      },
    );
  });
}

/** Quote a value for POSIX `sh` — used for commands executed inside the sandbox. */
export const shq = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`;
