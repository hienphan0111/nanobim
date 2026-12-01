// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueEvidenceController, IssueTimelineController, type IssueActivityEntry } from "./issue-timeline-controller.js";
import { IssueTimeline, activitySentence } from "./issue-timeline.js";
import { issueTimelineMessages as m } from "./issue-timeline-messages.js";
import { desktopMessages } from "../messages.js";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const entry = (n: number, over: Partial<IssueActivityEntry> = {}): IssueActivityEntry => ({
  id: `e${n}`, issueId: "i", at: `2026-12-01T00:00:0${n}Z`, actorId: "u1", kind: "COMMENTED", note: "",
  fromStatus: null, toStatus: null, previousAssigneeId: null, newAssigneeId: null, changedFields: [],
  evidenceRevisionIds: [], repairRevisionId: null, ...over,
});
const person = (id: string) => (id === "u1" ? { text: "B" } : { text: desktopMessages.issueList.unknownPerson, title: id.slice(0, 8) });

async function mount(entries: IssueActivityEntry[], creationImages: string[] = []) {
  const list = vi.fn().mockResolvedValue({ result: { items: entries, nextCursor: null } });
  const getIssueEvidenceImage = vi.fn(async (p: { sourceRevisionId: string }) => ({ result: { imageUrl: `app://${p.sourceRevisionId}` } }));
  const timeline = new IssueTimelineController({ shared: { listIssueActivity: list } }, "p", "i");
  const evidence = new IssueEvidenceController({ assets: { getIssueEvidenceImage } } as never, "p", "i");
  await timeline.load();
  await act(async () => root.render(
    <IssueTimeline controller={timeline} evidence={evidence} timezone="UTC" person={person} creationImages={creationImages} />,
  ));
  return { getIssueEvidenceImage };
}

const KINDS = ["CREATED", "TRIAGED", "STARTED", "SUBMITTED", "CLOSED", "REOPENED", "REASSIGNED", "EDITED", "COMMENTED"] as const;

describe("IssueTimeline", () => {
  it.each(KINDS)("renders the %s sentence with the actor's name", async (kind) => {
    await mount([entry(1, { kind })]);
    const text = container.querySelector(".thread-meta strong")!.textContent;
    expect(text).toBe(activitySentence(kind, "B"));
    expect(text).toContain("B");
  });

  it("renders a note as literal text", async () => {
    await mount([entry(1, { note: "<img src=x onerror=alert(1)>" })]);
    expect(container.querySelector(".thread-item img")).toBeNull();
    expect(container.querySelector(".thread-item p")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("renders the SUBMITTED sentence", async () => {
    await mount([entry(1, { kind: "SUBMITTED" })]);
    expect(container.textContent).toContain("B đã nộp kết quả xử lý");
  });

  it("shows the note, assignee change and changed fields", async () => {
    await mount([entry(1, { kind: "REASSIGNED", note: "lý do", previousAssigneeId: "u1", newAssigneeId: null }), entry(2, { kind: "EDITED", changedFields: ["title", "dueDate"] })]);
    expect(container.textContent).toContain("lý do");
    expect(container.textContent).toContain(`${m.assigneeChange}: B → ${m.assigneeNone}`);
    expect(container.textContent).toContain(`${m.changedFields}: tiêu đề, hạn xử lý`);
  });

  it("shows the left-project label for an unknown actor", async () => {
    await mount([entry(1, { actorId: "99999999-0000-4000-8000-000000000000" })]);
    expect(container.querySelector(".thread-meta strong")!.textContent).toContain("Người dùng đã rời dự án");
  });

  it("shows each SUBMITTED entry's own thumbnails and the creation images on CREATED", async () => {
    const { getIssueEvidenceImage } = await mount(
      [entry(1, { kind: "CREATED" }), entry(2, { kind: "SUBMITTED", evidenceRevisionIds: ["r1"] }), entry(3, { kind: "SUBMITTED", evidenceRevisionIds: ["r2", "r3"] })],
      ["c1"],
    );
    const groups = [...container.querySelectorAll(".thread-item")].map((i) => i.querySelectorAll(".issue-evidence-thumb").length);
    expect(groups).toEqual([1, 1, 2]);
    await vi.waitFor(() => expect(getIssueEvidenceImage).toHaveBeenCalledTimes(4));
    await act(async () => {});
    const srcs = [...container.querySelectorAll(".thread-item")].map((i) => [...i.querySelectorAll("img")].map((x) => x.getAttribute("src")));
    expect(srcs).toEqual([["app://c1"], ["app://r1"], ["app://r2", "app://r3"]]);
  });

  it("opens a full-size dialog, Esc closes it and focus returns to the thumbnail", async () => {
    await mount([entry(1, { kind: "SUBMITTED", evidenceRevisionIds: ["r1"] })]);
    await act(async () => {});
    const thumb = container.querySelector<HTMLButtonElement>(".issue-evidence-thumb")!;
    thumb.focus();
    await act(async () => thumb.click());
    const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
    expect(dialog.getAttribute("aria-label")).toBe("Xem ảnh");
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe("app://r1");
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Tab stays inside the dialog.
    const close = dialog.querySelector<HTMLButtonElement>("button")!;
    close.focus();
    await act(async () => { close.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => { close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(container.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).toBe(thumb);
  });
});
