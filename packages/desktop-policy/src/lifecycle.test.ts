import { describe, expect, it } from "vitest";
import { decideClose, planRelaunch, shouldRegisterAutostart } from "./index.js";

type Kind = "close-window" | "quit-app";
type Choice = "save" | "discard" | "cancel" | undefined;

const kinds: Kind[] = ["close-window", "quit-app"];
const dirtyCounts = [0, 2];
const choices: Choice[] = [undefined, "save", "discard", "cancel"];
const backgrounds = [false, true];

function expected(kind: Kind, dirty: number, choice: Choice, background: boolean, windows: number) {
  if (choice === "cancel") return { action: "cancel", stopAgent: false, quitApp: false };
  if (dirty > 0 && choice === undefined) return { action: "prompt-dirty", stopAgent: false, quitApp: false };
  const quitApp = kind === "quit-app" || (windows <= 1 && !background);
  return { action: "proceed", stopAgent: quitApp && !background, quitApp };
}

describe("decideClose", () => {
  const rows = kinds.flatMap((kind) =>
    dirtyCounts.flatMap((dirty) =>
      choices.flatMap((choice) => backgrounds.flatMap((background) => [1, 3].map((windows) => ({ kind, dirty, choice, background, windows })))),
    ),
  );

  it.each(rows)("kind=$kind dirty=$dirty choice=$choice background=$background windows=$windows", (row) => {
    const result = decideClose({
      kind: row.kind,
      dirtyDraftCount: row.dirty,
      ...(row.choice ? { userChoice: row.choice } : {}),
      backgroundAgentEnabled: row.background,
      openWindowCount: row.windows,
    });
    expect(result).toEqual(expected(row.kind, row.dirty, row.choice, row.background, row.windows));
  });

  it("keeps the app running when the last window closes in background mode", () => {
    expect(
      decideClose({ kind: "close-window", dirtyDraftCount: 0, backgroundAgentEnabled: true, openWindowCount: 1 }),
    ).toEqual({ action: "proceed", stopAgent: false, quitApp: false });
  });

  it("quits and stops the agent when the last window closes without background mode", () => {
    expect(
      decideClose({ kind: "close-window", dirtyDraftCount: 0, backgroundAgentEnabled: false, openWindowCount: 1 }),
    ).toEqual({ action: "proceed", stopAgent: true, quitApp: true });
  });
});

describe("planRelaunch", () => {
  it("never auto-replays mutations", () => {
    const plan = planRelaunch([
      { intentId: "a", method: "wall.create", mutation: true },
      { intentId: "b", method: "wall.list", mutation: false },
    ]);
    expect(plan.autoReplay).toEqual([]);
    expect(plan.needsUserReview).toEqual([{ intentId: "a", method: "wall.create", mutation: true }]);
  });

  it("returns empty plans for no intents", () => {
    expect(planRelaunch([])).toEqual({ autoReplay: [], needsUserReview: [] });
  });
});

describe("shouldRegisterAutostart", () => {
  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [true, true, true],
  ])("backgroundAgent=%s autostartConsent=%s -> %s", (backgroundAgent, autostartConsent, want) => {
    expect(shouldRegisterAutostart({ backgroundAgent, autostartConsent })).toBe(want);
  });
});
