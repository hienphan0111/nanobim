import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { desktopMessages } from "../messages.js";

export type DirectoryMember = BridgeResult<"shared.listMembers">["items"][number];
export type MemberDirectoryApi = { shared: Partial<Pick<BridgeApi["shared"], "listMembers">> };
export type DirectoryCapability = "issue.manage" | "member.write";

export const MEMBER_PAGE_SIZE = 100;
/** Bound on the directory: stop following cursors after this many pages. */
export const MAX_MEMBER_PAGES = 50;

/**
 * Role → capabilities, from the canonical table in `02_PRD_vai_tro_va_quyen.md:44`
 * (`member.write`: not for VIEWER) and the `issue.manage` row (Engineer has none).
 * The server stays the authority; this only drives which controls are shown.
 */
export const ROLE_CAPABILITIES: Readonly<Record<string, readonly DirectoryCapability[]>> = {
  PROJECT_MANAGER: ["issue.manage", "member.write"],
  REVIEWER: ["issue.manage", "member.write"],
  ENGINEER: ["member.write"],
  VIEWER: [],
};

export const roleGrants = (roles: readonly string[], capability: DirectoryCapability): boolean =>
  roles.some((r) => Object.hasOwn(ROLE_CAPABILITIES, r) && ROLE_CAPABILITIES[r]!.includes(capability));

export const shortId = (userId: string): string => userId.slice(0, 8);

export interface PersonLabel {
  text: string;
  /** Short id for unknown or unnamed users. */
  title?: string;
}

export interface MemberDirectoryState {
  projectId: string | null;
  members: readonly DirectoryMember[];
  loaded: boolean;
}

/** In-memory member directory for one project at a time; replies for a previous project are dropped. */
export class MemberDirectory {
  private generation = 0;
  private state: MemberDirectoryState = { projectId: null, members: [], loaded: false };
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(private readonly api: MemberDirectoryApi | undefined, private readonly userId: string | null) {}

  getState = (): MemberDirectoryState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** (Re)loads every page for the project; a newer call or a project change discards older replies. */
  async load(projectId: string): Promise<void> {
    const generation = ++this.generation;
    this.set({ projectId, members: [], loaded: false });
    const members: DirectoryMember[] = [];
    let ok = false;
    try {
      const listMembers = this.api?.shared.listMembers;
      if (listMembers !== undefined) {
        let cursor: string | null = null;
        ok = true;
        for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
          const frame = await listMembers({
            path: { projectId },
            query: cursor === null ? { limit: MEMBER_PAGE_SIZE } : { limit: MEMBER_PAGE_SIZE, cursor },
          });
          if (generation !== this.generation) return;
          if ("error" in frame) {
            ok = false;
            break;
          }
          members.push(...frame.result.items);
          cursor = frame.result.nextCursor;
          if (cursor === null) break;
        }
      }
    } catch {
      ok = false;
    }
    if (generation !== this.generation) return;
    // A failed load shows short ids; the next project change retries.
    this.set({ projectId, members: ok ? members : [], loaded: ok });
  }

  private set(state: MemberDirectoryState): void {
    if (this.disposed) return;
    this.state = state;
    for (const l of this.listeners) l();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.listeners.clear();
  }

  private find(userId: string): DirectoryMember | undefined {
    return this.state.members.find((x) => x.userId === userId);
  }

  /** Display label; unknown ids (when the directory loaded) read as having left the project. */
  label(userId: string): PersonLabel {
    const member = this.find(userId);
    if (member === undefined) {
      return this.state.loaded ? { text: desktopMessages.issueList.unknownPerson, title: shortId(userId) } : { text: shortId(userId) };
    }
    const name = member.displayName.trim();
    return name === "" ? { text: shortId(userId), title: shortId(userId) } : { text: name };
  }

  nameOf(userId: string): string {
    return this.label(userId).text;
  }

  /** Active members whose roles grant `member.write`, sorted by name. */
  assignableMembers(): DirectoryMember[] {
    return this.state.members
      .filter((x) => x.active === true && roleGrants(x.roles, "member.write"))
      .sort((a, b) => this.nameOf(a.userId).localeCompare(this.nameOf(b.userId), "vi") || a.userId.localeCompare(b.userId));
  }

  /**
   * A signed-in user absent from the directory (org admin, or the load failed) keeps every control:
   * the server stays the authority.
   */
  currentUserCan(capability: DirectoryCapability): boolean {
    if (this.userId === null || this.disposed) return true;
    const me = this.find(this.userId);
    if (me === undefined) return true;
    return me.active === true && roleGrants(me.roles, capability);
  }
}

/** Directory that never loaded: names fall back to short ids and every control stays available. */
export const EMPTY_DIRECTORY = new MemberDirectory(undefined, null);
