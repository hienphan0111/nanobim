import { decideClose } from "@mach-bim/desktop-policy";
import type { CloseInput } from "@mach-bim/desktop-policy";

type UserChoice = NonNullable<CloseInput["userChoice"]>;

export interface UnloadEvent {
  preventDefault(): void;
}

export interface CloseContents {
  on(name: "will-prevent-unload", listener: (event: UnloadEvent) => void): unknown;
}

export interface CloseDialog {
  /** Returns the index of the clicked button. */
  showMessageBoxSync(
    win: unknown,
    options: { type: "question"; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number },
  ): number;
}

export interface CloseLifecycleDeps {
  dialog: CloseDialog;
  openWindowCount: () => number;
}

const BUTTONS = ["Save", "Discard", "Cancel"] as const;
const CHOICES: readonly UserChoice[] = ["save", "discard", "cancel"];

export interface CloseLifecycle {
  /** Guards a window: its dirty renderer's beforeunload goes through the prompt. */
  attach(contents: CloseContents, win: unknown): void;
  /** Call from `before-quit`. */
  markQuitting(): void;
  /** Call from `window-all-closed`; true when the app should quit. */
  shouldQuitWhenAllClosed(): boolean;
}

export function createCloseLifecycle(deps: CloseLifecycleDeps): CloseLifecycle {
  let kind: CloseInput["kind"] = "close-window";
  const open = new WeakSet<object>();

  return {
    attach(contents, win) {
      contents.on("will-prevent-unload", (event) => {
        const key = win as object;
        // Only one dialog per window: a concurrent request is cancelled (window stays open).
        if (open.has(key)) return;
        open.add(key);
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
            message: "You have unsaved drafts.",
            detail: "Discard them and close, or go back to the window to save.",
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
          open.delete(key);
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
