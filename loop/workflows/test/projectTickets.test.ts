// Where a project's tickets live, from the proposal to the first ticket. What the server does with
// that is in `apps/server/src/workflows/ticketLists.test.ts`, on its own trackers.
import { describe, expect, it } from "@effect/vitest";
import type { ProjectSetupChoices, ProjectSetupResult } from "@t3tools/contracts/projectSetup";
import * as Effect from "effect/Effect";

import type { ProjectSettings } from "../lib/projectCard.ts";
import type { Workflows } from "../../../apps/server/src/workflows/Workflows.ts";
import { keep, LISTS, REPO, setup } from "./setup-harness.ts";

const TIMEOUT = 60_000;
type Setup = Awaited<ReturnType<typeof setup>>;
type Service = Workflows["Service"];

const KNOWS = { project_tickets: true };
const GEN = { tracker: "v3studio", scope: "GEN" };
const ENGI = { tracker: "v3studio", scope: "ENGI" };
const GITHUB = { tracker: "github", scope: REPO };
const PART = "Where its tickets live";

const world = (
  tickets: Partial<typeof LISTS> = {},
  options: Parameters<typeof setup>[1] = {},
  change?: Parameters<typeof setup>[0],
) => setup(change, { warden: KNOWS, ...options, project: { tickets: { ...LISTS, ...tickets } } });
const partsOf = (result: ProjectSetupResult) => {
  if (!("parts" in result)) throw new Error(`It is ${result.state}`);
  return result.parts;
};
const problemsOf = (result: ProjectSetupResult) => {
  if (!("problems" in result)) throw new Error(`It is ${result.state}`);
  return result.problems.map(({ choice }) => choice);
};
/** A setup with the owner's Yes, and the card it asked with. */
const setUp = Effect.fn("test.setUp")(function* (
  s: Setup,
  workflows: Service,
  change: Partial<ProjectSetupChoices> = {},
) {
  const proposal = yield* s.propose(workflows);
  const id = yield* s.begin(workflows, keep(proposal, change));
  const [question] = (yield* workflows.get(id)).questions;
  const request = question!.request as unknown as {
    readonly data: { readonly settings: ProjectSettings; readonly body: string };
  };
  const { settings, body } = request.data;
  yield* s.answer(workflows, id, "Set up");
  return { proposal, settings, body, ...(yield* s.result(workflows, id)) };
});

describe("proposing where a project's tickets live", () => {
  it(
    "proposes V3 Studio's own list for a project bound to nothing, with what fits each list",
    async () => {
      const s = await world();
      const { choices, lists, blocked } = await s.run(s.serve(s.propose));
      expect(blocked).toEqual([]);
      expect(choices.tickets).toEqual({
        value: GEN,
        why: "V3 Studio's own list. The project had none of its own yet.",
        by: "rules",
      });
      // An app from before the choice reads these, for the list the tickets are in now.
      expect(choices.labels.value).toEqual(["loop"]);
      expect(lists.labels).toEqual(["bug", "loop"]);
      expect(lists.tickets).toMatchObject([
        // The only label it has.
        {
          ...GEN,
          isNew: false,
          picks: { tickets: choices.tickets, labels: { value: ["area: web"] } },
        },
        {
          ...ENGI,
          isNew: true,
          labels: ["loop"],
          picks: {
            tickets: {
              value: ENGI,
              why: "V3 Studio's own list, with numbers that start with ENGI. The setup makes it.",
            },
            labels: {
              value: ["loop"],
              why: "Only tickets with this label are worked on. The setup makes it.",
            },
            started: { value: "In Progress" },
            done: { value: "Done" },
          },
        },
        { scope: "ENG", isNew: true },
        {
          ...GITHUB,
          isNew: false,
          labels: ["bug", "loop"],
          states: ["open", "closed"],
          picks: {
            tickets: { value: GITHUB, why: `GitHub's issues of ${GITHUB.scope}.` },
            labels: { value: ["loop"] },
            started: { value: null },
            done: { value: "closed" },
          },
        },
      ]);
    },
    TIMEOUT,
  );

  it(
    "proposes the list a project is bound to",
    async () => {
      const s = await world({ now: ENGI, bound: true });
      const { choices } = await s.run(s.serve(s.propose));
      expect(choices.tickets).toMatchObject({
        value: ENGI,
        why: "Its tickets live there already.",
      });
    },
    TIMEOUT,
  );

  it(
    "says so when the list it proposes can't be read, and lets another be picked",
    async () => {
      const team = { tracker: "linear", scope: "TEAM" };
      const broken = { choices: [], problem: "The credential was refused." };
      const s = await world({
        now: team,
        bound: true,
        lists: [...LISTS.lists, { ...team, isNew: false, labels: broken, states: broken }],
      });
      const read = await s.run(s.serve((workflows) => setUp(s, workflows, { tickets: ENGI })));
      expect(read.proposal.choices.tickets?.value).toEqual(team);
      expect(read.proposal.notYet).toContainEqual({
        text: "The labels or states of TEAM in Linear can't be read now.",
        todo: "If it has no ticket yet, add one there and look again, or pick another list.",
        choice: "tickets",
      });
      expect(read.result.state).toBe("ready");
      expect(s.moves).toMatchObject([{ tickets: ENGI, from: team }]);
    },
    TIMEOUT,
  );

  it(
    "names what helps when the list of a project that is set up can't be read",
    async () => {
      const broken = { choices: [], problem: "The credential was refused." };
      const s = await world({ now: ENGI, bound: true });
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            yield* setUp(s, workflows);
            const lists = [{ ...ENGI, isNew: false, labels: broken, states: broken }];
            s.track({ tickets: { ...LISTS, now: ENGI, bound: true, lists } });
            const proposal = yield* s.propose(workflows);
            const id = yield* s.begin(workflows, keep(proposal));
            return { proposal, result: (yield* s.result(workflows, id)).result };
          }),
        ),
      );
      const todo = "Check its connection under Issue trackers in V3 Studio's settings.";
      expect(read.proposal.lists.tickets).toHaveLength(1);
      expect(read.proposal.notYet).toContainEqual({
        text: "The labels or states of V3 Studio's own list, with numbers that start with ENGI can't be read now.",
        todo: expect.stringContaining(todo),
        choice: "tickets",
      });
      expect(read.result).toMatchObject({
        problems: [{ choice: "tickets", text: expect.stringContaining(todo) }],
      });
    },
    TIMEOUT,
  );

  it(
    "offers no choice where the warden couldn't read it on a card, and sets up as before",
    async () => {
      const s = await world({}, { warden: {} });
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const refused = yield* s.begin(workflows, keep(proposal, { tickets: GEN }));
            return {
              refused: (yield* s.result(workflows, refused)).result,
              ...(yield* setUp(s, workflows)),
            };
          }),
        ),
      );
      expect(read.proposal.choices.tickets).toBeUndefined();
      expect(read.proposal.lists.tickets).toBeUndefined();
      expect(problemsOf(read.refused)).toEqual(["tickets"]);
      expect(read.settings).not.toHaveProperty("tickets");
      expect(read.result.state).toBe("ready");
      expect(s.moves).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a list of tickets that a card can't name", () => {
  const JIRA = { tracker: "jira", scope: "OPS_" };
  const named = LISTS.lists.at(-1)!;
  const lists = [...LISTS.lists, { ...named, ...JIRA }];

  it(
    "stays the project's own, with no choice, as before there was one",
    async () => {
      const s = await world({ now: JIRA, bound: true, lists });
      const read = await s.run(s.serve((workflows) => setUp(s, workflows)));
      expect(read.proposal.blocked).toEqual([]);
      expect(read.proposal.choices.tickets).toBeUndefined();
      expect(read.proposal.lists.tickets).toBeUndefined();
      expect(read.body).not.toContain("Its tickets live in");
      expect(read.result.state).toBe("ready");
      expect(s.moves).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "isn't offered to a project bound to nothing",
    async () => {
      const s = await world({ now: JIRA, lists });
      const { choices, lists: offered } = await s.run(s.serve(s.propose));
      expect(choices.tickets?.value).toEqual(GEN);
      expect(offered.tickets).toHaveLength(LISTS.lists.length);
    },
    TIMEOUT,
  );
});

describe("setting up where a project's tickets live", () => {
  const noChecks = (world: ReturnType<Setup["world"]>) => {
    world.github.pulls = [];
    world.github.checks = {};
  };

  it(
    "moves the project to a new prefix before its settings and its first ticket",
    async () => {
      // The prefix is made with the move, so the first ticket can only be filed after it.
      const s = await world({}, {}, noChecks);
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const first = yield* setUp(s, workflows, { tickets: ENGI });
            return { ...first, saved: yield* s.settings, again: yield* s.propose(workflows) };
          }),
        ),
      );
      expect(read.settings).toMatchObject({ tickets: ENGI, labels: ["loop"] });
      // It had no list of its own, so the card has no word of leaving one.
      expect(read.settings).not.toHaveProperty("from");
      expect(read.body).toContain(
        "- Its tickets live in: V3 Studio's own list, with numbers that start with ENGI\n",
      );
      expect(read.body).not.toContain("leaves");
      expect(s.moves).toEqual([
        { project: "project-2", tickets: ENGI, from: undefined, labels: ["loop"] },
      ]);
      expect(read.result.state).toBe("ready");
      const titles = partsOf(read.result).map(({ title }) => title);
      expect(titles.indexOf(PART)).toBeLessThan(titles.indexOf("The workflows' settings"));
      expect(titles).toContain("The first ticket");
      expect(read.saved[0]?.values.entries["engine"]?.values).toMatchObject({
        labels: ["loop"],
        started: "In Progress",
        done: "Done",
      });
      // Set up now, it keeps its list, and a setup once more makes no other.
      expect(read.again.choices.tickets).toMatchObject({
        value: ENGI,
        why: "The project has this already.",
      });
      expect(read.again.lists.tickets).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "leaves a project on GitHub's issues when the owner picks them",
    async () => {
      const s = await world();
      const read = await s.run(
        s.serve((workflows) => setUp(s, workflows, { tickets: GITHUB, done: "closed" })),
      );
      expect(read.body).toContain(`- Its tickets live in: GitHub's issues of ${REPO}\n`);
      expect(read.result.state).toBe("ready");
      expect(partsOf(read.result).find(({ title }) => title === PART)).toMatchObject({
        state: "done",
      });
    },
    TIMEOUT,
  );

  it(
    "keeps a bound project on its list, and has the label made there",
    async () => {
      const s = await world({ now: ENGI, bound: true });
      const read = await s.run(s.serve((workflows) => setUp(s, workflows)));
      expect(read.settings).toMatchObject({ tickets: ENGI, labels: ["loop"] });
      expect(read.settings).not.toHaveProperty("from");
      expect(s.moves).toMatchObject([{ tickets: ENGI, from: undefined, labels: ["loop"] }]);
      expect(read.result.state).toBe("ready");
    },
    TIMEOUT,
  );

  it(
    "says on the card which list a bound project leaves",
    async () => {
      const s = await world({ now: GEN, bound: true });
      const read = await s.run(s.serve((workflows) => setUp(s, workflows, { tickets: ENGI })));
      expect(read.settings.from).toEqual(GEN);
      expect(read.body).toContain(
        "- It leaves this list, whose tickets stay there: V3 Studio's own list, with numbers that start with GEN\n",
      );
      expect(s.moves).toMatchObject([{ tickets: ENGI, from: GEN }]);
      expect(read.result.state).toBe("ready");
    },
    TIMEOUT,
  );

  it(
    "sets up without the choice as an older app sends it, on the list the project has",
    async () => {
      const s = await world();
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { choices } = yield* s.propose(workflows);
            const { tickets: _new, ...known } = choices;
            const old = Object.fromEntries(
              Object.entries(known).map(([name, { value }]) => [name, value]),
            ) as unknown as ProjectSetupChoices;
            const id = yield* s.begin(workflows, { ...old, started: null, done: "Done" });
            yield* s.answer(workflows, id, "Set up");
            return (yield* s.result(workflows, id)).result;
          }),
        ),
      );
      expect(read.state).toBe("ready");
      expect(partsOf(read).map(({ title }) => title)).not.toContain(PART);
      expect(s.moves).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "takes only lists it offers, with labels and states of the one picked",
    async () => {
      const s = await world();
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const tried = (change: Partial<ProjectSetupChoices>) =>
              Effect.gen(function* () {
                const id = yield* s.begin(workflows, keep(proposal, change));
                return problemsOf((yield* s.result(workflows, id)).result);
              });
            return {
              other: yield* tried({ tickets: { tracker: "v3studio", scope: "OTHER" } }),
              label: yield* tried({ tickets: GITHUB, labels: ["area: web"] }),
              state: yield* tried({ tickets: GEN, done: "closed" }),
            };
          }),
        ),
      );
      expect(read).toEqual({ other: ["tickets"], label: ["labels"], state: ["done"] });
      expect(s.writes()).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a move of a project's tickets that can't be done", () => {
  it(
    "stops at that part, says so, and leaves the settings alone",
    async () => {
      let end: "elsewhere" | "busy" | "done" = "elsewhere";
      const s = await world(
        {},
        {
          moves: () =>
            end === "elsewhere"
              ? { state: end, now: { tracker: "linear", scope: "TEAM" } }
              : end === "busy"
                ? { state: end, runs: 2 }
                : { state: end },
        },
      );
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const elsewhere = (yield* setUp(s, workflows, { tickets: ENGI })).result;
            const listed = Object.keys(s.list().projects);
            end = "busy";
            const busy = (yield* setUp(s, workflows, { tickets: ENGI })).result;
            end = "done";
            const last = yield* s.propose(workflows);
            return { elsewhere, busy, listed, last, done: yield* setUp(s, workflows) };
          }),
        ),
      );
      const at = (result: ProjectSetupResult, title: string) =>
        partsOf(result).find((part) => part.title === title);
      expect(read.elsewhere.state).toBe("incomplete");
      expect(at(read.elsewhere, PART)).toMatchObject({
        state: "missing",
        choice: "tickets",
        text: "By now its tickets live in TEAM in Linear, and they stay there.",
      });
      expect(at(read.elsewhere, "The workflows' settings")).toMatchObject({
        state: "missing",
        text: "Not started, as this comes first: where its tickets live.",
      });
      expect(read.listed).not.toContain("engine");
      expect(at(read.busy, PART)?.text).toBe(
        "The workflows are at work on 2 of its tickets where they live now, so they stay there.",
      );
      expect(at(read.busy, PART)).not.toHaveProperty("choice");
      // What was picked is proposed again, with the labels and states of that list, and then done.
      expect(read.last.choices.tickets).toMatchObject({
        value: ENGI,
        why: "You chose this last time.",
      });
      expect(read.done.settings.tickets).toEqual(ENGI);
      expect(read.done.result.state).toBe("ready");
    },
    TIMEOUT,
  );

  it(
    "is not ready while it can't be read back where the tickets live",
    async () => {
      const s = await world({ now: GEN, bound: true });
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const id = yield* s.begin(
              workflows,
              keep(yield* s.propose(workflows), { tickets: GITHUB }),
            );
            s.track({ tickets: null });
            yield* s.answer(workflows, id, "Set up");
            return (yield* s.result(workflows, id)).result;
          }),
        ),
      );
      expect(read.state).toBe("incomplete");
      expect(partsOf(read).find(({ title }) => title === "Reading it all back")?.text).toContain(
        "couldn't tell where its tickets live",
      );
    },
    TIMEOUT,
  );
});
