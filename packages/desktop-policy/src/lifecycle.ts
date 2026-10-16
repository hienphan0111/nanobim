export interface CloseInput {
  kind: "close-window" | "quit-app";
  dirtyDraftCount: number;
  userChoice?: "save" | "discard" | "cancel";
  backgroundAgentEnabled: boolean;
  openWindowCount: number;
}

export interface CloseDecision {
  action: "prompt-dirty" | "cancel" | "proceed";
  stopAgent: boolean;
  quitApp: boolean;
}

const NOTHING_CLOSES = { stopAgent: false, quitApp: false } as const;

export function decideClose(input: CloseInput): CloseDecision {
  if (input.userChoice === "cancel") return { action: "cancel", ...NOTHING_CLOSES };
  if (input.dirtyDraftCount > 0 && input.userChoice === undefined) {
    return { action: "prompt-dirty", ...NOTHING_CLOSES };
  }
  const closesLastWindow = input.kind === "close-window" && input.openWindowCount <= 1;
  const quitApp = input.kind === "quit-app" || (closesLastWindow && !input.backgroundAgentEnabled);
  return { action: "proceed", stopAgent: quitApp && !input.backgroundAgentEnabled, quitApp };
}

export interface PendingIntent {
  intentId: string;
  method: string;
  mutation: boolean;
}

export interface RelaunchPlan {
  autoReplay: never[];
  needsUserReview: PendingIntent[];
}

/** Mutations are never replayed automatically; reads carry no side effects and are simply re-fetched. */
export function planRelaunch(pendingIntents: readonly PendingIntent[]): RelaunchPlan {
  return { autoReplay: [], needsUserReview: pendingIntents.filter((intent) => intent.mutation) };
}

export interface AutostartSettings {
  backgroundAgent: boolean;
  autostartConsent: boolean;
}

export function shouldRegisterAutostart(settings: AutostartSettings): boolean {
  return settings.backgroundAgent && settings.autostartConsent;
}
