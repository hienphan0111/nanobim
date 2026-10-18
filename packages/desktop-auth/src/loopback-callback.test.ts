import { connect } from "node:net";
import { once } from "node:events";
import { request } from "node:http";
import { describe, expect, it } from "vitest";
import {
  startLoopbackCallback,
  type LoopbackClock,
} from "./loopback-callback.js";

const canConnect = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

const portOf = (uri: string) => Number(new URL(uri).port);

function manualClock() {
  let fn: (() => void) | undefined;
  let delay: number | undefined;
  const clock: LoopbackClock = {
    setTimeout: (f, ms) => {
      fn = f;
      delay = ms;
      return 1;
    },
    clearTimeout: () => {
      fn = undefined;
    },
  };
  return {
    clock,
    fire: () => fn?.(),
    get delay() {
      return delay;
    },
  };
}

describe("startLoopbackCallback", () => {
  it("binds 127.0.0.1 on a dynamic port and resolves a valid callback, then closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "SECRETSTATE" });
    const u = new URL(cb.redirectUri);
    expect(u.hostname).toBe("127.0.0.1");
    expect(u.pathname).toBe("/callback");
    const port = portOf(cb.redirectUri);
    expect(port).toBeGreaterThan(0);

    const res = await fetch(
      `${cb.redirectUri}?code=SECRETCODE&state=SECRETSTATE`,
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).not.toContain("SECRETCODE");
    expect(body).not.toContain("SECRETSTATE");
    expect(body.toLowerCase()).not.toContain("<script");
    expect(body).toContain('lang="vi"');
    expect(body).toContain("Đăng nhập");
    await expect(cb.result).resolves.toEqual({ code: "SECRETCODE" });
    expect(await canConnect(port)).toBe(false);
  });

  it("answers a wrong state with 400 without echoing values and keeps listening", async () => {
    const cb = await startLoopbackCallback({ expectedState: "good" });
    try {
      const res = await fetch(`${cb.redirectUri}?code=abc123&state=EVILSTATE`);
      const body = await res.text();
      expect(res.status).toBe(400);
      expect(body).not.toContain("abc123");
      expect(body).not.toContain("EVILSTATE");
      const ok = await fetch(`${cb.redirectUri}?code=real&state=good`);
      expect(ok.status).toBe(200);
      await expect(cb.result).resolves.toEqual({ code: "real" });
      expect(await canConnect(portOf(cb.redirectUri))).toBe(false);
    } finally {
      cb.cancel();
    }
  });

  it("rejects AUTH_DENIED on error param", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    await fetch(`${cb.redirectUri}?error=access_denied&state=st`);
    await expect(cb.result).rejects.toMatchObject({ code: "AUTH_DENIED" });
    expect(await canConnect(portOf(cb.redirectUri))).toBe(false);
  });

  it("checks state before accepting an authorization error", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    try {
      expect((await fetch(`${cb.redirectUri}?error=access_denied&state=wrong`)).status).toBe(400);
      await fetch(`${cb.redirectUri}?error=access_denied&state=st`);
      await expect(cb.result).rejects.toMatchObject({ code: "AUTH_DENIED" });
    } finally {
      cb.cancel();
    }
  });

  it("returns 400 for a malformed URL without crashing or consuming the callback", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    try {
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          const req = request(
            {
              hostname: "127.0.0.1",
              port: portOf(cb.redirectUri),
              path: "//[",
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on("error", reject);
          req.end();
        },
      );
      expect(status).toBe(400);
      await fetch(`${cb.redirectUri}?code=c&state=st`);
      await expect(cb.result).resolves.toEqual({ code: "c" });
    } finally {
      cb.cancel();
    }
  });

  it(
    "closes unfinished connections after a matching-state callback",
    async () => {
      const cb = await startLoopbackCallback({ expectedState: "st" });
      const socket = connect(portOf(cb.redirectUri), "127.0.0.1");
      const socketErrors: Error[] = [];
      socket.on("error", (error) => socketErrors.push(error));
      try {
        await once(socket, "connect");
        socket.write("GET /other HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        const res = await fetch(`${cb.redirectUri}?code=c&state=st`);
        expect(await res.text()).toContain("</html>");
        await expect(cb.result).resolves.toEqual({ code: "c" });
        await expect.poll(() => socket.destroyed).toBe(true);
        for (const error of socketErrors) {
          expect(error).toMatchObject({ code: "ECONNRESET" });
        }
      } finally {
        socket.destroy();
        cb.cancel();
      }
    },
  );

  it("rejects a missing code and closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    expect((await fetch(`${cb.redirectUri}?state=st`)).status).toBe(400);
    await expect(cb.result).rejects.toMatchObject({ code: "INVALID_CALLBACK" });
    expect(await canConnect(portOf(cb.redirectUri))).toBe(false);
  });

  it("returns 405 for POST without consuming the callback", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    expect(
      (await fetch(`${cb.redirectUri}?code=c&state=st`, { method: "POST" }))
        .status,
    ).toBe(405);
    await fetch(`${cb.redirectUri}?code=c&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "c" });
  });

  it("returns 404 on other paths without consuming the one shot", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    const other = new URL(cb.redirectUri);
    other.pathname = "/other";
    expect((await fetch(`${other}?code=c&state=st`)).status).toBe(404);
    await fetch(`${cb.redirectUri}?code=c&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "c" });
  });

  it("supports a custom path", async () => {
    const cb = await startLoopbackCallback({
      expectedState: "st",
      path: "/auth/cb",
    });
    expect(new URL(cb.redirectUri).pathname).toBe("/auth/cb");
    await fetch(`${cb.redirectUri}?code=c&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "c" });
  });

  it.each([undefined, 20])(
    "rejects AUTH_TIMEOUT on TTL expiry (%s) and closes",
    async (ttlMs) => {
      const timer = manualClock();
      const cb = await startLoopbackCallback({
        expectedState: "st",
        ttlMs,
        clock: timer.clock,
      });
      const port = portOf(cb.redirectUri);
      expect(timer.delay).toBe(ttlMs ?? 120_000);
      timer.fire();
      await expect(cb.result).rejects.toMatchObject({ code: "AUTH_TIMEOUT" });
      expect(await canConnect(port)).toBe(false);
    },
  );

  it("rejects AUTH_CANCELLED on cancel() and closes", async () => {
    const cb = await startLoopbackCallback({ expectedState: "st" });
    const port = portOf(cb.redirectUri);
    cb.cancel();
    await expect(cb.result).rejects.toMatchObject({ code: "AUTH_CANCELLED" });
    expect(await canConnect(port)).toBe(false);
  });

  it("still expires at the original TTL after wrong-state requests", async () => {
    const { clock, fire } = manualClock();
    let schedules = 0;
    const cb = await startLoopbackCallback({
      expectedState: "st",
      clock: {
        ...clock,
        setTimeout: (fn, ms) => {
          schedules += 1;
          return clock.setTimeout(fn, ms);
        },
      },
    });
    try {
      for (const state of ["wrong", "also-wrong"]) {
        expect((await fetch(`${cb.redirectUri}?code=c&state=${state}`)).status).toBe(400);
      }
      expect(schedules).toBe(1);
      fire();
      await expect(cb.result).rejects.toMatchObject({ code: "AUTH_TIMEOUT" });
      expect(await canConnect(portOf(cb.redirectUri))).toBe(false);
    } finally {
      cb.cancel();
    }
  });

  it.each(["timeout", "cancel"])(
    "drops unfinished connections on %s",
    async (reason) => {
      const { clock, fire } = manualClock();
      const cb = await startLoopbackCallback({ expectedState: "st", clock });
      const socket = connect(portOf(cb.redirectUri), "127.0.0.1");
      const socketErrors: Error[] = [];
      socket.on("error", (error) => socketErrors.push(error));
      try {
        await once(socket, "connect");
        socket.write("GET /callback HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        if (reason === "timeout") fire();
        else cb.cancel();
        await expect(cb.result).rejects.toMatchObject({
          code: reason === "timeout" ? "AUTH_TIMEOUT" : "AUTH_CANCELLED",
        });
        await expect.poll(() => socket.destroyed).toBe(true);
        for (const error of socketErrors) {
          expect(error).toMatchObject({ code: "ECONNRESET" });
        }
      } finally {
        socket.destroy();
        cb.cancel();
      }
    },
  );

  it("keeps the first result when cancelled repeatedly after completion", async () => {
    const { clock, fire } = manualClock();
    const cb = await startLoopbackCallback({ expectedState: "st", clock });
    const response = fetch(`${cb.redirectUri}?code=first&state=st`);
    await expect(cb.result).resolves.toEqual({ code: "first" });
    cb.cancel();
    cb.cancel();
    fire();
    expect(await (await response).text()).toContain("</html>");
    await expect(cb.result).resolves.toEqual({ code: "first" });
  });
});
