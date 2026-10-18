import { describe, expect, it, vi } from "vitest";
import { createCloseLifecycle } from "./close-lifecycle.js";
import type { CloseContents, UnloadEvent } from "./close-lifecycle.js";

const SAVE = 0;
const DISCARD = 1;
const CANCEL = 2;

function setup(pick: (fire: () => void) => number, windows = 1) {
  const win = {};
  let handler: ((e: UnloadEvent) => void) | undefined;
  const contents: CloseContents = {
    on: (_name, fn) => {
      handler = fn;
    },
  };
  const showMessageBoxSync = vi.fn((_w: unknown, _o: unknown) => pick(fire));
  const lifecycle = createCloseLifecycle({ dialog: { showMessageBoxSync }, openWindowCount: () => windows });
  lifecycle.attach(contents, win);
  const events: { preventDefault: ReturnType<typeof vi.fn> }[] = [];
  function fire() {
    const event = { preventDefault: vi.fn() };
    events.push(event);
    handler?.(event);
  }
  return { lifecycle, showMessageBoxSync, fire, events };
}

describe("close lifecycle", () => {
  it("discard allows the unload by calling preventDefault (Electron semantics)", () => {
    const t = setup(() => DISCARD);
    t.fire();
    expect(t.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(t.events[0]?.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("cancel keeps the window: no preventDefault", () => {
    const t = setup(() => CANCEL);
    t.fire();
    expect(t.events[0]?.preventDefault).not.toHaveBeenCalled();
  });

  it("save returns to the window like cancel", () => {
    const t = setup(() => SAVE);
    t.fire();
    expect(t.events[0]?.preventDefault).not.toHaveBeenCalled();
  });

  it("a concurrent event while the dialog is open opens no second dialog and stays open", () => {
    const t = setup((fire) => {
      fire();
      return DISCARD;
    });
    t.fire();
    expect(t.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(t.events[1]?.preventDefault).not.toHaveBeenCalled();
    expect(t.events[0]?.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("allows another dialog after the first is dismissed", () => {
    const t = setup(() => CANCEL);
    t.fire();
    t.fire();
    expect(t.showMessageBoxSync).toHaveBeenCalledTimes(2);
  });

  it("quit with dirty state prompts once; discard proceeds, cancel aborts", () => {
    const discard = setup(() => DISCARD);
    discard.lifecycle.markQuitting();
    discard.fire();
    expect(discard.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(discard.events[0]?.preventDefault).toHaveBeenCalled();

    const cancel = setup(() => CANCEL);
    cancel.lifecycle.markQuitting();
    cancel.fire();
    expect(cancel.events[0]?.preventDefault).not.toHaveBeenCalled();
  });

  it("quits when all windows closed", () => {
    expect(setup(() => CANCEL).lifecycle.shouldQuitWhenAllClosed()).toBe(true);
  });
});
