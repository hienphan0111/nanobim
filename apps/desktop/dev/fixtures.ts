import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type MockProject = BridgeResult<"shared.listProjects">["items"][number];
export type MockIssue = BridgeResult<"shared.listIssues">["items"][number];
export type MockNotification = BridgeResult<"shared.getNotifications">["items"][number];

/** Fixed so "Việc của tôi" works on every run. */
export const MOCK_USER_ID = "00000000-0000-4000-8000-00000000a001";
export const MOCK_SESSION_ID = "00000000-0000-4000-8000-00000000b001";

export const ISSUE_STATUSES = ["OPEN", "TRIAGED", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "CLOSED", "REOPENED"] as const;
export const ISSUE_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

/** Issue row as served plus the hidden fields the server filters on. */
export interface MockIssueRecord {
  issue: MockIssue;
  severity: (typeof ISSUE_SEVERITIES)[number];
  discipline: string;
  overdue: boolean;
}

export interface MockProjectRecord {
  project: MockProject;
  discipline: string;
  member: boolean;
}

export interface Fixtures {
  projects: readonly MockProjectRecord[];
  issuesByProject: ReadonlyMap<string, readonly MockIssueRecord[]>;
  notifications: readonly MockNotification[];
}

const PROJECT_COUNT = 120;
const NOTIFICATION_COUNT = 30;
const DISCIPLINES = ["ARCH", "STRUCT", "MEP", "CIVIL"] as const;
const PHASES = ["Concept", "Schematic", "Detailed", "Construction"] as const;
const ZONES = ["Asia/Ho_Chi_Minh", "Asia/Bangkok", "UTC"] as const;
const NOTIFICATION_TYPES = ["ISSUE_ASSIGNED", "ISSUE_COMMENTED", "ISSUE_TRANSITIONED", "ISSUE_OVERDUE"] as const;
const BASE_TIME = Date.UTC(2026, 0, 1, 8, 0, 0);

/** mulberry32: small seeded PRNG so the data is identical on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic version-4-shaped UUID from a namespace byte and an index. */
function uuid(kind: number, a: number, b = 0): string {
  const hex = (n: number, len: number) => n.toString(16).padStart(len, "0");
  return `${hex(kind, 8)}-${hex(a, 4)}-4${hex(b >>> 8, 3)}-8${hex(b & 0xff, 3)}-${hex(a * 7919 + b, 12)}`;
}

const iso = (offsetMinutes: number): string => new Date(BASE_TIME + offsetMinutes * 60_000).toISOString();

export function createFixtures(seed = 143): Fixtures {
  const rand = prng(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

  const projects: MockProjectRecord[] = [];
  const issuesByProject = new Map<string, readonly MockIssueRecord[]>();
  for (let i = 0; i < PROJECT_COUNT; i += 1) {
    const id = uuid(0x1000, i);
    const phase = pick(PHASES);
    projects.push({
      project: {
        id,
        code: `PRJ-${String(i + 1).padStart(3, "0")}`,
        name: `Công trình mẫu ${i + 1}`,
        ownerId: uuid(0x2000, i % 7),
        mode: i % 3 === 0 ? "MODEL_FROM_DESIGN" : "DESIGN",
        phase,
        timezone: pick(ZONES),
        archived: i % 9 === 8,
        revision: 1 + (i % 4),
      },
      discipline: pick(DISCIPLINES),
      member: i % 2 === 0,
    });

    const count = Math.floor(rand() * 81);
    const issues: MockIssueRecord[] = [];
    for (let k = 0; k < count; k += 1) {
      const status = pick(ISSUE_STATUSES);
      const mine = rand() < 0.3;
      const kind = pick(["MODEL", "DOCUMENT", "GENERAL"] as const);
      issues.push({
        issue: {
          id: uuid(0x3000 + i, k),
          projectId: id,
          revision: 1 + Math.floor(rand() * 5),
          status,
          title: `Vấn đề mẫu ${i + 1}-${k + 1}`,
          assigneeId: mine ? MOCK_USER_ID : uuid(0x2000, Math.floor(rand() * 7)),
          source: kind === "DOCUMENT" ? { kind, documentRevisionId: uuid(0x4000, i, k), pageIndex: 1 + (k % 12) } : { kind },
          createdAt: iso(-(k * 360 + i)),
        },
        severity: pick(ISSUE_SEVERITIES),
        discipline: pick(DISCIPLINES),
        overdue: status !== "CLOSED" && rand() < 0.25,
      });
    }
    issuesByProject.set(id, issues);
  }

  const notifications: MockNotification[] = [];
  for (let n = 0; n < NOTIFICATION_COUNT; n += 1) {
    const projectIndex = Math.floor(rand() * PROJECT_COUNT);
    const projectId = projects[projectIndex]!.project.id;
    const issue = issuesByProject.get(projectId)?.[0]?.issue;
    notifications.push({
      id: uuid(0x5000, n),
      eventId: uuid(0x6000, n),
      recipientId: MOCK_USER_ID,
      projectId,
      ...(issue ? { issueId: issue.id } : {}),
      type: pick(NOTIFICATION_TYPES),
      createdAt: iso(-n * 45),
      readAt: n % 3 === 2 ? iso(-n * 45 + 20) : null,
    });
  }

  return { projects, issuesByProject, notifications };
}
