import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  WorkflowSettingsChange,
  WorkflowSettingsDeclaration,
  WorkflowSettingsField,
  WorkflowSettingsGroup,
} from "@t3tools/contracts/workflowSettings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  changedCount,
  changeLines,
  dispatcherStopped,
  fieldGroups,
  foldedNotes,
  foundFor,
  formKey,
  isEmptyText,
  lostBlanks,
  modelSlots,
  neededOnServer,
  newEntry,
  newEntryProblem,
  pickedEntry,
  placedFields,
  problemsAt,
  saidValue,
  settingsNames,
  shownFields,
  startsOpen,
  savedAlone,
  branchNames,
  spanParts,
  spanText,
  startingValues,
  valueText,
  versionText,
  waitingEntries,
  withEntry,
  savedFirst,
  withFolder,
  withoutFolder,
  withField,
  withMovedSlot,
  withNewSlot,
  withSlot,
  withValue,
  zoneText,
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
    expect(
      valueText(field("builder", "model"), { ...model, model: "accounts/lab/models/k3" }),
    ).toBe("k3 · high");
    expect(valueText(field("reviewers", "model-slots"), [{ name: "a", model }])).toBeNull();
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

describe("folders and what is picked for each", () => {
  const folders = field("folders", "choices", { folders: "Aristotle project" });
  const net = { folder: "src/net", id: "p2", name: "Net proofs" };
  const ring = { folder: "src", id: "p1", name: "Ring proofs" };

  it("reads as the folders and names, never an id", () => {
    expect(valueText(folders, [ring, net])).toBe("src: Ring proofs, src/net: Net proofs");
  });

  it("sets one a folder, in the folders' order, and is unset once the last is taken out", () => {
    expect(withFolder(undefined, net)).toEqual([net]);
    expect(withFolder([net], ring)).toEqual([ring, net]);
    expect(withFolder([ring, net], { ...ring, id: "p3", name: "New" })).toEqual([
      { ...ring, id: "p3", name: "New" },
      net,
    ]);
    expect(withoutFolder([ring, net], "src")).toEqual([net]);
    expect(withoutFolder([ring], "src")).toBeUndefined();
  });

  it("names a changed field that the folders are listed by, to save first", () => {
    const by = { ...folders, foldersBy: ["repo", "base"] };
    const fields = [
      field("repo", "choice", { title: "Repository" }),
      field("base", "choice", { title: "Branch" }),
      field("wait", "span"),
      by,
    ];
    const values = (more: object) => ({
      shared: {},
      entries: { app: { on: true, values: { repo: "demo/a", base: "main", ...more } } },
    });
    const group = {
      declaration: { name: "loop", title: "Loop", shared: [], fields },
      values: values({}),
    };
    const first = (more: object, of: typeof folders = by) =>
      savedFirst(group, "app", of, values(more));
    expect(first({})).toBeNull();
    expect(first({ wait: "1 hour", folders: [ring] })).toBeNull();
    expect(first({ base: "next" })).toBe("Branch");
    expect(first({ repo: "demo/b" })).toBe("Repository");
    expect(first({ repo: "demo/b" }, folders)).toBeNull();
    // One never saved is the server's to answer for.
    expect(
      savedFirst({ ...group, values: { shared: {}, entries: {} } }, "app", by, values({})),
    ).toBe(null);
  });
});

describe("changeLines", () => {
  const levels = ["low", "high", "max"].map((id) => ({
    id,
    label: `${id[0]!.toUpperCase()}${id.slice(1)}`,
  }));
  const provider = (instanceId: string, displayName: string, models: Record<string, string>) =>
    ({
      instanceId,
      driver: "claudeAgent",
      displayName,
      models: Object.entries(models).map(([slug, name]) => ({
        slug,
        name,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            { id: "effort", label: "Reasoning", type: "select", options: levels },
            { id: "fastMode", label: "Fast mode", type: "boolean" },
          ],
        },
      })),
    }) as unknown as ServerProvider;
  const providers = [
    provider("claude", "Claude", { opus: "Claude Opus 5.6" }),
    provider("fireworks", "Fireworks", {
      "accounts/lab/models/kimi": "Kimi K3.1 Pro",
      glm: "GLM 5.3",
      opus: "Claude Opus 5.6",
    }),
  ];
  const model = (instanceId: string, slug: string, effort?: string) => ({
    instanceId,
    model: slug,
    ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
  });
  const kimi = (effort?: string) => model("fireworks", "accounts/lab/models/kimi", effort);
  const declaration = {
    shared: [field("sweep", "span")],
    fields: [
      field("reviewers", "model-slots", { title: "Reviewers" }),
      field("builder", "model", { title: "Builder" }),
      field("prove", "switch", { title: "Prove" }),
      field("brief", "long-text", { title: "Brief" }),
    ],
  };
  const lines = (
    key: string | null,
    before: unknown,
    after: unknown,
    entry: string | null = "app",
  ) =>
    changeLines(
      declaration,
      { entry, field: key, before, after } as WorkflowSettingsChange,
      providers,
      mSource,
    );
  const slot = (name: string, of: unknown, images = false) => ({ name, model: of, images });

  it("says only what changed of the reviewers, in the page's names", () => {
    const [a, b, c] = [
      slot("a", kimi("high"), true),
      slot("b", model("claude", "opus")),
      slot("c", model("fireworks", "glm")),
    ];
    expect(lines("reviewers", [a, b], [slot("a", kimi("max"), true), b])).toEqual([
      "app: Reviewer 1: reasoning High → Max",
    ]);
    expect(lines("reviewers", [a, b], [a, b, c])).toEqual(["app: Added Reviewer 3: GLM 5.3"]);
    // Taken out of the middle: the one after it isn't said to have changed.
    expect(lines("reviewers", [a, b, c], [a, c])).toEqual(["app: Removed Reviewer 2: Opus 5.6"]);
    // One that changed and moved at once has both its numbers, beside one removed, added, or both.
    expect(lines("reviewers", [a, b, c], [b, { ...c, images: true }])).toEqual([
      "app: Removed Reviewer 1: Kimi K3.1 Pro",
      "app: Reviewer 3 (now 2): now looks at pictures",
    ]);
    expect(lines("reviewers", [b], [a, { ...b, images: true }])).toEqual([
      "app: Added Reviewer 1: Kimi K3.1 Pro",
      "app: Reviewer 1 (now 2): now looks at pictures",
    ]);
    expect(
      lines("reviewers", [a, b], [slot("b", model("claude", "opus", "max")), slot("d", c.model)]),
    ).toEqual([
      "app: Removed Reviewer 1: Kimi K3.1 Pro",
      "app: Reviewer 2 (now 1): reasoning default → Max",
      "app: Added Reviewer 2: GLM 5.3",
    ]);
    expect(lines("reviewers", [a, c], [slot("a", model("claude", "opus", "max")), c])).toEqual([
      "app: Reviewer 1: Kimi K3.1 Pro → Opus 5.6",
      "app: Reviewer 1: no longer looks at pictures",
    ]);
    expect(lines("reviewers", [a, b], [a, { ...b, images: true }])).toEqual([
      "app: Reviewer 2: now looks at pictures",
    ]);
    // Nothing it can name: it still says that something was.
    expect(lines("reviewers", [a, b], [b, a])).toEqual(["app: Reviewers edited"]);
  });

  it("says a model's change so too, with the id of one that is no longer listed", () => {
    expect(lines("builder", model("claude", "opus"), model("claude", "opus", "high"))).toEqual([
      "app: Builder: reasoning default → High",
    ]);
    expect(lines("builder", model("claude", "opus-4"), undefined)).toEqual([
      "app: Builder: opus-4 → none",
    ]);
    expect(lines("builder", model("claude", "opus-4", "low"), model("claude", "opus-4"))).toEqual([
      "app: Builder: reasoning low → default",
    ]);
    // One model from two providers.
    expect(lines("builder", model("claude", "opus"), model("fireworks", "opus"))).toEqual([
      "app: Builder: Opus 5.6 (Claude) → Opus 5.6 (Fireworks)",
    ]);
    const fast = { ...model("claude", "opus"), options: [{ id: "fastMode", value: true }] };
    expect(lines("builder", model("claude", "opus"), fast)).toEqual([
      "app: Builder: Fast mode default → on",
    ]);
  });

  it("says the other fields, and an entry's own changes", () => {
    expect(lines("prove", false, true)).toEqual(["app: Prove: off → on"]);
    expect(lines("brief", undefined, undefined)).toEqual(["app: Brief edited"]);
    expect(lines("sweep", "5 minutes", undefined, null)).toEqual(["sweep: 5 minutes → none"]);
    expect(lines(null, undefined, true)).toEqual(["app: added"]);
    expect(lines(null, true, undefined)).toEqual(["app: removed"]);
    expect(lines(null, true, false)).toEqual(["app: turned off"]);
  });
});

describe("model slots", () => {
  const model = { instanceId: "codex", model: "gpt" };
  const slots = [
    { name: "a", model, images: true },
    { name: "b", model, images: false },
  ];

  it("adds one with no model yet, under a name of its own the server takes", () => {
    const added = modelSlots(withNewSlot(slots));
    expect(added.slice(0, 2)).toEqual(slots);
    expect(added[2]).toEqual({ name: expect.stringMatching(/^r-[a-z0-9]+$/), images: false });
    const names = modelSlots(withNewSlot(added)).map((slot) => slot.name);
    expect(new Set(names).size).toBe(4);
  });

  it("changes or takes out one by its name, and leaves the rest", () => {
    const other = { instanceId: "claude", model: "opus" };
    expect(withSlot(slots, "b", { model: other })).toEqual([
      slots[0],
      { ...slots[1], model: other },
    ]);
    expect(withSlot(slots, "b", { images: true })).toEqual([
      slots[0],
      { ...slots[1], images: true },
    ]);
    expect(withSlot(slots, "a", null)).toEqual([slots[1]]);
    expect(modelSlots(undefined)).toEqual([]);
  });

  it("move one place up or down, and stay as they are past either end", () => {
    const three = [...slots, { name: "c", images: false }];
    const names = (moved: unknown) => modelSlots(moved).map((slot) => slot.name);
    expect(names(withMovedSlot(three, "c", "up"))).toEqual(["a", "c", "b"]);
    expect(names(withMovedSlot(three, "a", "down"))).toEqual(["b", "a", "c"]);
    expect(names(withMovedSlot(three, "a", "up"))).toEqual(["a", "b", "c"]);
    expect(names(withMovedSlot(three, "c", "down"))).toEqual(["a", "b", "c"]);
    expect(withMovedSlot(slots, "b", "up")).toEqual([slots[1], slots[0]]);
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

  it("shows the entry asked for, else the first entry", () => {
    expect(pickedEntry(["api", "app"], "app")).toBe("app");
    // As a link to the shared settings' own page was, from before they stood under "More".
    expect(pickedEntry(["api", "app"], "")).toBe("api");
    expect(pickedEntry(["api", "app"], "gone")).toBe("api");
    expect(pickedEntry(["api", "app"], null)).toBe("api");
    // Sorted by title, "app" comes first; the form stays on the entry it showed.
    expect(pickedEntry(["app", "api"], null)).toBe("api");
    expect(pickedEntry([], null)).toBeNull();
  });
});

describe("a brief", () => {
  it("is empty with no words in it", () => {
    expect(isEmptyText("\n Build the ticket.")).toBe(false);
    expect(isEmptyText(" \n")).toBe(true);
    expect(isEmptyText(undefined)).toBe(true);
  });

  it("knows the listed blanks an edit lost, however they are spaced", () => {
    const brief = field("brief", "long-text", {
      blanks: [
        { name: "ticket.title", becomes: "The ticket's title" },
        { name: "ticket.body", becomes: "The ticket's text" },
        { name: "repo", becomes: "The repository" },
      ],
    });
    const before = "Do {{ticket.title}}: {{ ticket.body }}";
    expect(lostBlanks(brief, before, "Do {{ticket.title}}").map(({ name }) => name)).toEqual([
      "ticket.body",
    ]);
    expect(lostBlanks(brief, before, "{{ticket.body}} {{ ticket.title }}")).toEqual([]);
    // One it never had is not lost, and one no longer listed says nothing.
    expect(lostBlanks(brief, "{{gone}}", "")).toEqual([]);
  });
});

describe("saving one field of a form with other edits", () => {
  const declaration: WorkflowSettingsDeclaration = {
    name: "loop",
    title: "Loop",
    shared: [field("sweep", "span")],
    fields: [field("rounds", "number"), field("brief", "long-text")],
  };
  const values = {
    shared: { sweep: "1 hour" },
    entries: {
      api: { on: true, values: { rounds: 1, brief: "Old" } },
      app: { on: true, values: { rounds: 3, brief: "Old" } },
    },
  };
  const group = { declaration, values, version: 4 };

  it("sends only that field, and makes the other edits again on the version it makes", () => {
    const draft = {
      shared: { sweep: "2 hours" },
      entries: {
        api: values.entries.api,
        app: { on: false, values: { rounds: 5, brief: "Old" } },
        docs: { on: false, values: { rounds: 2 } },
      },
    };
    const alone = savedAlone(group, draft, "app", "brief", "New");
    expect(alone.values).toEqual(withField(values, "app", "brief", "New"));
    expect(alone.carried?.version).toBe(5);

    // What the server lists then has this save, and another's change made meanwhile.
    const listed = withField(alone.values, "api", "rounds", 9);
    const next = startingValues({ ...group, version: 5, values: listed }, alone.carried);
    expect(next).toEqual({
      shared: { sweep: "2 hours" },
      entries: {
        api: { on: true, values: { rounds: 9, brief: "Old" } },
        app: { on: false, values: { rounds: 5, brief: "New" } },
        docs: { on: false, values: { rounds: 2 } },
      },
    });
  });

  it("keeps the edits, never the unsaved text, when files load again before the next version", () => {
    const draft = withField(values, "app", "rounds", 5);
    const { carried } = savedAlone(group, draft, "app", "brief", "New");
    // The save failed, and the workflow's files then gave another entry's rounds.
    const reloaded = withField(values, "api", "rounds", 9);
    expect(startingValues({ ...group, values: reloaded }, carried)).toEqual(
      withField(reloaded, "app", "rounds", 5),
    );
  });

  it("carries nothing when nothing else was edited, or onto another version", () => {
    expect(savedAlone(group, values, "app", "brief", "New").carried).toBeNull();
    const draft = withField(values, null, "sweep", "2 hours");
    const { carried } = savedAlone(group, draft, null, "sweep", "3 hours");
    expect(startingValues({ ...group, version: 6 }, carried)).toBe(values);
    expect(startingValues(group, null)).toBe(values);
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
      field("proof", "switch", { confirm: true }),
      field("reviewers", "model-slots"),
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
      proof: true,
      reviewers: [{ name: "a", model: { instanceId: "codex", model: "gpt" }, images: true }],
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
      values: { base: "main", rounds: 5, labels: ["loop"], reviewers: app.values.reviewers },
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

describe("dispatcherStopped", () => {
  const loop = (entries: WorkflowSettingsGroup["values"]["entries"]) =>
    [
      { declaration: { name: "loop" }, values: { shared: {}, entries } },
    ] as never as ReadonlyArray<WorkflowSettingsGroup>;
  const on = loop({ acme: { on: true, values: { project: "project-acme", dispatcher: true } } });
  const ended = "2026-03-01T10:00:00.000Z";
  const run = (status: "running" | "waiting" | "paused" | "completed" | "cancelled") => ({
    status,
    endedAt: status === "paused" || status === "waiting" || status === "running" ? null : ended,
    updatedAt: "2026-03-01T09:00:00.000Z",
    title: "acme's dispatcher",
  });

  it("says nothing while the dispatcher runs or waits for news", () => {
    expect(dispatcherStopped(on, "project-acme", run("running"), [])).toBeNull();
    expect(dispatcherStopped(on, "project-acme", run("waiting"), [])).toBeNull();
  });

  it("says nothing for a thread moved here whose run is another project's dispatcher's", () => {
    const moved = { ...run("cancelled"), title: "quill's dispatcher" };
    expect(dispatcherStopped(on, "project-acme", moved, [])).toBeNull();
    // A run not titled yet may be this project's.
    const untitled = { ...run("cancelled"), title: "Project dispatcher" };
    expect(dispatcherStopped(on, "project-acme", untitled, [])).not.toBeNull();
  });

  it("says nothing for a dispatcher that is off, or another project's", () => {
    const off = loop({
      acme: { on: false, values: { project: "project-acme", dispatcher: true } },
    });
    const loopOnly = loop({ acme: { on: true, values: { project: "project-acme" } } });
    expect(dispatcherStopped(off, "project-acme", run("cancelled"), [])).toBeNull();
    expect(dispatcherStopped(loopOnly, "project-acme", run("cancelled"), [])).toBeNull();
    expect(dispatcherStopped(on, "project-other", run("cancelled"), [])).toBeNull();
    expect(dispatcherStopped([], "project-acme", run("cancelled"), [])).toBeNull();
  });

  it("names a paused run from when it paused, and a cancelled one at once", () => {
    expect(dispatcherStopped(on, "project-acme", run("paused"), [])).toEqual({
      paused: true,
      since: "2026-03-01T09:00:00.000Z",
      fromMs: 0,
    });
    expect(dispatcherStopped(on, "project-acme", run("cancelled"), [])).toEqual({
      paused: false,
      since: ended,
      fromMs: 0,
    });
  });

  it("says nothing while another of its runs goes: waiting for the thread, or in a newer one", () => {
    const next = (status: "running" | "waiting" | "paused", title: string) => ({
      workflow: "loop-dispatcher",
      status,
      title,
    });
    const done = run("completed");
    expect(
      dispatcherStopped(on, "project-acme", done, [next("waiting", "acme's dispatcher")]),
    ).toBeNull();
    expect(
      dispatcherStopped(on, "project-acme", done, [next("running", "acme's dispatcher")]),
    ).toBeNull();
    // Not titled yet: it may be this project's.
    expect(
      dispatcherStopped(on, "project-acme", done, [next("running", "Project dispatcher")]),
    ).toBeNull();
    // Another project's dispatcher, a paused one, or another workflow's run doesn't count.
    for (const other of [
      next("running", "quill's dispatcher"),
      next("paused", "acme's dispatcher"),
      { workflow: "ticket", status: "running" as const, title: "acme's dispatcher" },
    ]) {
      expect(dispatcherStopped(on, "project-acme", run("cancelled"), [other])).not.toBeNull();
    }
  });

  it("gives an ended run three minutes for its next one before it reads as stopped", () => {
    expect(dispatcherStopped(on, "project-acme", run("completed"), [])).toEqual({
      paused: false,
      since: ended,
      fromMs: Date.parse(ended) + 3 * 60_000,
    });
  });
});

describe("fields that a switch turns on", () => {
  const declaration = {
    shared: [field("poll", "span")],
    fields: [
      field("agent", "switch", { default: false }),
      field("digest", "switch", { default: false, when: ["agent"] }),
      field("time", "text", { default: "08:30", when: ["digest"] }),
      field("report", "switch", { default: false, more: true, when: ["agent"] }),
      field("zone", "text", { default: "UTC", more: true, when: ["digest", "report"] }),
    ],
  };
  const values = (given: Record<string, string | boolean>) => ({
    shared: { poll: "5 minutes" },
    entries: { garden: { on: true, values: { time: "08:30", zone: "UTC", ...given } } },
  });
  const shown = (
    saved: WorkflowSettingsGroup["values"],
    draft = saved,
    problems: Parameters<typeof shownFields>[3] = [],
  ) => {
    const { first, more } = shownFields(
      placedFields(declaration, "garden"),
      saved,
      draft,
      problems,
    );
    return [...first, ...more].map((one) => one.field.key);
  };

  it("leaves out what does nothing, also behind a switch that is left out itself", () => {
    expect(shown(values({}))).toEqual(["agent", "poll"]);
    expect(shown(values({ digest: true, time: "07:00" }))).toEqual(["agent", "poll"]);
    expect(shown(values({ agent: true }))).toEqual(["agent", "digest", "report", "poll"]);
    expect(shown(values({ agent: true, report: true }))).toEqual([
      "agent",
      "digest",
      "report",
      "zone",
      "poll",
    ]);
    expect(shown(values({ agent: true, digest: true }))).toHaveLength(6);
  });

  it("takes a choice for on at anything but its off", () => {
    const prove = field("prove", "choice", {
      default: "off",
      options: ["off", "night"].map((value) => ({ value, label: value })),
    });
    const wait = field("wait", "span", { default: "6 hours", when: ["prove"] });
    const placed = placedFields({ ...declaration, fields: [prove, wait] }, "garden");
    const keys = (given: Record<string, string>) => {
      const all = values({ wait: "6 hours", ...given });
      return shownFields(placed, all, all, []).first.map((one) => one.field.key);
    };
    expect(keys({})).toEqual(["prove"]);
    expect(keys({ prove: "off" })).toEqual(["prove"]);
    expect(keys({ prove: "night" })).toEqual(["prove", "wait"]);
  });

  it("shows one that only some entries have where it is theirs", () => {
    const some = field("update", "switch", { default: false, some: true, when: ["agent"] });
    const placed = placedFields(
      { ...declaration, fields: [declaration.fields[0]!, some] },
      "garden",
    );
    const keys = (given: Record<string, boolean>, names?: string) => {
      const all = values(given);
      const entries =
        names === undefined ? {} : { [names]: { items: [], checklist: [], some: ["update"] } };
      const outside = { title: "", change: "", problem: null, shared: [], entries };
      return shownFields(placed, all, all, [], outside).first.map((one) => one.field.key);
    };
    expect(keys({ agent: true })).toEqual(["agent"]);
    expect(keys({ agent: true }, "pond")).toEqual(["agent"]);
    expect(keys({ agent: true }, "garden")).toEqual(["agent", "update"]);
    expect(keys({}, "garden")).toEqual(["agent"]);
  });

  it("still shows an edit not saved yet and a problem", () => {
    const off = values({ agent: true });
    expect(shown(off, values({ agent: true, time: "07:00" }))).toContain("time");
    expect(shown(off, off, [{ entry: "garden", field: "zone", message: "No." }])).toContain("zone");
    // A new entry has its defaults to differ from.
    const none = { ...off, entries: {} };
    expect(shown(none, values({ agent: false, digest: false, report: false }))).toEqual([
      "agent",
      "poll",
    ]);
  });

  it("still shows one that a save needs a value for", () => {
    const token = field("token", "text", { when: ["agent"] });
    const placed = placedFields({ ...declaration, fields: [...declaration.fields, token] }, "a");
    const keys = (given: Record<string, string>) => {
      const all = { shared: {}, entries: { a: { on: true, values: given } } };
      return shownFields(placed, all, all, []).first.map((one) => one.field.key);
    };
    expect(keys({})).toEqual(["agent", "token"]);
    expect(keys({ token: "x" })).toEqual(["agent"]);
  });
});

describe("the history and the server's part", () => {
  it("names the files a version came from once", () => {
    expect(versionText({ savedBy: "the file", note: "Taken over from the file" })).toBe(
      "Taken over from the file",
    );
    expect(versionText({ savedBy: "My phone", note: "Undid version 2" })).toBe(
      "My phone · Undid version 2",
    );
    expect(versionText({ savedBy: "My phone", note: null })).toBe("My phone");
  });

  it("asks for what is missing or can't be told, and for nothing without an entry", () => {
    const item = (label: string, done: boolean | null) => ({ label, done });
    const outside = {
      title: "Set on the server",
      change: "",
      problem: null,
      shared: [],
      entries: {
        garden: { items: [], checklist: [item("a", true), item("b", false), item("c", null)] },
      },
    };
    expect(neededOnServer(outside, "garden").map(({ label }) => label)).toEqual(["b", "c"]);
    expect(neededOnServer(outside, "shed")).toEqual([]);
    expect(neededOnServer(outside, null)).toEqual([]);
  });
});

describe('what stands under "More"', () => {
  const more = { more: true };
  const declaration: WorkflowSettingsDeclaration = {
    name: "loop",
    title: "Loop",
    entryNoun: "project",
    shared: [field("poll", "span", { default: "15 minutes" })],
    fields: [
      field("builder", "model"),
      field("project", "choice", { from: "projects", ...more }),
      field("repo", "choice", more),
      field("rounds", "number", { default: 3, ...more }),
      field("method", "choice", {
        default: "squash",
        options: [{ value: "rebase", label: "Rebase" }],
        ...more,
      }),
      field("sites", "text", { optional: true, ...more }),
      field("wait", "span", { default: "1 hour", ...more }),
      field("looks", "number", { default: 60, ...more }),
      field("report", "switch", { default: false, ...more }),
      field("own", "long-text", { optional: true, ...more }),
      field("files", "long-text", { confirm: true, ...more }),
    ],
  };
  const standard = { project: "p1", repo: "demo/garden", rounds: 3, method: "squash" };
  const values = (garden: Record<string, unknown>, poll = "15 minutes") =>
    ({
      shared: { poll },
      entries: {
        garden: {
          on: true,
          values: { ...standard, wait: "1 hour", looks: 60, report: false, ...garden },
        },
      },
    }) as WorkflowSettingsGroup["values"];
  const under = placedFields(declaration, "garden").more;
  const said = (
    saved: WorkflowSettingsGroup["values"],
    draft = saved,
    problems: Parameters<typeof foldedNotes>[3] = [],
  ) => {
    const { notes, others } = foldedNotes(under, saved, draft, problems);
    return [
      ...notes.map((note) =>
        [
          note.field.key,
          ...(note.missing ? ["missing"] : []),
          ...(note.unsaved ? ["unsaved"] : []),
          ...note.problems,
        ].join(" "),
      ),
      ...(others === 0 ? [] : [`and ${others} more`]),
    ];
  };

  it("is what the declaration says, then what every entry shares", () => {
    const { first, more: folded } = placedFields(declaration, "garden");
    expect(first.map((one) => [one.entry, one.field.key])).toEqual([["garden", "builder"]]);
    expect(folded).toHaveLength(declaration.fields.length);
    expect(folded.at(-1)).toMatchObject({ entry: null, field: { key: "poll" } });
    // Without an entry there are only the shared ones, which then aren't folded away.
    expect(placedFields(declaration, null)).toEqual({
      first: [{ entry: null, field: declaration.shared[0] }],
      more: [],
    });
  });

  it("holds every field of a server from before any folded, at once", () => {
    const fields = declaration.fields.map(({ more: _more, ...rest }) => rest);
    const old = placedFields({ shared: declaration.shared, fields }, "garden");
    expect(old.first.map((one) => one.field.key)).toEqual(fields.map(({ key }) => key));
    expect(old.more.map((one) => one.field.key)).toEqual(["poll"]);
  });

  it("takes an empty long text for a value, as a save does", () => {
    const text = field("text", "long-text", more);
    const missing = (value?: string) => {
      const all = {
        shared: {},
        entries: { a: { on: true, values: value === undefined ? {} : { text: value } } },
      };
      return foldedNotes([{ entry: "a", field: text }], all, all, []).notes.length > 0;
    };
    expect(missing()).toBe(true);
    expect(missing("")).toBe(false);
  });

  it("takes an empty list for a value unless it needs some", () => {
    const all = { shared: {}, entries: { a: { on: true, values: { labels: [] } } } };
    const missing = (min?: number) => {
      const labels = field("labels", "choices", { ...more, ...(min === undefined ? {} : { min }) });
      return foldedNotes([{ entry: "a", field: labels }], all, all, []).notes.length > 0;
    };
    expect(missing()).toBe(false);
    expect(missing(1)).toBe(true);
  });

  it("starts open when something in it is missing or wrong, not when it is only changed", () => {
    const opens = (
      saved: WorkflowSettingsGroup["values"],
      problems: Parameters<typeof foldedNotes>[3] = [],
    ) => startsOpen(foldedNotes(under, saved, saved, problems).notes);
    expect(opens(values({ method: "rebase" }))).toBe(false);
    expect(opens(values({ repo: "" }))).toBe(true);
    const wrong = { entry: "garden", field: "wait", message: "Too long." };
    expect(opens(values({}), [wrong])).toBe(true);
  });

  it("names a changed value while folded, and no value that is as it comes", () => {
    expect(said(values({}))).toEqual([]);
    expect(said(values({ method: "rebase" }))).toEqual(["method"]);
    expect(said(values({}, "5 minutes"))).toEqual(["poll"]);
  });

  it("names at most four changed values and counts the rest, but never an edit away", () => {
    const changed = values(
      {
        rounds: 5,
        method: "rebase",
        // Set, with no default that it could differ from.
        sites: "docs.example.com",
        wait: "2 hours",
        looks: 90,
        report: true,
      },
      "5 minutes",
    );
    expect(said(changed)).toEqual(["rounds", "method", "wait", "looks", "and 2 more"]);
    const edited = {
      rounds: 6,
      method: "squash",
      sites: "docs.example.org",
      wait: "3 hours",
      looks: 90,
      report: false,
    };
    expect(said(changed, values(edited, "5 minutes"))).toEqual([
      "rounds unsaved",
      "method unsaved",
      "sites unsaved",
      "wait unsaved",
      "report unsaved",
      "looks",
      "poll",
    ]);
  });

  it("always names a value that is missing, and what a save was refused for", () => {
    const { repo: _repo, ...rest } = values({}).entries["garden"]!.values;
    const none = {
      shared: { poll: "15 minutes" },
      entries: { garden: { on: true, values: rest } },
    };
    expect(said(none)).toEqual(["repo missing"]);
    expect(
      said(values({}), values({}), [
        { entry: "garden", field: "wait", message: "Too short." },
        { entry: null, field: "poll", message: "Too often." },
        { entry: "kitchen", field: "rounds", message: "Not this one." },
      ]),
    ).toEqual(["wait Too short.", "poll Too often."]);
  });

  it("names what a project not saved yet still needs, not what it starts with", () => {
    const added = {
      ...values({}),
      entries: { ...values({}).entries, garden: newEntry(declaration) },
    };
    expect(said({ shared: { poll: "15 minutes" }, entries: {} }, added)).toEqual([
      "project missing",
      "repo missing",
    ]);
  });
});

describe("what the page calls things", () => {
  const project = field("project", "choice", { from: "projects" });
  const chat = field("chat", "text", {
    found: true,
    project: "project",
    optional: true,
    empty: "Its current chat",
  });
  const group = {
    declaration: { name: "loop", title: "Loop", shared: [], fields: [project, chat] },
    outside: {
      title: "",
      change: "",
      problem: null,
      shared: [],
      entries: {
        a: { items: [], checklist: [], choices: { chat: [{ value: "t1", label: "Spring" }] } },
      },
    },
  };
  const titles: Readonly<Record<string, string>> = { p1: "Garden", p2: "Kitchen" };
  const names = settingsNames(
    group,
    {
      a: { on: true, values: { project: "p1" } },
      b: { on: true, values: { project: "p2" } },
      c: { on: true, values: { project: "p2" } },
      d: { on: true, values: { project: "gone" } },
    },
    (id) => titles[id],
  );

  it("offers what the server found only while the entry's project is the saved one", () => {
    const now = (id: string) => ({
      shared: {},
      entries: { a: { on: true, values: { project: id } } },
    });
    const saved = { ...group, values: now("p1") };
    expect(foundFor(saved, "a", chat, now("p1"))).toEqual([{ value: "t1", label: "Spring" }]);
    expect(foundFor(saved, "a", chat, now("p2"))).toEqual([]);
    expect(foundFor(saved, "a", project, now("p2"))).toBeUndefined();
    expect(foundFor(saved, null, chat, now("p1"))).toBeUndefined();
  });

  it("gives a project its own name, and says which of two for one it is", () => {
    expect(["a", "b", "c", "d", "e"].map(names.entry)).toEqual([
      "Garden",
      "Kitchen (b)",
      "Kitchen (c)",
      "d",
      "e",
    ]);
  });

  it("says a value in words, never as an id it knows the name of", () => {
    const says = (of: WorkflowSettingsField, value: unknown) =>
      saidValue(of, value, names, mSource);
    expect(says(project, "p1")).toBe("Garden");
    expect(says(chat, "t1")).toBe("Spring");
    expect(says(chat, undefined)).toBe("Its current chat");
    // Deleted, or older than those the server offers: never the id.
    expect(says(chat, "t9")).toBe("one not listed here");
    expect(says(project, "p9")).toBe("one not listed here");
    expect(says(field("a", "switch"), true)).toBe("on");
    expect(says(field("a", "long-text"), "Be kind.")).toBe("edited");
    expect(says(field("a", "choices"), [])).toBe("none");
  });

  it("says which zone a time is in, from the zone beside it or that one's default", () => {
    const at = field("at", "text", { zone: "zone" });
    const fields = [at, field("zone", "text", { default: "Europe/Paris" })];
    expect(zoneText(at, fields, { zone: "America/Los_Angeles" }, mSource)).toBe("Los Angeles time");
    expect(zoneText(at, fields, {}, mSource)).toBe("Paris time");
    expect(zoneText(fields[1]!, fields, {}, mSource)).toBeNull();
  });
});
