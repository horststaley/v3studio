import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueState } from "@t3tools/contracts/issue";
import type {
  ProjectTicket,
  ProjectTicketGroup,
  ProjectTicketsInput,
  ProjectTicketsResult,
} from "@t3tools/contracts/projectTickets";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";

import {
  createProjectTicketsAtoms,
  ticketsProjectToOpen,
  type ProjectTicketsTarget,
} from "./projectTickets.ts";

const TODO: IssueState = { category: "open", name: "Todo" };
const REVIEW: IssueState = { category: "open", name: "In Review" };
const DONE: IssueState = { category: "closed", name: "Done" };

const ticket = (key: string, state: IssueState): ProjectTicket => ({
  tracker: IssueTrackerKind.make("v3studio"),
  host: "v3studio",
  scope: "GEN",
  key,
  displayKey: key,
  title: `Ticket ${key}`,
  url: `v3studio://tickets/${key}`,
  author: null,
  state,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: ProjectId.make("orchard"),
  projectTitle: "Orchard",
  run: null,
  pullRequest: null,
});

const group = (
  state: IssueState,
  count: number | null,
  keys: ReadonlyArray<string>,
  cursor: string | null = null,
): ProjectTicketGroup => ({
  state,
  count,
  tickets: keys.map((key) => ticket(key, state)),
  cursor,
});

const answer = (groups: ReadonlyArray<ProjectTicketGroup>): ProjectTicketsResult => ({
  projectId: ProjectId.make("orchard"),
  projectTitle: "Orchard",
  trackers: [],
  host: "v3studio",
  capabilities: null,
  scopes: [],
  groups,
  errors: [],
  withoutProject: 0,
});

type Read = AsyncResult.AsyncResult<ProjectTicketsResult, string>;
const waiting: Read = AsyncResult.initial(true);

/** The atoms over reads each test answers by hand, by host, search and cursor ("" is the first). */
function board() {
  const registry = AtomRegistry.make();
  const reads = Atom.family((_: string) => Atom.make<Read>(waiting).pipe(Atom.keepAlive));
  const atoms = createProjectTicketsAtoms({
    projectTickets: ({ input }: { readonly input: ProjectTicketsInput }) =>
      reads(`${input.host ?? ""}${input.query ?? ""}${input.cursor ?? ""}`),
    oweRefresh: () => undefined,
  });
  const environmentId = EnvironmentId.make("server");
  const target: ProjectTicketsTarget = {
    environmentId,
    input: { projectId: ProjectId.make("orchard") },
  };
  registry.mount(atoms.view(target));
  const view = () => registry.get(atoms.view(target));
  return {
    registry,
    atoms,
    target,
    view,
    answered: (
      cursor: string,
      groups: ReadonlyArray<ProjectTicketGroup>,
      trackers: ProjectTicketsResult["trackers"] = [],
    ) => registry.set(reads(cursor), AsyncResult.success({ ...answer(groups), trackers })),
    set: (cursor: string, read: Read) => registry.set(reads(cursor), read),
    named: (name: string) => view().groups.find((shown) => shown.state.name === name)!,
    keysOf: (name: string) =>
      view()
        .groups.find((shown) => shown.state.name === name)!
        .tickets.map(({ key }) => key),
  };
}

describe("a project's tickets by state", () => {
  it("folds a closed state until it is opened, and only then reads it", () => {
    const { registry, atoms, target, answered, named, keysOf } = board();
    answered("", [group(TODO, 1, ["GEN-1"]), group(DONE, 60, [], "done-0")]);
    expect(named("Todo")).toMatchObject({ open: true, more: null });
    expect(named("Done")).toMatchObject({ open: false, count: 60, loading: false });

    atoms.setOpen(registry, target, DONE, true);
    expect(named("Done")).toMatchObject({ open: true, loading: true });
    answered("done-0", [group(DONE, 60, ["GEN-9"], "done-50")]);
    expect(keysOf("Done")).toEqual(["GEN-9"]);

    atoms.showMore(registry, target, named("Done"));
    // A ticket closed meanwhile pushed GEN-9 onto the next page: it shows once.
    answered("done-50", [group(DONE, 61, ["GEN-9", "GEN-8"])]);
    expect(keysOf("Done")).toEqual(["GEN-9", "GEN-8"]);
    expect(named("Done")).toMatchObject({ count: 61, more: null });
  });

  it("keeps the rows shown while a refreshed page is read again, and says why one failed", () => {
    const { registry, atoms, target, answered, set, named, keysOf } = board();
    answered("", [group(TODO, 3, ["GEN-3"], "a")]);
    atoms.showMore(registry, target, named("Todo"));
    answered("a", [group(TODO, 3, ["GEN-2", "GEN-1"])]);
    expect(keysOf("Todo")).toEqual(["GEN-3", "GEN-2", "GEN-1"]);

    answered("", [group(TODO, 4, ["GEN-4"], "b")]);
    expect(keysOf("Todo")).toEqual(["GEN-3", "GEN-2", "GEN-1"]);
    set("b", AsyncResult.failure(Cause.fail("offline")));
    expect(named("Todo").failure).not.toBeNull();
    expect(keysOf("Todo")).toEqual(["GEN-4"]);
    answered("b", [group(TODO, 4, ["GEN-3", "GEN-2", "GEN-1"])]);
    expect(keysOf("Todo")).toEqual(["GEN-4", "GEN-3", "GEN-2", "GEN-1"]);
  });

  it("carries a tracker without totals on once for all its open states", () => {
    const { registry, atoms, target, answered, view, named } = board();
    answered("", [group(TODO, null, ["ENG-1"], "open-2"), group(DONE, null, ["ENG-3"])]);
    expect(named("Todo")).toMatchObject({ count: 1, counted: false, more: "open" });
    expect(named("Done")).toMatchObject({ count: 1, counted: true, open: false });
    atoms.showMore(registry, target, named("Todo"));
    answered("open-2", [group(TODO, null, ["ENG-4"]), group(REVIEW, null, ["ENG-5"])]);
    expect(view().groups.map(({ state, count, more }) => [state.name, count, more])).toEqual([
      ["Todo", 2, null],
      ["In Review", 1, null],
      ["Done", 1, null],
    ]);

    answered("", [
      group(TODO, null, ["ENG-1"], "open-2"),
      group(REVIEW, null, ["ENG-5"], "open-2"),
    ]);
    answered("open-2", [group(TODO, null, ["ENG-4"], "open-3")]);
    expect([named("Todo").more, named("In Review").more]).toEqual([null, "open"]);
    atoms.setOpen(registry, target, REVIEW, false);
    expect([named("Todo").more, named("In Review").more]).toEqual(["open", null]);
  });

  it("keeps the rows it has when a refresh fails", () => {
    const { answered, set, view, keysOf } = board();
    answered("", [group(TODO, 1, ["GEN-1"])]);
    set(
      "",
      AsyncResult.failureWithPrevious(Cause.fail("offline"), {
        previous: Option.some(AsyncResult.success(answer([group(TODO, 1, ["GEN-1"])]))),
      }),
    );
    expect(view().failure).not.toBeNull();
    expect(keysOf("Todo")).toEqual(["GEN-1"]);
  });

  it("says so when a later page fails to be read again, or a source of it does", () => {
    const { registry, atoms, target, answered, set, view, named, keysOf } = board();
    const later = {
      ...answer([group(TODO, null, ["2"])]),
      errors: ["acme/web could not be read."],
    };
    answered("", [group(TODO, null, ["1"], "a")]);
    set("a", AsyncResult.success(later));
    atoms.showMore(registry, target, named("Todo"));
    expect(view().answer?.errors).toEqual(["acme/web could not be read."]);
    expect(view().failure).toBeNull();
    set(
      "a",
      AsyncResult.failureWithPrevious(Cause.fail("offline"), {
        previous: Option.some(AsyncResult.success(later)),
      }),
    );
    expect(view().failure).not.toBeNull();
    expect(keysOf("Todo")).toEqual(["1", "2"]);
  });

  it("names another tracker once it is known to have tickets", () => {
    const { answered, view } = board();
    const hosts = () => view().trackers.map(({ host }) => host);
    answered(
      "",
      [group(TODO, 1, ["GEN-1"])],
      ["v3studio", "github.com"].map((host) => ({
        tracker: IssueTrackerKind.make("v3studio"),
        host,
      })),
    );
    expect(hosts()).toEqual(["v3studio"]);
    answered("github.com", []);
    expect(hosts()).toEqual(["v3studio"]);
    answered("github.com", [group(DONE, null, ["7"])]);
    expect(hosts()).toEqual(["v3studio", "github.com"]);
  });

  it("keeps the rows while a search is read", () => {
    const { registry, atoms, target, answered } = board();
    answered("", [group(TODO, 2, ["GEN-2", "GEN-1"])]);
    const search = atoms.view({ ...target, input: { ...target.input, query: "bed" } });
    registry.mount(search);
    const keys = () =>
      registry.get(search).groups.flatMap(({ tickets }) => tickets.map(({ key }) => key));
    expect(registry.get(search).isPending).toBe(true);
    expect(keys()).toEqual(["GEN-2", "GEN-1"]);
    answered("bed", [group(TODO, 1, ["GEN-1"])]);
    expect(keys()).toEqual(["GEN-1"]);
  });
});

it("opens the project looked at last, or a pinned one once that is gone", () => {
  const environmentId = EnvironmentId.make("server");
  const project = (id: string, pinnedAt: string | null = null) => ({
    environmentId,
    id: ProjectId.make(id),
    pinnedAt,
  });
  const projects = [project("orchard"), project("garden", "2026-10-01T00:00:00.000Z")];
  const opened = (projectId: string) =>
    ticketsProjectToOpen(projects, { environmentId, projectId })?.projectId;
  expect(opened("orchard")).toBe("orchard");
  expect(opened("deleted")).toBe("garden");
  expect(ticketsProjectToOpen([], null)).toBeNull();
});
