import { decideClose } from "@mach-bim/desktop-policy";
import type { CloseInput } from "@mach-bim/desktop-policy";
import { closeMessages } from "./messages.js";

type UserChoice = NonNullable<CloseInput["userChoice"]>;

export interface UnloadEvent {
  preventDefault(): void;
}

export interface CloseContents {
  on(name: "will-prevent-unload", listener: (event: UnloadEvent) => void): unknown;
}

export interface CloseDialog<Window extends object> {
  /** Returns the index of the clicked button. */
  showMessageBoxSync(
    win: Window,
    options: { type: "question"; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number },
  ): number;
}

export interface CloseLifecycleDeps<Window extends object> {
  dialog: CloseDialog<Window>;
  openWindowCount: () => number;
}

const BUTTONS = [closeMessages.save, closeMessages.discard, closeMessages.cancel] as const;
const CHOICES: readonly UserChoice[] = ["save", "discard", "cancel"];

export interface CloseLifecycle<Window extends object> {
  /** Guards a window: its dirty renderer's beforeunload goes through the prompt. */
  attach(contents: CloseContents, win: Window): void;
  /** Call from `before-quit`. */
  markQuitting(): void;
  /** Call from `window-all-closed`; true when the app should quit. */
  shouldQuitWhenAllClosed(): boolean;
}

export function createCloseLifecycle<Window extends object>(deps: CloseLifecycleDeps<Window>): CloseLifecycle<Window> {
  let kind: CloseInput["kind"] = "close-window";
  const open = new WeakSet<object>();

  return {
    attach(contents, win) {
      contents.on("will-prevent-unload", (event) => {
        // Only one dialog per window: a concurrent request is cancelled (window stays open).
        if (open.has(win)) return;
        open.add(win);
        try {
          const base = {
            kind,
            // The main process cannot see the exact count across the boundary; the event implies at least one.
            dirtyDraftCount: 1,
            backgroundAgentEnabled: false,
            openWindowCount: deps.openWindowCount(),
          };
          if (decideClose(base).action !== "prompt-dirty") return;
          const index = deps.dialog.showMessageBoxSync(win, {
            type: "question",
            message: closeMessages.unsavedDrafts,
            detail: closeMessages.returnToSave,
            buttons: [...BUTTONS],
            defaultId: 0,
            cancelId: 2,
          });
          const picked = CHOICES[index] ?? "cancel";
          // "Save" is not automatic: it returns the user to the window, same as cancel.
          const userChoice: UserChoice = picked === "discard" ? "discard" : "cancel";
          const decision = decideClose({ ...base, userChoice });
          if (decision.action === "proceed") {
            // In Electron, preventDefault() on will-prevent-unload ALLOWS the unload (ignores the page's guard).
            event.preventDefault();
          } else {
            // Not closing: an aborted quit must not leave later window closes classified as quits.
            kind = "close-window";
          }
        } finally {
          open.delete(win);
        }
      });
    },
    markQuitting() {
      kind = "quit-app";
    },
    shouldQuitWhenAllClosed() {
      return decideClose({
        kind: "close-window",
        dirtyDraftCount: 0,
        backgroundAgentEnabled: false,
        openWindowCount: 0,
      }).quitApp;
    },
  };
}
