import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import type { TicketImport, TicketImportSource } from "@t3tools/contracts/ticketImport";
import { describe, expect, it } from "vite-plus/test";

import { ticketImportPage, ticketImportSourceLabel } from "./ticketImport.ts";

const source: TicketImportSource = {
  id: "shed",
  name: "The old shed",
  archived: false,
  prefixes: ["SHED"],
  workspace: "demo",
  accountId: IssueTrackerAccountId.make("second"),
};
const lost = {
  trash: 0,
  assignees: 0,
  dueDates: 0,
  priorities: 0,
  estimates: 0,
  cycles: 0,
  reactions: 0,
};
const preview = {
  fresh: 3,
  changed: 1,
  unchanged: 8,
  changedHere: 1,
  blocked: 0,
  elsewhere: 0,
  states: [{ name: "Todo", count: 4 }],
  comments: 2,
  files: 0,
  lost,
  nextKeys: ["SHED-1000"],
};
const job = (fields: Partial<TicketImport>): TicketImport => ({
  projectId: ProjectId.make("shed"),
  source: source.name,
  sourceId: source.id,
  step: "looked",
  running: false,
  problem: null,
  restsUntil: null,
  read: 13,
  handled: 0,
  preview: null,
  result: null,
  runsGoing: 0,
  moved: false,
  goBackTo: null,
  ...fields,
});
const page = (fields: Partial<TicketImport>, from: TicketImportSource | null = source) =>
  ticketImportPage({
    job: job(fields),
    project: "Shed",
    source: from ?? undefined,
    time: () => "2:20 PM",
  });
const buttons = (fields: Partial<TicketImport>) =>
  page(fields).buttons.map(({ label, action }) => [label, action._tag]);

describe("ticketImportPage", () => {
  it("offers only a stop while it reads, and says when it rests for Linear's limit", () => {
    const reading = page({ step: "looking", running: true, restsUntil: "2026-01-01T14:20:00Z" });
    expect(reading.title).toBe("Reading Linear: 13 tickets so far");
    expect(reading.notes[0]).toContain("goes on by itself at 2:20 PM");
    expect(reading.buttons.map(({ action }) => action._tag)).toEqual(["stop"]);
  });

  it("goes on, or starts again with the same Linear project, after a stop", () => {
    const stopped = { step: "bringing", handled: 5, preview } as const;
    expect(page(stopped)).toMatchObject({
      title: "Stopped after 5 of 13",
      progress: { done: 5, total: 13 },
    });
    expect(buttons(stopped)).toEqual([
      ["Go on", "go-on"],
      ["Start again", "look"],
    ]);
    expect(page(stopped).buttons[1]!.action).toEqual({
      _tag: "look",
      sourceId: "shed",
      accountId: "second",
    });
  });

  it("previews what comes, and names nothing that is not lost", () => {
    const looked = page({ preview });
    expect(looked.buttons[0]).toMatchObject({ primary: true });
    const section = (key: string) => looked.sections.find((one) => one.key === key);
    expect(section("staying")?.lines.map(({ value }) => value)).toEqual(["8", "1"]);
    expect(section("tickets")?.note).toContain("SHED-1000");
    // It still says that tickets of no project stay out.
    expect(section("lost")).toMatchObject({
      lines: [],
      note: expect.stringContaining("no Linear"),
    });
    expect(
      page({ preview: { ...preview, lost: { ...lost, trash: 2, cycles: 5 } } })
        .sections.find((one) => one.key === "lost")
        ?.lines.map(({ label, value }) => [label, value]),
    ).toEqual([
      ["Tickets in Linear's trash", "2"],
      ["Cycles", "5"],
    ]);
  });

  it.each([
    [2, 0, "2 tickets will come over", "Bring 2 tickets over", "2 tickets came over"],
    [
      0,
      1,
      "1 ticket will be brought up to date",
      "Bring 1 ticket up to date",
      "1 ticket was brought up to date",
    ],
    [
      1,
      2,
      "1 ticket will come over · 2 tickets will be brought up to date",
      "Bring 1 over, update 2",
      "1 ticket came over · 2 tickets were brought up to date",
    ],
    [0, 0, "Nothing new to bring over", "Go on", "Nothing new came over"],
  ])("tells %i new from %i already here", (fresh, changed, before, label, after) => {
    const looked = page({ preview: { ...preview, fresh, changed } });
    expect([looked.title, looked.buttons[0]!.label]).toEqual([before, label]);
    const result = { fresh, changed, unchanged: 0, trash: 0, left: [], files: [], cutShort: [] };
    expect(page({ step: "brought", result }).title).toBe(after);
  });

  it("names each ticket and file that didn't come, with why", () => {
    const { sections } = page({
      step: "brought",
      result: {
        fresh: 1,
        changed: 0,
        unchanged: 0,
        trash: 0,
        left: [{ key: "SHED-2", title: "Hang the ladder", reason: "changed-here" }],
        files: [{ key: "SHED-3", name: "plan.pdf", reason: "too-large" }],
        cutShort: [],
      },
    });
    expect(sections.map(({ key }) => key)).toEqual(["tickets", "left", "files"]);
    expect(sections[1]!.lines[0]).toMatchObject({
      label: "SHED-2 Hang the ladder",
      detail: "Changed here since it came over",
    });
    expect(sections[2]!.lines[0]).toMatchObject({
      label: "SHED-3 plan.pdf",
      detail: "It is larger than 100 MB",
    });
  });

  it("asks before each change of tracker, and offers no second look without the account", () => {
    const brought = page({ step: "brought" }, null);
    const [move] = brought.buttons;
    expect(brought.buttons.map(({ action }) => action._tag)).toEqual(["move"]);
    expect(move?.ask?.title).toBe("Use V3 Studio for Shed's tickets?");
    const moved = page({ step: "brought", moved: true, goBackTo: "Linear", runsGoing: 2 });
    expect(moved.notes.join(" ")).toContain("2 workflow runs about its tickets are still going");
    expect(moved.buttons.at(-1)).toMatchObject({
      label: "Go back to Linear",
      ask: { message: expect.stringContaining("is not in Linear") },
    });
  });
});

it("names the workspace of a Linear project only when there are several", () => {
  expect(ticketImportSourceLabel(source, [source])).toBe("The old shed (SHED)");
  const other = { ...source, id: "b", workspace: "other", archived: true };
  expect(ticketImportSourceLabel(other, [source, other])).toBe(
    "The old shed (SHED) · other, archived in Linear",
  );
});
