import type { WorkflowSettingsDeclaration, WorkflowSettingsField } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  changedCount,
  fieldGroups,
  formKey,
  newEntry,
  newEntryProblem,
  pickedEntry,
  problemsAt,
  branchNames,
  spanParts,
  spanText,
  valueText,
  waitingEntries,
  withEntry,
  withValue,
} from "./workflowSettings.ts";

const field = (
  key: string,
  kind: WorkflowSettingsField["kind"],
  more: Partial<WorkflowSettingsField> = {},
): WorkflowSettingsField => ({
  key,
  kind,
  title: key,
  optional: false,
  confirm: false,
  ...more,
});

describe("spans", () => {
  it("reads and writes the server's spans, one or many", () => {
    expect(spanParts("1 hour")).toEqual({ amount: 1, unit: "hours" });
    expect(spanParts("30 minutes")).toEqual({ amount: 30, unit: "minutes" });
    expect(spanParts("soon")).toBeNull();
    expect(spanParts(4)).toBeNull();
    expect(spanText(1, "days")).toBe("1 day");
    expect(spanText(7, "days")).toBe("7 days");
    // The server takes "500 millis" too, so a saved one reads back as it was written.
    expect(spanParts("500 millis")).toEqual({ amount: 500, unit: "millis" });
    expect(spanText(1, "millis")).toBe("1 millis");
    expect(spanText(500, "millis")).toBe("500 millis");
  });
});

describe("branchNames", () => {
  it("offers a branch only origin has, by its own name, once, and no other remote's", () => {
    expect(
      branchNames([
        { name: "main" },
        { name: "origin/main", isRemote: true },
        { name: "origin/develop", isRemote: true },
        { name: "origin/HEAD", isRemote: true },
        { name: "upstream/develop", isRemote: true },
        { name: "upstream/release", isRemote: true },
      ]),
    ).toEqual(["main", "develop"]);
  });
});

describe("fieldGroups", () => {
  it("keeps declared order under groups in the order each first shows", () => {
    const groups = fieldGroups([
      field("a", "switch", { group: "One" }),
      field("b", "switch", { group: "Two" }),
      field("c", "switch", { group: "One" }),
      field("d", "switch"),
    ]);
    expect(groups.map((group) => [group.group, group.fields.map((one) => one.key)])).toEqual([
      ["One", ["a", "c"]],
      ["Two", ["b"]],
      [null, ["d"]],
    ]);
  });
});

describe("changedCount", () => {
  const declaration: WorkflowSettingsDeclaration = {
    name: "loop",
    title: "Loop",
    entryNoun: "project",
    shared: [field("sweep", "span")],
    fields: [field("rounds", "number"), field("labels", "choices")],
  };
  const saved = {
    shared: { sweep: "15 minutes" },
    entries: { app: { on: true, values: { rounds: 3, labels: ["loop"] } } },
  };

  it("counts each changed field and entry switch, not a reordered object", () => {
    expect(changedCount(declaration, saved, saved)).toBe(0);
    expect(
      changedCount(declaration, saved, {
        shared: { sweep: "1 hour" },
        entries: { app: { on: false, values: { labels: ["loop"], rounds: 4 } } },
      }),
    ).toBe(3);
  });

  it("counts a new entry's switch and each of its fields", () => {
    expect(
      changedCount(declaration, saved, {
        ...saved,
        entries: { ...saved.entries, web: { on: true, values: { rounds: 3 } } },
      }),
    ).toBe(2);
  });
});

describe("valueText", () => {
  it("says a value in short, and leaves switches and long text to the caller", () => {
    const model = { instanceId: "codex", model: "gpt", options: [{ id: "effort", value: "high" }] };
    expect(valueText(field("on", "switch"), true)).toBeNull();
    expect(valueText(field("brief", "long-text"), "text")).toBeNull();
    expect(valueText(field("builder", "model"), model)).toBe("gpt · high");
    expect(valueText(field("reviewers", "model-slots"), [{ name: "a", model }])).toBe(
      "a: gpt · high",
    );
    expect(valueText(field("labels", "choices"), ["loop", "ui"])).toBe("loop, ui");
    expect(
      valueText(
        field("merge", "choice", { options: [{ value: "squash", label: "Squash" }] }),
        "squash",
      ),
    ).toBe("Squash");
    expect(valueText(field("merge", "choice"), "rebase")).toBe("rebase");
    expect(valueText(field("rounds", "number"), undefined)).toBeNull();
  });
});

describe("problemsAt", () => {
  it("finds the problems at one field or at the entry itself", () => {
    const problems = [
      { entry: "app", field: "rounds", message: "too many" },
      { entry: "app", field: null, message: "no name" },
      { entry: null, field: "sweep", message: "too short" },
    ];
    expect(problemsAt(problems, "app", "rounds").map((one) => one.message)).toEqual(["too many"]);
    expect(problemsAt(problems, "app", null).map((one) => one.message)).toEqual(["no name"]);
    expect(problemsAt(problems, null, "sweep").map((one) => one.message)).toEqual(["too short"]);
  });
});

describe("formKey", () => {
  it("changes when the values or the declaration do, not with their keys' order", () => {
    const declaration: WorkflowSettingsDeclaration = {
      name: "loop",
      title: "Loop",
      shared: [field("a", "number"), field("b", "number")],
      fields: [],
    };
    const key = formKey({ declaration, values: { shared: { a: 1, b: 2 }, entries: {} } });
    expect(formKey({ declaration, values: { shared: { b: 2, a: 1 }, entries: {} } })).toBe(key);
    expect(formKey({ declaration, values: { shared: { a: 1, b: 3 }, entries: {} } })).not.toBe(key);
    expect(
      formKey({
        declaration: { ...declaration, title: "Loop!" },
        values: { shared: { a: 1, b: 2 }, entries: {} },
      }),
    ).not.toBe(key);
  });
});

describe("editing a draft", () => {
  it("sets a value, and takes it out when it becomes undefined, leaving the others", () => {
    expect(withValue({ a: 1, b: 2 }, "a", 3)).toEqual({ a: 3, b: 2 });
    expect(withValue({ a: 1, b: 2 }, "a", undefined)).toEqual({ b: 2 });
    expect(withValue({ b: 2 }, "a", "x")).toEqual({ b: 2, a: "x" });
  });

  it("changes only an entry that is there", () => {
    const draft = { shared: {}, entries: { app: { on: true, values: { rounds: 3 } } } };
    expect(withEntry(draft, "app", (entry) => ({ ...entry, on: false })).entries.app?.on).toBe(
      false,
    );
    expect(withEntry(draft, "gone", (entry) => ({ ...entry, on: false }))).toBe(draft);
  });

  it("shows the entry asked for, the shared fields for an empty name, else the first entry", () => {
    expect(pickedEntry(["api", "app"], "app", true)).toBe("app");
    expect(pickedEntry(["api", "app"], "", true)).toBeNull();
    expect(pickedEntry(["api", "app"], "", false)).toBe("api");
    expect(pickedEntry(["api", "app"], "gone", true)).toBe("api");
    expect(pickedEntry(["api", "app"], null, true)).toBe("api");
    expect(pickedEntry([], null, true)).toBeNull();
  });
});

describe("adding an entry", () => {
  const declaration: WorkflowSettingsDeclaration = {
    name: "loop",
    title: "Loop",
    entryNoun: "project",
    shared: [],
    fields: [
      field("project", "choice", { from: "projects" }),
      field("base", "choice", { from: "branches", project: "project", default: "main" }),
      field("rounds", "number", { default: 3 }),
      field("labels", "choices"),
      field("reviewers", "model-slots", { confirm: true }),
      field("checkers", "model-slots", { fixedNames: true }),
    ],
  };
  const app = {
    on: true,
    values: {
      project: "p1",
      base: "dev",
      rounds: 5,
      labels: ["loop"],
      reviewers: [],
      checkers: [{ name: "a", model: { instanceId: "codex", model: "gpt" } }],
    },
  };

  it("checks the name as the server does", () => {
    expect(newEntryProblem("", ["app"])).toBe("empty");
    expect(newEntryProblem("two words", ["app"])).toBe("name");
    expect(newEntryProblem("-web", ["app"])).toBe("name");
    expect(newEntryProblem("constructor", ["app"])).toBe("name");
    expect(newEntryProblem("app", ["app"])).toBe("taken");
    expect(newEntryProblem("web_2", ["app"])).toBeNull();
  });

  it("starts off, from the defaults or a copy, never with read-only fields or the project", () => {
    expect(newEntry(declaration)).toEqual({ on: false, values: { base: "main", rounds: 3 } });
    expect(newEntry(declaration, app)).toEqual({
      on: false,
      values: { base: "main", rounds: 5, labels: ["loop"] },
    });
  });

  it("counts an entry taken out, and knows which entries wait for the files", () => {
    const saved = { shared: {}, entries: { app, old: { on: false, values: {} } } };
    const draft = { shared: {}, entries: { app, web: newEntry(declaration) } };
    expect(changedCount(declaration, saved, { shared: {}, entries: { app } })).toBe(1);
    expect([...waitingEntries({ values: saved }, draft)]).toEqual([]);
    expect([
      ...waitingEntries(
        { values: saved, waiting: { from: "projects.json", entries: ["old"] } },
        { ...draft, entries: { ...draft.entries, old: saved.entries.old } },
      ),
    ]).toEqual(["web", "old"]);
  });
});
