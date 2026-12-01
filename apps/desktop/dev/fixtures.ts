import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type MockProject = BridgeResult<"shared.listProjects">["items"][number];
export type MockIssue = BridgeResult<"shared.listIssues">["items"][number];
export type MockNotification = BridgeResult<"shared.getNotifications">["items"][number];
export type MockAuditEvent = BridgeResult<"shared.readAudit">["items"][number];
export type MockFamily = BridgeResult<"shared.listFamilies">["items"][number];
export type MockDocument = BridgeResult<"shared.listDocuments">["items"][number];
export type MockModel = BridgeResult<"shared.listModels">["items"][number];
export type MockReference = BridgeResult<"shared.listReferences">["items"][number];
export type MockBasisVersion = BridgeResult<"shared.listBasisVersions">["items"][number];
export type MockDevice = BridgeResult<"shared.listDevices">["items"][number];

/** Fixed so "Việc của tôi" works on every run. */
export const MOCK_USER_ID = "00000000-0000-4000-8000-00000000a001";
export type MockUserKey = "A" | "B" | "C" | "V";
export interface MockUser {
  key: MockUserKey;
  id: string;
  displayName: string;
  roles: MockMember["roles"];
}
/** The four switchable mock users: A manages and reviews (the sole project manager, so the last-manager rule applies to A), B and C are engineers, V only reads. */
export const MOCK_USERS: readonly MockUser[] = [
  { key: "A", id: MOCK_USER_ID, displayName: "An (Reviewer)", roles: ["PROJECT_MANAGER", "REVIEWER"] },
  { key: "B", id: "00000000-0000-4000-8000-00000000a002", displayName: "Bình (Kỹ sư)", roles: ["ENGINEER"] },
  { key: "C", id: "00000000-0000-4000-8000-00000000a003", displayName: "Chi (Kỹ sư)", roles: ["ENGINEER"] },
  { key: "V", id: "00000000-0000-4000-8000-00000000a004", displayName: "Việt (Chỉ xem)", roles: ["VIEWER"] },
];
export const MOCK_USER_B_ID = MOCK_USERS[1]!.id;
export const MOCK_USER_C_ID = MOCK_USERS[2]!.id;
export const MOCK_USER_V_ID = MOCK_USERS[3]!.id;

export const MOCK_SETTINGS_SCOPE_IDS = {
  user: "00000000-0000-4000-8000-00000000c001",
  tenant: "00000000-0000-4000-8000-00000000c002",
} as const;
export const MOCK_SESSION_ID = "00000000-0000-4000-8000-00000000b001";

export const ISSUE_STATUSES = ["OPEN", "TRIAGED", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "CLOSED", "REOPENED"] as const;
export const ISSUE_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

/** Issue row as served plus the hidden fields the server filters on. */
export interface MockIssueRecord {
  issue: MockIssue;
  discipline: string;
  /** Mock-only fingerprint of the finding the issue was created from; never returned. */
  findingFingerprint?: string;
}

export interface MockProjectRecord {
  project: MockProject;
  discipline: string;
  member: boolean;
}

export type MockMember = BridgeResult<"shared.listMembers">["items"][number];

/** Member row as served plus the open work the server would count on removal. */
export interface MockMemberRecord {
  member: MockMember;
  openIssueCount: number;
  pendingApprovalCount: number;
}

export interface Fixtures {
  projects: readonly MockProjectRecord[];
  /** Roster per project, ordered by userId. */
  membersByProject: ReadonlyMap<string, readonly MockMemberRecord[]>;
  issuesByProject: ReadonlyMap<string, readonly MockIssueRecord[]>;
  notifications: readonly MockNotification[];
  /** Newest first. */
  auditByProject: ReadonlyMap<string, readonly MockAuditEvent[]>;
  families: readonly MockFamily[];
  documentsByProject: ReadonlyMap<string, readonly MockDocument[]>;
  devices: readonly MockDevice[];
  modelsByProject: ReadonlyMap<string, readonly MockModel[]>;
  referencesByProject: ReadonlyMap<string, readonly MockReference[]>;
  /** Basis history per project, ascending by sequence. */
  basisByProject: ReadonlyMap<string, readonly MockBasisVersion[]>;
  /** The initial (sequence 1) config version per project. */
  configByProject: ReadonlyMap<string, MockConfigVersion>;
}

export type MockConfigValue = string | number | boolean | null;
export interface MockConfigVersion {
  id: string;
  projectId: string;
  sequence: number;
  effectiveHash: string;
  state: "APPROVED";
  values: { key: string; value: MockConfigValue; origin: "TENANT_DEFAULT" | "PROJECT_OVERRIDE" }[];
}

/** The four known config keys with their tenant defaults, sorted by key. */
export const CONFIG_DEFAULTS: Readonly<Record<string, MockConfigValue>> = {
  "rounding.area.decimals": 2,
  "rounding.length.decimals": 0,
  "rounding.mode": "HALF_UP",
  "rounding.volume.decimals": 3,
};

/** Resolves overrides against the defaults: one entry per known key, sorted by key. */
export function resolveConfig(overrides: ReadonlyMap<string, MockConfigValue>): MockConfigVersion["values"] {
  return Object.keys(CONFIG_DEFAULTS)
    .sort()
    .map((key) => {
      const override = overrides.get(key);
      return override === undefined
        ? { key, value: CONFIG_DEFAULTS[key]!, origin: "TENANT_DEFAULT" as const }
        : { key, value: override, origin: "PROJECT_OVERRIDE" as const };
    });
}

/** Stable 64-hex digest of the sorted effective values (FNV-1a over eight seeds). Not the server's canonical form. */
export function mockEffectiveHash(values: MockConfigVersion["values"]): string {
  // Origin is part of the effective config: an explicit default is still a project override.
  const text = JSON.stringify([...values].sort((a, b) => (a.key < b.key ? -1 : 1)).map((v) => [v.key, v.value, v.origin]));
  let out = "";
  for (let seed = 0; seed < 8; seed += 1) {
    let h = (0x811c9dc5 ^ Math.imul(seed + 1, 0x9e3779b1)) >>> 0;
    for (let c = 0; c < text.length; c += 1) h = Math.imul(h ^ text.charCodeAt(c), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

const PROJECT_COUNT = 120;
const NOTIFICATION_COUNT = 30;
const AUDIT_PER_PROJECT = 150;
const FAMILY_COUNT = 90;
const MAX_DOCUMENTS = 40;
const AUDIT_ACTIONS = ["issue.create", "issue.transition", "issue.comment", "document.upload", "member.add"] as const;
const AUDIT_OUTCOMES = ["SUCCESS", "SUCCESS", "SUCCESS", "DENIED", "FAILED"] as const;
const FAMILY_CATEGORIES = ["Doors", "Windows", "Walls", "Pipes", "Ducts", "Columns"] as const;
const FAMILY_QA = ["PENDING", "APPROVED", "REJECTED"] as const;
const DOCUMENT_KINDS = ["DRAWING", "PDF", "STATIC_REPORT", "CALCULATION_REPORT"] as const;
/** Mock-only: the document kinds that are PDFs and so have a page manifest. */
export const PDF_DOCUMENT_KINDS: readonly string[] = ["PDF", "STATIC_REPORT", "CALCULATION_REPORT"];
/** Mock-only: the first document of the first project is a PDF this long, to exercise "show more". */
export const MOCK_LARGE_PDF_PAGES = 240;
const DOCUMENT_STATES = ["PROCESSING", "READY", "REJECTED"] as const;
const DEVICE_STATUSES = ["ACTIVE", "EXPIRED", "REVOKED"] as const;
const MODEL_STATES = ["UNBOUND", "CLOSED", "MATCHED", "MISMATCH", "AMBIGUOUS", "STALE"] as const;
const MODEL_IDENTITY_KINDS = ["STANDALONE", "CENTRAL", "CLOUD", "SESSION_ONLY"] as const;
const REFERENCE_STATES = ["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE", "SUPERSEDED", "ARCHIVED"] as const;
const REFERENCE_CATEGORIES = ["standard", "bim", "guide", "other"] as const;
const DISCIPLINES = ["ARCH", "STRUCT", "MEP", "CIVIL"] as const;
const PHASES = ["Concept", "Schematic", "Detailed", "Construction"] as const;
const ZONES = ["Asia/Ho_Chi_Minh", "Asia/Bangkok", "UTC"] as const;
const NOTIFICATION_TYPES = ["issue.assigned", "issue.commented", "issue.submitted", "issue.closed", "issue.reopened"] as const;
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

/** Past dates are overdue unless CLOSED; the 2099 ones never are; the rest have no deadline. */
const dueDateFor = (roll: number): string | null => {
  if (roll < 0.25) return "2026-01-15";
  if (roll < 0.6) return "2099-12-31";
  return null;
};
const iso = (offsetMinutes: number): string => new Date(BASE_TIME + offsetMinutes * 60_000).toISOString();

/** The fake local Revit session and the server rows seeded around it, so capture, "Mở trong Revit" and finding -> issue work in the dev mock. */
const SEED = (n: number): string => `00000000-0000-4000-8000-${(0xe0000000 + n).toString(16).padStart(12, "0")}`;
export const MOCK_REVIT = {
  /** The first fixture project, where the seeded rows live. */
  projectId: uuid(0x1000, 0),
  deviceId: SEED(1),
  context: { bindingId: SEED(2), sessionId: SEED(3), documentKey: "cong-trinh-mau.rvt", epoch: 1, revitBuild: "2025" },
  viewUniqueId: "mock-view-3d",
  elementUniqueId: "mock-element-0001",
  viewpointId: SEED(4),
  imageRevisionId: SEED(5),
  snapshotId: SEED(6),
  runId: SEED(7),
  findingId: SEED(8),
  issueId: SEED(9),
} as const;
/** A decodable 1x1 PNG, bundled so a mock capture can paint. */
export const MOCK_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
export const MOCK_PNG_SHA256 = "b26679c9006f519b516401e0a0d2351bac2d3377ca99d83ad56135e1c4f9970d";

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
        settingsScopeId: uuid(0x20000, i),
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
      const dueRoll = rand();
      issues.push({
        issue: {
          id: uuid(0x3000 + i, k),
          projectId: id,
          revision: 1 + Math.floor(rand() * 5),
          code: `ISS-${k + 1}`,
          allowedActions: [],
          attachmentRevisionIds: [],
          status,
          title: `Vấn đề mẫu ${i + 1}-${k + 1}`,
          assigneeId: mine ? MOCK_USER_ID : uuid(0x2000, Math.floor(rand() * 7)),
          source: kind === "DOCUMENT" ? { kind, documentRevisionId: uuid(0x4000, i, k), pageIndex: 1 + (k % 12) } : { kind },
          createdAt: iso(-(k * 360 + i)),
          description: `Mô tả vấn đề mẫu ${i + 1}-${k + 1}`,
          severity: pick(ISSUE_SEVERITIES),
          dueDate: dueDateFor(dueRoll),
          createdBy: rand() < 0.4 ? MOCK_USER_ID : uuid(0x2000, Math.floor(rand() * 7)),
          updatedAt: iso(-(k * 360 + i) + 30),
          findingId: null,
        },
        discipline: pick(DISCIPLINES),
      });
    }
    if (i === 0) {
      // Newest first: the seeded MODEL issue backed by the seeded viewpoint.
      issues.unshift({
        issue: {
          id: MOCK_REVIT.issueId,
          projectId: id,
          revision: 1,
          code: `ISS-${count + 1}`,
          allowedActions: [],
          attachmentRevisionIds: [],
          status: "OPEN",
          title: "Lệch cao độ dầm tại trục B (mẫu Revit)",
          assigneeId: MOCK_USERS[1]!.id,
          source: { kind: "MODEL", bindingId: MOCK_REVIT.context.bindingId },
          viewpointId: MOCK_REVIT.viewpointId,
          createdAt: iso(10),
          description: "Vấn đề mẫu có ảnh chụp từ Revit để thử \"Mở trong Revit\".",
          severity: "MEDIUM",
          dueDate: null,
          createdBy: MOCK_USER_ID,
          updatedAt: iso(10),
          findingId: null,
        },
        discipline: "ARCH",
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
      ...(issue ? { issueId: issue.id, issueCode: issue.code, issueTitle: issue.title } : {}),
      type: pick(NOTIFICATION_TYPES),
      createdAt: iso(-n * 45),
      readAt: n % 3 === 2 ? iso(-n * 45 + 20) : null,
    });
  }

  // Separate generators keep the project/issue/notification data above unchanged.
  const extra = prng(seed + 1);
  const choose = <T,>(list: readonly T[]): T => list[Math.floor(extra() * list.length)]!;

  const auditByProject = new Map<string, readonly MockAuditEvent[]>();
  const documentsByProject = new Map<string, readonly MockDocument[]>();
  projects.forEach(({ project }, i) => {
    const events: MockAuditEvent[] = [];
    for (let k = 0; k < AUDIT_PER_PROJECT; k += 1) {
      events.push({
        id: uuid(0x7000 + i, k),
        projectId: project.id,
        actorId: uuid(0x2000, Math.floor(extra() * 7)),
        action: choose(AUDIT_ACTIONS),
        entityId: uuid(0x3000 + i, Math.floor(extra() * 40)),
        entityRevision: 1 + Math.floor(extra() * 5),
        outcome: choose(AUDIT_OUTCOMES),
        correlationId: uuid(0x8000 + i, k),
        occurredAt: iso(-(k * 17 + i)),
      });
    }
    auditByProject.set(project.id, events);

    const docs: MockDocument[] = [];
    const docCount = Math.max(1, Math.floor(extra() * (MAX_DOCUMENTS + 1)));
    for (let k = 0; k < docCount; k += 1) {
      const kind = choose(DOCUMENT_KINDS);
      docs.push({
        id: uuid(0x9000 + i, k),
        projectId: project.id,
        code: `DOC-${String(i + 1).padStart(3, "0")}-${String(k + 1).padStart(2, "0")}`,
        name: `Tài liệu mẫu ${i + 1}-${k + 1}`,
        kind,
        sourceRevisionId: uuid(0xa000 + i, k),
        currentRevisionId: uuid(0xa100 + i, k),
        calcRunId: kind === "CALCULATION_REPORT" ? uuid(0xb000 + i, k) : null,
        ...(extra() < 0.7 ? { pageCount: 1 + Math.floor(extra() * 60) } : {}),
        ownerId: uuid(0x2000, k % 7),
        revision: 1 + Math.floor(extra() * 4),
        // Keep the random stream; the first document is always READY so the create form has a source.
        state: ((state) => (k === 0 ? "READY" : state))(choose(DOCUMENT_STATES)),
      });
    }
    const first = docs[0];
    if (i === 0 && first) docs[0] = { ...first, kind: "PDF", pageCount: MOCK_LARGE_PDF_PAGES, state: "READY" };
    documentsByProject.set(project.id, docs);
  });

  const families: MockFamily[] = [];
  for (let f = 0; f < FAMILY_COUNT; f += 1) {
    const typeCount = 1 + Math.floor(extra() * 6);
    families.push({
      id: uuid(0xc000, f),
      revisionId: uuid(0xd000, f),
      catalogId: uuid(0xe000, f % 5),
      name: `Họ mẫu ${f + 1}`,
      category: choose(FAMILY_CATEGORIES),
      types: Array.from({ length: typeCount }, (_, t) => ({ id: uuid(0xf000 + f, t), name: `Loại ${f + 1}.${t + 1}` })),
      qaState: choose(FAMILY_QA),
      revitMajor: 2023 + (f % 3),
    });
  }

  const devices: MockDevice[] = DEVICE_STATUSES.map((status, d) => ({
    deviceId: uuid(0x10000, d),
    userId: MOCK_USER_ID,
    tenantId: uuid(0x11000, 0),
    status,
    lastSeen: iso(-(d * 1440 + 5)),
    hostname: `may-mau-${d + 1}`,
    osBuild: `10.0.${22000 + d}`,
    agentBuildHash: uuid(0x12000, d).replaceAll("-", "").repeat(2),
  }));

  // Deterministic (no PRNG) so every project covers every state and the earlier data is unchanged.
  const modelsByProject = new Map<string, readonly MockModel[]>();
  const referencesByProject = new Map<string, readonly MockReference[]>();
  projects.forEach(({ project }, i) => {
    const models: MockModel[] = Array.from({ length: MODEL_STATES.length + (i % 5) * 15 }, (_, k) => ({
      id: uuid(0x13000 + i, k),
      projectId: project.id,
      documentKey: `mau-${i + 1}-${k + 1}.rvt`,
      identityKind: MODEL_IDENTITY_KINDS[k % MODEL_IDENTITY_KINDS.length]!,
      ...(k % 2 === 0 ? { lineageId: uuid(0x14000 + i, k) } : {}),
      displayName: `Mô hình mẫu ${i + 1}-${k + 1}`,
      state: MODEL_STATES[k % MODEL_STATES.length]!,
      revision: 1 + (k % 4),
    }));
    modelsByProject.set(project.id, models);

    const references: MockReference[] = Array.from({ length: REFERENCE_STATES.length + (i % 5) * 14 }, (_, k) => ({
      id: uuid(0x15000 + i, k),
      projectId: project.id,
      sourceRevisionId: REFERENCE_STATES[k % REFERENCE_STATES.length] === "IN_REVIEW"
        ? documentsByProject.get(project.id)![0]!.sourceRevisionId
        : uuid(0x16000 + i, k),
      // The IN_REVIEW row (k = 1) revises the APPROVED_ACTIVE one (k = 2): same code.
      code: `REF-${String(i + 1).padStart(3, "0")}-${String((k === 1 ? 2 : k) + 1).padStart(2, "0")}`,
      title: `Tài liệu tham chiếu mẫu ${i + 1}-${k + 1}`,
      category: REFERENCE_CATEGORIES[k % REFERENCE_CATEGORIES.length]!,
      ...(k % 3 === 0 ? { discipline: DISCIPLINES[k % DISCIPLINES.length]! } : {}),
      ownerId: uuid(0x2000, k % 7),
      ...(k % 2 === 0 ? { effectiveDate: iso(-k * 1440).slice(0, 10) } : {}),
      state: REFERENCE_STATES[k % REFERENCE_STATES.length]!,
      revision: 1 + (k % 4),
      etag: `"ref-${i}-${k}-v${1 + (k % 4)}"`,
    }));
    referencesByProject.set(project.id, references);
  });

  // Deterministic: every third project overrides the area precision, every fifth the rounding mode.
  const configByProject = new Map<string, MockConfigVersion>();
  projects.forEach(({ project }, i) => {
    const overrides = new Map<string, MockConfigValue>();
    if (i % 3 === 0) overrides.set("rounding.area.decimals", 3);
    if (i % 5 === 0) overrides.set("rounding.mode", "HALF_EVEN");
    if (overrides.size === 0) overrides.set("rounding.length.decimals", 1);
    const values = resolveConfig(overrides);
    configByProject.set(project.id, {
      id: uuid(0x17000, i),
      projectId: project.id,
      sequence: 1,
      effectiveHash: mockEffectiveHash(values),
      state: "APPROVED",
      values,
    });
  });

  // Per project: the active basis (another user), then one in review by the mock user and one by another user.
  // All cite the project's third reference, which is APPROVED_ACTIVE.
  const basisByProject = new Map<string, readonly MockBasisVersion[]>();
  projects.forEach(({ project }, i) => {
    const sourceRevisionIds: [string, ...string[]] = [uuid(0x16000 + i, 2)];
    const states = ["APPROVED_ACTIVE", "IN_REVIEW", "IN_REVIEW"] as const;
    const creators = [uuid(0x2000, 1), MOCK_USER_ID, uuid(0x2000, 2)];
    basisByProject.set(
      project.id,
      states.map((state, k) => {
        const id = uuid(0x18000 + i, k);
        return {
          id,
          projectId: project.id,
          sequence: k + 1,
          state,
          sourceRevisionIds,
          assumptions: k === 1 ? null : `Giả định mẫu ${k + 1}`,
          effectiveDate: iso(-(3 - k) * 1440).slice(0, 10),
          createdBy: creators[k]!,
          createdAt: iso(-(3 - k) * 1440),
          revision: 1,
          etag: `W/"basis-version-${id}-1"`,
        };
      }),
    );
  });

  // Users A, B, C and V are members; B holds open work so removal needs a handover.
  const membersByProject = new Map<string, readonly MockMemberRecord[]>();
  projects.forEach(({ project }) => {
    const row = (userId: string, roles: MockMember["roles"], displayName: string, openIssueCount = 0, pendingApprovalCount = 0): MockMemberRecord => ({
      member: { userId, roles, active: true, revision: 1, displayName },
      openIssueCount,
      pendingApprovalCount,
    });
    const [a, b, c, v] = MOCK_USERS;
    const rows: MockMemberRecord[] = [
      row(a!.id, a!.roles, a!.displayName),
      row(b!.id, b!.roles, b!.displayName, 3, 1),
      row(c!.id, c!.roles, c!.displayName),
      row(v!.id, v!.roles, v!.displayName),
      row(uuid(0x2000, 2), ["REVIEWER"], "Dũng (Reviewer)"),
    ];
    membersByProject.set(project.id, rows.sort((a, b) => (a.member.userId < b.member.userId ? -1 : 1)));
  });

  return { projects, membersByProject, issuesByProject, notifications, auditByProject, families, documentsByProject, devices, modelsByProject, referencesByProject, basisByProject, configByProject };
}
