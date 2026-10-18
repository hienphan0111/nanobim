import { afterEach, describe, expect, it, vi } from "vitest";
import * as policy from "@mach-bim/desktop-policy";
import { createCloseLifecycle } from "./close-lifecycle.js";
import type { CloseContents, UnloadEvent } from "./close-lifecycle.js";
import { closeMessages } from "./messages.js";

const SAVE = 0;
const DISCARD = 1;
const CANCEL = 2;

afterEach(() => vi.restoreAllMocks());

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
  return { lifecycle, showMessageBoxSync, fire, events, win };
}

describe("close lifecycle", () => {
  it("discard allows the unload by calling preventDefault (Electron semantics)", () => {
    const t = setup(() => DISCARD);
    t.fire();
    expect(t.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(t.events[0]?.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("uses the Vietnamese catalog and explains that Save returns to the window", () => {
    const t = setup(() => CANCEL);
    t.fire();
    expect(t.showMessageBoxSync).toHaveBeenCalledWith(t.win, {
      type: "question",
      message: closeMessages.unsavedDrafts,
      detail: closeMessages.returnToSave,
      buttons: [closeMessages.save, closeMessages.discard, closeMessages.cancel],
      defaultId: SAVE,
      cancelId: CANCEL,
    });
  });

  it.each([SAVE, CANCEL])("resets quit intent after staying in the window (choice %s)", (choice) => {
    const decide = vi.spyOn(policy, "decideClose");
    const t = setup(() => choice, 2);
    t.lifecycle.markQuitting();
    t.fire();
    expect(decide).toHaveBeenLastCalledWith({
      kind: "quit-app",
      dirtyDraftCount: 1,
      userChoice: "cancel",
      backgroundAgentEnabled: false,
      openWindowCount: 2,
    });
    t.fire();
    expect(decide).toHaveBeenLastCalledWith({
      kind: "close-window",
      dirtyDraftCount: 1,
      userChoice: "cancel",
      backgroundAgentEnabled: false,
      openWindowCount: 2,
    });
  });

  it("keeps the window open for an unrecognized dialog response", () => {
    const t = setup(() => -1);
    t.fire();
    expect(t.events[0]?.preventDefault).not.toHaveBeenCalled();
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
