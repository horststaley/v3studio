import {
  PROJECT_PROPOSAL_WORKFLOW,
  PROJECT_SETUP_WORKFLOW,
  type ProjectProposal,
  type ProjectSetupResult,
} from "@t3tools/contracts/projectSetup";
import { WorkflowRequestError, type WorkflowRun } from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  completeSetupChoices,
  dailyAmounts,
  offersFirstSetup,
  projectSetupDraftAtom,
  projectSetupForm,
  projectSetupRuns,
  type ProjectSetupSources,
  type ProjectSetupStarter,
  projectSetupState,
  projectSetupView,
  projectsSetUp,
  projectTurnedOn,
  settledSetupDraft,
  setupChoicesLeft,
  setupEdit,
  setupLeftText,
  setupModelsText,
  setupNeedsChange,
  setupNotesAt,
  setupProblemsAt,
  setupRunResult,
  setupTools,
  setupValues,
  startProjectSetup,
  startProposal,
  toolQuery,
  toolSearchView,
  typedUsdMicros,
  unfinishedSetupOf,
  withSetupEdit,
  withTool,
} from "./projectSetup.ts";
import { modelSlots, withMovedSlot, withNewSlot, withSlot } from "./workflowSettings.ts";

const model = (name: string) => ({ instanceId: "claude", model: name });
const picked = <A>(value: A) => ({ value, why: "Because.", by: "rules" as const });
const proposal: ProjectProposal = {
  project: "p1",
  name: "garden",
  already: false,
  choices: {
    repo: picked("sam/garden"),
    base: picked("main"),
    dailyUsdMicros: picked(20_000_000),
    checks: picked(["Test"]),
    buildersChangeChecks: picked(false),
    planner: picked(model("a")),
    builder: picked(model("b")),
    reviewers: picked([model("a"), model("b")]),
    workspace: picked("sam/shop"),
    sites: picked("none"),
    labels: picked(["Build"]),
    started: picked(null),
    done: picked("Done"),
    instructions: picked("A garden planner."),
    firstTicket: picked(null),
  },
  lists: {
    repos: ["sam/garden"],
    branches: ["main", "next"],
    checks: ["Test", "Lint"],
    models: {
      planner: { known: [], allowed: null },
      builder: { known: [], allowed: null },
      reviewers: { known: [], allowed: null },
    },
    fewestReviewers: 2,
    dailyUsdMicros: { min: 10_000_000, max: 100_000_000 },
    workspaces: [],
    sites: [],
    labels: [],
    states: [],
  },
  blocked: [],
  notYet: [],
};

const at = (minute: number) => `2026-01-01T09:${String(minute).padStart(2, "0")}:00.000Z`;
const run = (
  runId: string,
  workflow: string,
  minute: number,
  more: Partial<WorkflowRun> = {},
): WorkflowRun => ({
  runId,
  workflow,
  version: 1,
  title: "Set up garden",
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  tags: ["project:p1"],
  startedAt: at(minute),
  updatedAt: at(minute),
  endedAt: at(minute),
  ...more,
});
const setup = (minute: number, result: ProjectSetupResult | string) =>
  run(`setup-${minute}`, PROJECT_SETUP_WORKFLOW, minute, {
    result: result as WorkflowRun["result"],
  });
const asked = (minute: number) => run(`asked-${minute}`, PROJECT_PROPOSAL_WORKFLOW, minute);
const under = { status: "waiting", endedAt: null } as const;
const incomplete: ProjectSetupResult = {
  state: "incomplete",
  parts: [{ title: "The key", state: "missing", text: "It has no key." }],
};

const choicesOf = (edit: Parameters<typeof withSetupEdit>[1] = {}) =>
  completeSetupChoices(proposal, setupValues(proposal, { edits: edit }))!;

function starting(
  replies: ReadonlyArray<Awaited<ReturnType<ProjectSetupStarter["start"]>>>,
  key: string,
) {
  const registry = AtomRegistry.make();
  const draft = projectSetupDraftAtom(key);
  const sent: Array<Parameters<ProjectSetupStarter["start"]>[0]> = [];
  let keys = 0;
  const starter: ProjectSetupStarter = {
    registry,
    draft,
    project: "p1",
    runs: { proposal: null, setup: null },
    newKey: () => `key-${++keys}`,
    start: (input) => Promise.resolve(replies[sent.push(input) - 1]!),
    cancel: () => Promise.resolve(),
    resolve: mSource,
  };
  return { starter, sent, draft: () => registry.get(draft) };
}
const lostReply = AsyncResult.failure<never, unknown>(Cause.interrupt());
const refusal = AsyncResult.failure<never, unknown>(
  Cause.fail(new WorkflowRequestError({ message: "Not now." })),
);

describe("the choices sent", () => {
  it("are the proposed ones with the owner's on top, each as shown", async () => {
    const { starter, sent } = starting([AsyncResult.success({ runId: "r1" })], "sent");
    const edits = { base: "next", dailyUsdMicros: 7_500_000, checks: ["Lint"], started: "Doing" };
    expect(await startProjectSetup(starter, choicesOf(edits))).toBe("r1");
    expect(sent).toEqual([
      {
        workflow: PROJECT_SETUP_WORKFLOW,
        idempotencyKey: "key-1",
        payload: {
          project: "p1",
          choices: {
            ...Object.fromEntries(
              Object.entries(proposal.choices).map(([key, { value }]) => [key, value]),
            ),
            ...edits,
          },
        },
      },
    ]);
  });

  it("wait for the ones only the owner can make", () => {
    const open: ProjectProposal = {
      ...proposal,
      choices: { ...proposal.choices, workspace: picked(null), checks: picked([]) },
    };
    expect(setupChoicesLeft(open, setupValues(open, { edits: {} }))).toEqual([
      "checks",
      "workspace",
    ]);
    expect(completeSetupChoices(open, setupValues(open, { edits: {} }))).toBeNull();
    const edits = { workspace: "sam/shop", checks: ["Test"] };
    expect(completeSetupChoices(open, setupValues(open, { edits }))).toMatchObject(edits);
  });
});

describe("a row's control", () => {
  const form = (values = setupValues(proposal, { edits: {} })) => {
    const { first, models, more } = projectSetupForm(proposal, values, mSource);
    return [...first, ...models, ...more];
  };

  it("set to what it shows changes nothing, whichever choice it is", () => {
    const values = setupValues(proposal, { edits: {} });
    for (const { choice, value } of form()) {
      expect({ ...values, ...setupEdit(proposal, choice, value) }).toEqual(values);
    }
  });

  it("shows what is sent when a new proposal no longer has what the owner chose", () => {
    const ticket = (title: string) => ({ title, body: "Add it." });
    const offering = (title: string | null): ProjectProposal => ({
      ...proposal,
      choices: { ...proposal.choices, firstTicket: picked(title === null ? null : ticket(title)) },
    });
    const edits = { ...setupEdit(offering("Old"), "firstTicket", true), checks: ["Gone"] };
    const values = setupValues(offering("New"), { edits });
    expect(values.firstTicket).toEqual(ticket("New"));
    expect(setupValues(offering(null), { edits }).firstTicket).toBeNull();
    const none = setupEdit(offering("Old"), "firstTicket", false);
    expect(setupValues(offering("New"), { edits: none }).firstTicket).toBeNull();
    const checks = form(values).find((row) => row.choice === "checks")!;
    expect(checks.value).toEqual(["Gone"]);
    expect(checks.field.options?.map(({ value }) => value)).toEqual(["Test", "Lint", "Gone"]);
  });

  it("holds the setup while a reviewer just added has no model", () => {
    const reviewers = form().find((row) => row.choice === "reviewers")!.value;
    const edits = setupEdit(proposal, "reviewers", withNewSlot(modelSlots(reviewers)));
    const values = setupValues(proposal, { edits });
    expect(setupChoicesLeft(proposal, values)).toEqual(["reviewers"]);
    const shown = form(values).find((row) => row.choice === "reviewers")!.value;
    const picked = setupEdit(
      proposal,
      "reviewers",
      withSlot(modelSlots(shown), "3", { model: model("c") }),
    );
    expect(
      completeSetupChoices(proposal, setupValues(proposal, { edits: picked }))?.reviewers,
    ).toEqual(["a", "b", "c"].map(model));
  });

  it("holds the setup until there are as many different reviewers as the server wants", () => {
    const first: ProjectProposal = {
      ...proposal,
      choices: { ...proposal.choices, reviewers: picked(null) },
    };
    const shown = (values: ReturnType<typeof setupValues>) => {
      const { models } = projectSetupForm(first, values, mSource);
      return modelSlots(models.find((row) => row.choice === "reviewers")!.value);
    };
    // Each is picked in one of the two empty places that are there from the start.
    let values = setupValues(first, { edits: {} });
    const pick = (place: string, name: string) => {
      const slots = withSlot(shown(values), place, { model: model(name) });
      values = setupValues(first, { edits: setupEdit(first, "reviewers", slots) });
      return [setupChoicesLeft(first, values), setupLeftText(first, values, mSource)];
    };
    expect(shown(values)).toEqual([{ name: "1" }, { name: "2" }]);
    expect(pick("1", "a")).toEqual([["reviewers"], "Choose what is still empty first."]);
    expect(pick("2", "a")).toEqual([
      ["reviewers"],
      "Pick a different model for each reviewer first.",
    ]);
    expect(completeSetupChoices(first, values)).toBeNull();
    expect(pick("2", "b")).toEqual([[], null]);
    // One alone, as a newer proposal can leave it when the server wants more than before.
    const one = setupValues(first, { edits: { reviewers: [model("a")] } });
    expect(setupChoicesLeft(first, one)).toEqual(["reviewers"]);
  });

  it("holds the setup while a list or a text the server needs is empty", () => {
    const values = setupValues(proposal, { edits: { labels: [], instructions: " " } });
    expect(setupChoicesLeft(proposal, values)).toEqual(["labels", "instructions"]);
  });

  it("sends the reviewers in the order they were moved to", () => {
    const reviewers = form().find((row) => row.choice === "reviewers")!.value;
    const moved = withMovedSlot(modelSlots(reviewers), "2", "up");
    expect(setupEdit(proposal, "reviewers", moved)).toEqual({ reviewers: ["b", "a"].map(model) });
  });
});

describe("one setup at a time", () => {
  it("does nothing on a second press", async () => {
    const { starter, sent } = starting([AsyncResult.success({ runId: "r1" })], "twice");
    const first = startProjectSetup(starter, choicesOf());
    expect(await startProjectSetup(starter, choicesOf())).toBeNull();
    expect(await first).toBe("r1");
    // The reply came, and the list doesn't have the run yet.
    expect(await startProjectSetup(starter, choicesOf())).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("sends the same start again after a lost reply, even with other choices", async () => {
    const { starter, sent, draft } = starting(
      [lostReply, AsyncResult.success({ runId: "r1" })],
      "lost",
    );
    expect(await startProjectSetup(starter, choicesOf())).toBeNull();
    expect(draft().setup?.lost).toBe(true);
    expect(await startProjectSetup(starter, choicesOf({ base: "next" }))).toBe("r1");
    expect(sent[1]).toEqual(sent[0]);
  });

  it("lets the owner change the choices once the server refused", async () => {
    const { starter, sent, draft } = starting([refusal, refusal], "refused");
    await startProjectSetup(starter, choicesOf());
    expect(draft()).toMatchObject({ setup: null, setupProblem: "Not now." });
    await startProjectSetup(starter, choicesOf({ base: "next" }));
    expect(sent[1]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
  });

  it("counts a choice as changed until another setup is there to judge it", async () => {
    const { starter, draft } = starting([refusal, lostReply], "judged");
    const runs = { proposal: asked(1), setup: setup(2, { state: "refused", problems: [] }) };
    starter.registry.set(starter.draft, withSetupEdit(draft(), { base: "next" }));
    await startProjectSetup({ ...starter, runs }, choicesOf({ base: "next" }));
    expect(settledSetupDraft(draft(), runs).changed).toEqual(["base"]);
    await startProjectSetup({ ...starter, runs }, choicesOf({ base: "next" }));
    expect(settledSetupDraft(draft(), { ...runs, setup: setup(5, "") }).changed).toEqual([]);
  });

  it("finds the run a lost reply started among the runs", async () => {
    const { starter, draft } = starting([lostReply], "found");
    await startProjectSetup(starter, choicesOf());
    const none = { proposal: null, setup: null };
    expect(settledSetupDraft(draft(), none).setup).not.toBeNull();
    const runs = { proposal: null, setup: setup(5, incomplete) };
    expect(settledSetupDraft(draft(), runs)).toMatchObject({ setup: null, setupProblem: null });
  });

  it("asks for one proposal, and again after a failure", async () => {
    const { starter, sent, draft } = starting(
      [refusal, AsyncResult.success({ runId: "r1" })],
      "ask",
    );
    await Promise.all([startProposal(starter), startProposal(starter)]);
    expect(sent).toHaveLength(1);
    expect(draft()).toMatchObject({ proposal: null, proposalProblem: { text: "Not now." } });
    // It had started after all.
    const runs = { proposal: asked(1), setup: null };
    expect(settledSetupDraft(draft(), runs).proposalProblem).toBeNull();
    await startProposal(starter);
    expect(sent).toHaveLength(2);
  });

  it("says why a look or a start failed until the next of either", async () => {
    const { starter, draft } = starting([refusal, refusal, refusal], "either");
    await startProposal(starter);
    await startProjectSetup(starter, choicesOf());
    expect(draft()).toMatchObject({ proposalProblem: null, setupProblem: "Not now." });
    await startProposal(starter);
    expect(draft()).toMatchObject({ proposalProblem: { text: "Not now." }, setupProblem: null });
  });

  it("keeps on a new look what the owner changed since the last setup", async () => {
    const edits = { base: "next" };
    const kept = async (key: string, runs: ProjectSetupStarter["runs"]) => {
      const { starter, draft } = starting([AsyncResult.success({ runId: "r1" })], key);
      starter.registry.set(starter.draft, withSetupEdit(draft(), edits));
      await startProposal({ ...starter, runs });
      return draft().edits;
    };
    const half = setup(5, incomplete);
    expect(await kept("covered", { proposal: asked(1), setup: half })).toEqual({});
    expect(await kept("since", { proposal: asked(6), setup: half })).toEqual(edits);
  });
});

describe("where a project stands", () => {
  const draft = AtomRegistry.make().get(projectSetupDraftAtom("view"));
  const garden = { entry: "garden", on: false };
  const ready: ProjectSetupResult = { state: "ready", parts: [] };
  const refused: ProjectSetupResult = { state: "refused", problems: [] };
  const gone: ProjectSetupResult = {
    state: "refused",
    problems: [{ choice: "base", text: "That branch is gone." }],
  };
  const both = [PROJECT_PROPOSAL_WORKFLOW, PROJECT_SETUP_WORKFLOW].map((name) => ({
    name,
    version: 1,
    triggers: [],
  }));
  const view = (runs: ReadonlyArray<WorkflowRun>, more: Partial<ProjectSetupSources> = {}) => {
    const read = (workflow: string) => {
      const last = projectSetupRuns({ runs }, "p1")[
        workflow === PROJECT_SETUP_WORKFLOW ? "setup" : "proposal"
      ];
      return { data: last === null ? null : { run: last, steps: [] }, problem: null };
    };
    return projectSetupView({
      project: "p1",
      snapshot: { workflows: both, runs },
      settings: new Map(),
      draft,
      details: {
        proposal: read(PROJECT_PROPOSAL_WORKFLOW),
        setup: read(PROJECT_SETUP_WORKFLOW),
      } as ProjectSetupSources["details"],
      clone: null,
      canStart: true,
      openedMs: Date.parse(at(10)),
      again: false,
      ...more,
    });
  };
  const inSettings = { settings: new Map([["p1", garden]]) };
  const on = { entry: "garden", on: true };
  const turnedOn = { settings: new Map([["p1", on]]) };
  const proposed = { ...asked(2), result: proposal as unknown as WorkflowRun["result"] };

  it.each<[string, ReadonlyArray<WorkflowRun>, Partial<ProjectSetupSources>, object]>([
    ["an older server", [], { snapshot: { workflows: [], runs: [] } }, { kind: "old-server" }],
    ["never set up", [], {}, { kind: "looking", ask: true }],
    ["maybe still being copied", [], { clone: "pending" }, { kind: "loading" }],
    ["no rights", [], { canStart: false }, { kind: "no-rights" }],
    ["on, by a setup no one can see", [], turnedOn, { kind: "ready", settings: on, seen: false }],
    ["on, and looked at again", [], { ...turnedOn, again: true }, { kind: "looking" }],
    ["in the settings alone, turned off", [], inSettings, { kind: "looking", ask: true }],
    ["under way", [{ ...setup(1, ""), ...under }], {}, { kind: "running" }],
    ["ready", [setup(1, ready)], inSettings, { kind: "ready", settings: garden, seen: true }],
    ["ready, then taken away", [setup(1, ready)], {}, { kind: "looking", ask: true }],
    ["the settings not read yet", [], { settings: undefined }, { kind: "loading" }],
    ["a proposal under way", [{ ...asked(2), ...under }], {}, { kind: "looking", ask: false }],
    [
      "a proposal that stopped",
      [{ ...asked(2), status: "stopped", detail: "It has no README." }],
      {},
      { kind: "no-proposal", why: "It has no README." },
    ],
    [
      "a proposal that stopped, whose next one didn't start",
      [{ ...asked(2), status: "cancelled", detail: null }],
      { draft: { ...draft, proposalProblem: { text: "No answer.", before: asked(2).runId } } },
      { kind: "no-proposal", why: "No answer." },
    ],
    ["a proposal no one can read", [asked(2)], {}, { kind: "no-proposal", why: null }],
    ["a proposal", [proposed], {}, { kind: "choose", before: null, stopped: null }],
    [
      "an old proposal",
      [proposed],
      { openedMs: Date.parse(at(10)) + 3_600_000 },
      { kind: "looking", ask: true },
    ],
    ["refused", [proposed, setup(5, refused)], {}, { kind: "choose", before: refused }],
    [
      "refused, and proposed again",
      [proposed, setup(1, gone)],
      {},
      { kind: "choose", before: null },
    ],
    [
      "refused for the owner's own choice, and proposed again",
      [proposed, setup(1, gone)],
      { draft: { ...draft, edits: { base: "next" } } },
      { kind: "choose", before: gone },
    ],
    ["half done", [proposed, setup(5, incomplete)], inSettings, { kind: "looking", ask: true }],
    [
      "half done, and proposed again",
      [proposed, setup(1, incomplete)],
      inSettings,
      { kind: "choose", before: incomplete },
    ],
    [
      "cancelled",
      [proposed, { ...setup(1, ""), status: "cancelled", detail: "Cancelled." }],
      {},
      { kind: "choose", before: null, stopped: "Cancelled." },
    ],
  ])("%s", (_, runs, more, shown) => {
    expect(view(runs, more)).toMatchObject(shown);
  });

  it("shows the choices as they were sent while no one knows whether they arrived", () => {
    const choices = choicesOf({ base: "next" });
    const lost = { ...draft, setup: { key: "k", before: null, choices, lost: true } };
    expect(view([proposed], { draft: lost })).toMatchObject({ locked: true, values: choices });
    expect(view([proposed, setup(5, refused)], { draft: lost })).toMatchObject({ locked: false });
    // Also when the project was set up before, where the page would else say it is.
    const before = { ...draft, setup: { ...lost.setup, before: "setup-1" } };
    expect(view([setup(1, ready), proposed], { ...inSettings, draft: before })).toMatchObject({
      kind: "choose",
      locked: true,
    });
  });

  // Which is all that a list of runs has of a long result.
  it("knows an unfinished setup by the state alone, and waits for the rest of it", () => {
    const short = { ...setup(5, ""), result: { state: "incomplete" } };
    expect(projectSetupState(short)).toBe("incomplete");
    expect(unfinishedSetupOf(short, [short])).toBe("p1");
    const unread = { data: null, problem: null };
    const again = { ...asked(6), result: proposed.result };
    const details = { proposal: { data: { run: again, steps: [] }, problem: null }, setup: unread };
    expect(view([again, short], { details: details as never })).toEqual({ kind: "loading" });
  });

  it("says on a run's page what it came to, once all of that is read", () => {
    const result: ProjectSetupResult = { state: "incomplete", parts: [] };
    const ended = setup(9, result);
    const cut = { ...ended, result: { state: "incomplete" } };
    const read = (run: WorkflowRun) => ({
      data: { run, steps: [], references: [] },
      problem: null,
    });
    const underWay = read({ ...ended, status: "running", endedAt: null, result: null });
    expect(setupRunResult(ended, underWay)).toEqual(result);
    expect(setupRunResult(cut, underWay)).toBeUndefined();
    expect(setupRunResult(cut, { ...underWay, problem: "Gone." })).toBeNull();
    expect(setupRunResult(cut, read(ended))).toEqual(result);
    expect(setupRunResult({ ...ended, status: "stopped", result: null }, underWay)).toBeNull();
  });

  it("offers the first setup until one is under way or left unfinished", () => {
    const offers = (...runs: ReadonlyArray<WorkflowRun>) =>
      offersFirstSetup({ workflows: both, runs });
    expect(offers(asked(1), setup(1, refused))).toBe(true);
    expect(offers({ ...setup(1, ""), ...under })).toBe(false);
    expect(offers(setup(1, incomplete))).toBe(false);
    expect(offersFirstSetup({ workflows: [], runs: [] })).toBe(false);
  });

  it("takes the latest runs of that project alone", () => {
    const other = run("other", PROJECT_SETUP_WORKFLOW, 9, { tags: ["project:p2"] });
    const runs = [other, setup(3, ready), setup(1, incomplete), asked(2)];
    expect(projectSetupRuns({ runs }, "p1")).toEqual({ proposal: asked(2), setup: runs[1] });
    expect(unfinishedSetupOf(setup(1, incomplete), runs)).toBeNull();
    expect(unfinishedSetupOf(setup(1, incomplete), [setup(1, incomplete)])).toBe("p1");
  });
});

it("says what was wrong beside each choice until it is changed", () => {
  const before: ProjectSetupResult = {
    state: "refused",
    problems: [
      { choice: "base", text: "That branch is gone." },
      { choice: "somethingNew", text: "This doesn't fit." },
    ],
  };
  expect(setupProblemsAt({ before, proposal }, "base", [])).toEqual(["That branch is gone."]);
  expect(setupProblemsAt({ before, proposal }, "base", ["base"])).toEqual([]);
  expect(setupProblemsAt({ before, proposal }, null, ["base"])).toEqual(["This doesn't fit."]);
});

it("reads an amount typed in dollars, and offers those the server takes", () => {
  expect(["25", " $7.5 ", "7,05", "0.001", "1e3", "-4", ""].map(typedUsdMicros)).toEqual([
    25_000_000,
    7_500_000,
    7_050_000,
    null,
    null,
    null,
    null,
  ]);
  expect(dailyAmounts(proposal)).toEqual([10, 20, 50, 100].map((usd) => usd * 1_000_000));
});

it("counts a project as on only with its runs and its dispatcher on, and turns on both", () => {
  const settings = (on: boolean, values: Record<string, boolean | string>) => {
    const entries = { garden: { on, values: { repo_of: "p1", ...values } }, shop: other };
    return [
      {
        version: 7,
        declaration: {
          name: "loop",
          title: "Loop",
          shared: [],
          fields: [
            {
              key: "repo_of",
              kind: "choice" as const,
              title: "Project",
              help: "",
              optional: false,
              confirm: false,
              from: "projects" as const,
            },
          ],
        },
        values: { shared: {}, entries },
      },
    ];
  };
  const other = { on: false, values: { repo_of: "p2" } };
  const isOn = (groups: ReturnType<typeof settings>) => projectsSetUp(groups).get("p1")?.on;
  expect(isOn(settings(true, {}))).toBe(false);
  expect(isOn(settings(false, { dispatcher: true }))).toBe(false);
  const save = projectTurnedOn(settings(false, { base: "next" }), "p1");
  expect(save).toEqual({
    name: "loop",
    baseVersion: 7,
    values: settings(true, { base: "next", dispatcher: true })[0]?.values,
  });
  expect(isOn(settings(true, { dispatcher: true }))).toBe(true);
  expect(projectTurnedOn(settings(false, {}), "p3")).toBeNull();
});

it("names who builds and who reviews once every model is picked", () => {
  const providers = [
    { instanceId: "claude", models: [{ slug: "a", name: "Model A", shortName: "A" }] },
  ] as unknown as Parameters<typeof setupModelsText>[1];
  const said = (change: Parameters<typeof withSetupEdit>[1]) =>
    setupModelsText(setupValues(proposal, { edits: change }), providers, "en", mSource);
  expect(said({})).toBe("b builds. Reviewed by A and b.");
  expect(said({ reviewers: [model("a"), model("")] })).toBeNull();
});

describe("where a project's tickets live", () => {
  const list = (tracker: string, scope: string, label: string, state: string, isNew = false) => ({
    tracker,
    scope,
    isNew,
    labels: [label, "more"],
    states: [state, "Ended"],
    picks: {
      tickets: { ...picked({ tracker, scope }), why: `${scope}'s own words.` },
      labels: picked([label]),
      started: picked(null),
      done: picked(state),
    },
  });
  const GEN = { tracker: "v3studio", scope: "GEN" };
  const GITHUB = { tracker: "github", scope: "sam/garden" };
  const offered = [
    list("v3studio", "GEN", "loop", "Done"),
    list("v3studio", "GARD", "loop", "Done", true),
    list("github", "sam/garden", "bug", "closed"),
    list("linear", "TEAM", "Build", "Shipped"),
  ];
  const withLists: ProjectProposal = {
    ...proposal,
    choices: { ...proposal.choices, tickets: picked(GEN) },
    lists: { ...proposal.lists, tickets: offered },
  };
  const rows = (values: ReturnType<typeof setupValues>) => {
    const { first, models, more } = projectSetupForm(withLists, values, mSource);
    return new Map([...first, ...models, ...more].map((row) => [row.choice, row]));
  };
  const optionsOf = (values: ReturnType<typeof setupValues>, choice: "labels" | "done") =>
    rows(values)
      .get(choice)
      ?.field.options?.map(({ value }) => value);

  it("is a list to pick from, unless the server can't choose it", () => {
    const values = setupValues(withLists, { edits: {} });
    expect(rows(values).get("tickets")?.field.options).toEqual([
      { value: "v3studio/GEN", label: "V3 Studio, GEN" },
      { value: "v3studio/GARD", label: "V3 Studio, GARD (new)" },
      { value: "github/sam/garden", label: "GitHub issues, sam/garden" },
      { value: "linear/TEAM", label: "Linear, TEAM" },
    ]);
    for (const [choice, { value }] of rows(values)) {
      expect({ ...values, ...setupEdit(withLists, choice, value) }).toEqual(values);
    }
    const old = setupValues(proposal, { edits: { tickets: GEN, base: "next" } });
    expect(old).toMatchObject({ base: "next", labels: ["Build"], done: "Done" });
    expect(old).not.toHaveProperty("tickets");
  });

  it("brings the labels and states of the list picked, and keeps every other change", () => {
    const first = { base: "next", labels: ["more"] };
    const before = setupValues(withLists, { edits: first });
    expect(before).toMatchObject({ ...first, tickets: GEN, done: "Done" });
    const picks = setupEdit(withLists, "tickets", "github/sam/garden");
    const values = setupValues(withLists, { edits: { ...first, ...picks } });
    expect(values).toMatchObject({
      tickets: GITHUB,
      base: "next",
      labels: ["bug"],
      started: null,
      done: "closed",
    });
    expect(rows(before).get("tickets")?.field.help).toBe("GEN's own words.");
    expect(rows(values).get("tickets")?.field.help).toBe("sam/garden's own words.");
    expect(optionsOf(values, "labels")).toEqual(["bug", "more"]);
    expect(optionsOf(values, "done")).toEqual(["closed", "Ended"]);
    expect(completeSetupChoices(withLists, values)?.tickets).toEqual(GITHUB);
  });

  it("goes back to what is proposed once a new proposal hasn't the list picked", () => {
    const edits = {
      ...setupEdit(withLists, "tickets", "linear/TEAM"),
      base: "next",
    };
    const later = { ...withLists, lists: { ...withLists.lists, tickets: offered.slice(0, 3) } };
    expect(setupValues(later, { edits })).toMatchObject({
      tickets: GEN,
      base: "next",
      labels: ["loop"],
      done: "Done",
    });
  });
});

describe("a project's tools", () => {
  const withTools: ProjectProposal = {
    ...proposal,
    choices: { ...proposal.choices, packages: picked(["xvfb"]) },
    lists: {
      ...proposal.lists,
      packages: [
        { name: "xvfb", why: "Its tests open windows.", by: "model" },
        { name: "graphviz", why: "Installed in ci.yml.", by: "rules" },
      ],
    },
  };
  const choicesIn = (from: ProjectProposal) =>
    projectSetupForm(from, setupValues(from, { edits: {} }), mSource).first.map(
      ({ choice }) => choice,
    );

  it("have a row below the workspace, unless the server can't add any", () => {
    expect(choicesIn(withTools).slice(-2)).toEqual(["workspace", "packages"]);
    expect(choicesIn(proposal).at(-1)).toBe("workspace");
  });

  it("are switched on and off, and one of the owner's own stays when it is off", () => {
    let values = setupValues(withTools, { edits: {} });
    const toggle = (name: string, on: boolean) => {
      values = { ...values, ...withTool(values, name, on) };
    };
    const shown = (off: ReadonlyArray<string> = []) =>
      setupTools(withTools, values, off, mSource).map(({ name, on }) => [name, on]);
    toggle("jq", true);
    toggle("xvfb", false);
    expect(shown()).toEqual([
      ["xvfb", false],
      ["graphviz", false],
      ["jq", true],
    ]);
    expect(values.packages).toEqual(["jq"]);
    toggle("jq", false);
    expect(shown(["xvfb", "jq"]).at(-1)).toEqual(["jq", false]);
    expect(completeSetupChoices(withTools, values)?.packages).toEqual([]);
  });

  it("can be the project's own image file instead, at the commit it was offered at", () => {
    const FILE = { path: "loop/Containerfile", commit: "b".repeat(40) };
    const NOW = { ...FILE, commit: "a".repeat(40) };
    const withFile = (value: typeof FILE | null): ProjectProposal => ({
      ...withTools,
      choices: { ...withTools.choices, image: picked(value) },
      lists: {
        ...withTools.lists,
        images: [
          { ...NOW, inUse: true },
          { ...FILE, inUse: false },
        ],
      },
    });
    const offered = withFile(FILE);
    expect(choicesIn(offered).slice(-2)).toEqual(["workspace", "image"]);
    expect(choicesIn(withFile(null)).slice(-3)).toEqual(["workspace", "image", "packages"]);

    const values = setupValues(offered, { edits: {} });
    const row = projectSetupForm(offered, values, mSource).first.at(-1);
    expect(row?.field.options?.map(({ label }) => label)).toEqual([
      "From Ubuntu",
      "loop/Containerfile (in use)",
      "loop/Containerfile",
    ]);
    const [tools, now, newest] = row?.field.options?.map(({ value }) => value) ?? [];
    expect(row?.value).toBe(newest);
    expect(setupEdit(offered, "image", newest ?? null)).toEqual({ image: FILE });
    expect(setupEdit(offered, "image", now ?? null)).toEqual({ image: NOW });
    expect(completeSetupChoices(offered, values)?.image).toEqual(FILE);

    // The line below says what the pick means, and the proposal's reason only for what it proposed.
    const helpOf = (from: ProjectProposal, image: typeof FILE | null) =>
      projectSetupForm(from, { ...values, image }, mSource).first.find(
        ({ choice }) => choice === "image",
      )?.field.help;
    const why = offered.choices.image?.why;
    expect(helpOf(offered, FILE)).toBe(
      `Built from loop/Containerfile, with the files of the branch's newest commit. ${why}`,
    );
    expect(helpOf(offered, NOW)).toBe("Built from loop/Containerfile, as it is in use now.");
    expect(helpOf(offered, null)).toBe("Tools from Ubuntu, picked below.");
    expect(helpOf(withFile(null), null)).toBe(why);
    expect(helpOf(withFile(null), FILE)).not.toContain(why);

    const none = setupEdit(offered, "image", tools ?? null);
    expect(none).toEqual({ image: null });
    expect(completeSetupChoices(offered, setupValues(offered, { edits: none }))).toMatchObject({
      image: null,
      packages: ["xvfb"],
    });
    // The branch went on since it was picked, so it is what is proposed now.
    const gone = { image: { ...FILE, commit: "c".repeat(40) }, base: "next" };
    expect(setupValues(offered, { edits: gone })).toMatchObject({ image: FILE, base: "next" });
    expect(setupValues(withTools, { edits: none })).not.toHaveProperty("image");
  });

  it("aren't sent once a new proposal has none to choose", () => {
    const values = setupValues(proposal, { edits: { packages: ["jq"], base: "next" } });
    expect(values).not.toHaveProperty("packages");
    expect(values.base).toBe("next");
  });

  it("show what went wrong with one, and what can't be added, beside them", () => {
    const text = "Ubuntu has no package called jq.";
    const missing: ProjectSetupResult = {
      state: "incomplete",
      parts: [
        { title: "Its workspace", state: "missing", text, choice: "packages" },
        { title: "The key", state: "missing", text: "It has no key." },
      ],
    };
    const at = (choice: "packages" | "workspace" | null, changed: ReadonlyArray<"packages"> = []) =>
      setupProblemsAt({ before: missing, proposal: withTools }, choice, changed);
    expect(at("packages")).toEqual([text]);
    expect(at("packages", ["packages"])).toEqual([]);
    expect([...at("workspace"), ...at(null)]).toEqual([]);
    expect([missing, incomplete].map(setupNeedsChange)).toEqual([true, false]);

    const note = { text: "It also gets a linter.", choice: "packages" };
    const other = { text: "Nothing checks it on a Mac.", todo: "Look yourself." };
    const noted = { ...withTools, notYet: [note, other] };
    expect(setupNotesAt(noted, "packages")).toEqual([note]);
    expect(setupNotesAt(noted, "workspace")).toEqual([]);
    expect(setupNotesAt(noted, null)).toEqual([other]);
    // A proposal without that choice still says it.
    expect(setupNotesAt({ ...proposal, notYet: [note] }, null)).toEqual([note]);
  });

  it("are searched for once enough is typed", () => {
    expect([" G ", "", "  GTK   4 "].map(toolQuery)).toEqual([null, null, "gtk 4"]);
    expect(toolQuery("a".repeat(70))).toHaveLength(60);
  });

  it("say how a search goes", () => {
    const idle = { data: null, error: null, isPending: false };
    const found = {
      packages: [
        { name: "xvfb", summary: "A display" },
        { name: "xvkbd", summary: "A keyboard" },
      ],
      more: true,
    };
    const view = (typed: string, asked: string | null, search: Partial<typeof idle> | object) =>
      toolSearchView(typed, asked, { ...idle, ...search }, { packages: ["xvfb"] }, mSource);
    expect(view("x", null, {}).state).toBe("waiting");
    // What is found belongs to the word before until the typing stops.
    expect(view("xvk", "xv", { data: found })).toMatchObject({ state: "searching", tools: [] });
    expect(view("xv", "xv", { isPending: true }).state).toBe("searching");
    expect(view("xv", "xv", { error: "It is gone." })).toMatchObject({
      state: "failed",
      text: "It is gone.",
    });
    expect(view("xv", "xv", { error: "It is gone.", isPending: true }).state).toBe("searching");
    expect(view("xv", "xv", { data: { packages: [], more: false } }).text).toContain("Nothing");
    expect(view("XV", "xv", { data: found })).toEqual({
      state: "found",
      text: "There are more. A longer word finds fewer.",
      tools: [
        { name: "xvfb", why: "A display", on: true },
        { name: "xvkbd", why: "A keyboard", on: false },
      ],
    });
  });
});
