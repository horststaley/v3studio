// The cards a project's dispatcher takes back or replaces, end to end on the test V3 Studio of
// `dispatcher-harness.ts`.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import { wakes, world } from "./dispatcher-harness.ts";

type Service = Workflows.Workflows["Service"];
type World = ReturnType<typeof world>;
const PROJECT = "project-1";
const EXPERIMENT = "stand-in-experiment";
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused"];
/** As the server's `t3_dispatch` takes one back. */
const DISPATCHER = { by: "the project's dispatcher" };
const TOOK_BACK = "The dispatcher took it back before the owner answered";
const GAVE_WAY = "The dispatcher put up a newer card in its place before the owner answered";
let runs = 0;

const KINDS = {
  proposal: { workflow: "loop-dispatcher-propose", at: keys.dispatcherProposals(PROJECT) },
  close: { workflow: "loop-dispatcher-close", at: keys.dispatcherCloses(PROJECT) },
  site: {
    workflow: "loop-dispatcher-site",
    at: `${keys.dispatcherSites(PROJECT)}docs.example.com/`,
  },
  experiment: {
    workflow: "loop-dispatcher-experiment",
    at: keys.dispatcherExperimentProposals(PROJECT),
  },
  question: { workflow: "loop-dispatcher-ask", at: keys.dispatcherQuestions(PROJECT) },
} as const;
type Kind = keyof typeof KINDS;

/** Starts a card's run as the server's `t3_dispatch` does. */
const start = (workflows: Service, kind: Kind, payload: Record<string, unknown>) =>
  Effect.map(
    workflows.start(
      KINDS[kind].workflow,
      { projectId: PROJECT, ...payload },
      {
        idempotencyKey: `${KINDS[kind].at}${++runs}/`,
        subject: {
          kind: "thread",
          key: "thread-1",
          address: { threadId: "thread-1", projectId: PROJECT },
          title: "",
        },
      },
    ),
    ({ runId }) => runId,
  );
/** The same, and waits until its card is up or it ended. */
const put = (workflows: Service, kind: Kind, payload: Record<string, unknown>) =>
  Effect.gen(function* () {
    const runId = yield* start(workflows, kind, payload);
    return yield* workflows
      .waitFor(
        runId,
        (run) => ENDED.includes(run.status) || (run.status === "waiting" && run.detail === kind),
      )
      .pipe(Effect.timeout("30 seconds"));
  });
/** Waits until a card's run ended, each step of which has plain words. */
const ends = (workflows: Service, runId: string) =>
  Effect.gen(function* () {
    const ended = yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
    const { steps } = yield* workflows.get(runId);
    // A wait for a time has the app's words.
    const unnamed = steps.filter((step) => step.kind !== "sleep" && step.title === undefined);
    expect(unnamed.map((step) => step.name)).toEqual([]);
    return ended;
  });
/** Waits until a card has looked for the one it replaces. */
const placed = (workflows: Service, runId: string) =>
  workflows.get(runId).pipe(
    Effect.repeat({
      until: ({ steps }) =>
        steps.some((one) => one.name === "in-place" && one.status === "completed"),
    }),
    Effect.timeout("30 seconds"),
  );
const say = (workflows: Service, runId: string, name: Kind, choice: string) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      name,
      { choice, asking: questions[0]?.asking ?? "" },
      { label: "test", sessionId: "owner-session" },
    );
  });
const open = (workflows: Service) =>
  Effect.map(workflows.questions, (all) => all.map((one) => one.runId));

const PROPOSED = ["proposal", "close", "site", "experiment"] as const;
const TICKET = { title: "Show prices with tax", body: "Prices include tax." };
const asks = (w: World): Record<Kind, Record<string, unknown>> => ({
  proposal: TICKET,
  close: {
    ticket: w.file({ key: "GEN-1", title: "Fix the cart", body: "" }),
    as: "Done",
    why: "Shipped",
  },
  site: { site: "docs.example.com", why: "Its docs say how tax rounds." },
  experiment: {
    workflow: EXPERIMENT,
    title: "Try the cheap arm first",
    body: "It may win sooner.",
    input: { project: "example", tries: 3, each: 20_000, limit: 50_000 },
  },
  question: {
    title: "Raise the budget?",
    question: "May it rise?",
    choices: [
      { label: "Raise it", does: "It goes on." },
      { label: "Keep it", does: "It stays paused." },
    ],
  },
});

/** Runs `body` on a server whose dispatcher is on and waits for news. */
const on = async <E>(
  body: (workflows: Service, w: World) => Effect.Effect<void, E, Workflows.Workflows>,
  after?: (workflows: Service, w: World) => Effect.Effect<void, E, Workflows.Workflows>,
) => {
  const w = world({ runs: 2, wakes: 60 }, { saves: true, experiments: [EXPERIMENT] });
  await w.run(
    Effect.gen(function* () {
      yield* w.migrate;
      yield* w.serve(
        Effect.gen(function* () {
          yield* w.watch;
          yield* w.restsAt("events/2");
          yield* body(yield* Workflows.Workflows, w);
        }),
      );
      if (after !== undefined) {
        yield* w.serve(
          Effect.gen(function* () {
            yield* after(yield* Workflows.Workflows, w);
          }),
        );
      }
    }),
  );
  return w;
};
/** What the dispatcher was told last. */
const last = (w: World) => wakes(w.turns).at(-1)?.prompt ?? "";

describe("a card of a project's dispatcher", () => {
  it("of any kind, taken back by the dispatcher, says so, does nothing and wakes no one", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const asked = asks(w);
        for (const kind of [...PROPOSED, "question"] as const) {
          const { runId } = yield* put(workflows, kind, asked[kind]);
          // Seen open first, as it is when its card waited for a while.
          yield* w.watch;
          expect(yield* workflows.withdraw(runId, kind, DISPATCHER), kind).toBe("withdrawn");
          expect(yield* ends(workflows, runId), kind).toMatchObject({
            status: "stopped",
            detail: TOOK_BACK,
          });
          expect((yield* w.watch).status, kind).toBe("skipped");
        }
        // Nothing filed, closed or started.
        expect([...w.tickets.values()].map(({ key, closed }) => [key, closed])).toEqual([
          ["GEN-1", false],
        ]);
        const all = yield* workflows.list({ limit: 100 });
        expect(all.some((run) => run.workflow === EXPERIMENT)).toBe(false);
      }),
    );
  });

  it("taken back by someone else tells the dispatcher", async () => {
    const w = await on((workflows, w) =>
      Effect.gen(function* () {
        for (const kind of PROPOSED) {
          const { runId } = yield* put(workflows, kind, asks(w)[kind]);
          yield* workflows.withdraw(runId, kind, { by: "t3 CLI" });
          expect((yield* ends(workflows, runId)).status).toBe("completed");
        }
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    for (const so of [
      "nothing was filed",
      "GEN-1 stays open",
      "docs.example.com stays closed",
      "nothing was started",
    ]) {
      expect(last(w)).toContain(
        `It said: "It was taken back before the owner answered, so ${so}".`,
      );
    }
  });

  it("answered first stands, is acted on and is told, and can't be taken back", async () => {
    const w = await on((workflows, w) =>
      Effect.gen(function* () {
        const { runId } = yield* put(workflows, "proposal", TICKET);
        yield* say(workflows, runId, "proposal", "Yes");
        expect(yield* workflows.withdraw(runId, "proposal", DISPATCHER)).toBe("not_open");
        expect((yield* ends(workflows, runId)).detail).toBe("Filed GEN-1901, approved");
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    expect(last(w)).toContain('It said: "Filed GEN-1901, approved".');
  });
});

describe("a newer card in the place of an open one", () => {
  it("of any kind goes up, then the old one goes, and the dispatcher isn't woken for it", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const asked = asks(w);
        for (const kind of PROPOSED) {
          const old = yield* put(workflows, kind, asked[kind]);
          const replaces = { run: old.runId, question: kind };
          const { runId } = yield* put(workflows, kind, { ...asked[kind], replaces });
          expect(yield* ends(workflows, old.runId), kind).toMatchObject({
            status: "stopped",
            detail: GAVE_WAY,
          });
          expect(yield* open(workflows), kind).toEqual([runId]);
          yield* workflows.withdraw(runId, kind, DISPATCHER);
          yield* ends(workflows, runId);
          expect((yield* w.watch).status, kind).toBe("skipped");
        }
      }),
    );
  });

  it("leaves the old one up when it doesn't go up itself", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const old = yield* put(workflows, "proposal", TICKET);
        const replaces = { run: old.runId, question: "proposal" };
        const theirs = w.file({ key: "GEN-6", title: "Theirs", body: "", projectId: "p2" });
        for (const [ticket, status] of [
          [theirs, "stopped"],
          ["https://linear.app/none", "paused"],
        ] as const) {
          const failed = yield* put(workflows, "proposal", { ...TICKET, ticket, replaces });
          expect(failed.status).toBe(status);
          expect(yield* open(workflows)).toEqual([old.runId]);
        }
      }),
    );
  });

  it("is taken back itself, and says so, when the owner answered the old one first", async () => {
    const w = await on((workflows, w) =>
      Effect.gen(function* () {
        const old = yield* put(workflows, "proposal", TICKET);
        yield* say(workflows, old.runId, "proposal", "Yes");
        const runId = yield* start(workflows, "proposal", {
          ...TICKET,
          replaces: { run: old.runId, question: "proposal" },
        });
        expect((yield* ends(workflows, runId)).detail).toBe(
          "Nothing was done: the owner had already answered the card it was to replace",
        );
        expect(yield* open(workflows)).toEqual([]);
        expect(w.tickets.size).toBe(1);
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    expect(last(w)).toContain('It said: "Filed GEN-1901, approved".');
    expect(last(w)).toContain("Nothing was done: the owner had already answered");
  });

  it("never acts beside the old one when the owner answers both before that one goes", async () => {
    const w = await on((workflows) =>
      Effect.gen(function* () {
        for (const [first, filed] of [
          ["Yes", 0],
          ["No", 1],
        ] as const) {
          for (let turn = 0; turn < 3; turn++) {
            const old = yield* put(workflows, "proposal", TICKET);
            const { runId } = yield* put(workflows, "proposal", {
              ...TICKET,
              replaces: { run: old.runId, question: "proposal" },
            });
            yield* say(workflows, old.runId, "proposal", first);
            yield* say(workflows, runId, "proposal", "Yes");
            const [before, after] = [
              yield* ends(workflows, old.runId),
              yield* ends(workflows, runId),
            ];
            const both = [before, after].filter((run) => run.detail?.startsWith("Filed "));
            // The old one may have gone before its answer came.
            expect(both, `${first} ${turn}`).toHaveLength(1);
            if (before.detail !== GAVE_WAY) {
              expect(both[0]?.runId).toBe(filed === 0 ? old.runId : runId);
            }
          }
        }
      }),
    );
    expect(w.tickets.size).toBe(6);
  });

  it("goes too when the one it replaces was itself to replace one answered first", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const first = yield* put(workflows, "proposal", TICKET);
        const inPlaceOf = (run: string) => ({
          ...TICKET,
          replaces: { run, question: "proposal" },
        });
        yield* say(workflows, first.runId, "proposal", "Yes");
        const second = yield* start(workflows, "proposal", inPlaceOf(first.runId));
        const third = yield* start(workflows, "proposal", inPlaceOf(second));
        for (const runId of [second, third]) {
          expect((yield* ends(workflows, runId)).detail).toMatch(/^Nothing was done: /);
        }
        expect(yield* open(workflows)).toEqual([]);
        expect(w.tickets.size).toBe(1);
      }),
    );
  });

  it("is the only one left when several replace the same one at once", async () => {
    await on((workflows) =>
      Effect.gen(function* () {
        const old = yield* put(workflows, "proposal", TICKET);
        const made = yield* Effect.forEach(
          [1, 2, 3],
          () =>
            start(workflows, "proposal", {
              ...TICKET,
              replaces: { run: old.runId, question: "proposal" },
            }),
          { concurrency: "unbounded" },
        );
        for (const runId of made) yield* placed(workflows, runId);
        expect(yield* open(workflows)).toHaveLength(1);
      }),
    );
  });

  it("stays up when the old one went without an answer", async () => {
    await on((workflows) =>
      Effect.gen(function* () {
        const old = yield* put(workflows, "proposal", TICKET);
        yield* workflows.withdraw(old.runId, "proposal", { by: "t3 CLI" });
        yield* ends(workflows, old.runId);
        const { runId } = yield* put(workflows, "proposal", {
          ...TICKET,
          replaces: { run: old.runId, question: "proposal" },
        });
        yield* placed(workflows, runId);
        expect(yield* open(workflows)).toEqual([runId]);
      }),
    );
  });
});

describe("two cards to change one ticket", () => {
  const change = (ticket: string, what: string) => ({
    title: "Fix the cart",
    body: `It drops the last item. ${what}.`,
    ticket,
    what,
  });

  it("are never both open: the newer's words are the ones the owner can say Yes to", async () => {
    let ticket = "";
    const w = await on((workflows, w) =>
      Effect.gen(function* () {
        ticket = w.file({ key: "GEN-205", title: "Fix the cart", body: "It drops items." });
        const other = w.file({ key: "GEN-206", title: "Fix the badge", body: "" });
        const elsewhere = yield* put(workflows, "proposal", change(other, "Say which badge"));
        const older = yield* put(workflows, "proposal", change(ticket, "Round every line"));
        const newer = yield* put(workflows, "proposal", change(ticket, "Round once an order"));
        expect((yield* ends(workflows, older.runId)).detail).toBe(GAVE_WAY);
        // A Yes to the older one, from a card still drawn somewhere, comes to nothing.
        yield* say(workflows, older.runId, "proposal", "Yes");
        expect(w.tickets.get(ticket)?.body).toBe("It drops items.");
        // Another ticket's card is left alone.
        expect((yield* open(workflows)).toSorted()).toEqual(
          [elsewhere.runId, newer.runId].toSorted(),
        );
        const { questions, run } = yield* workflows.get(newer.runId);
        expect(questions[0]?.request).toMatchObject({
          title: "Change GEN-205? Round once an order",
        });
        expect(run.title).toBe("Proposal: Round once an order");
        yield* say(workflows, newer.runId, "proposal", "Yes");
        expect((yield* ends(workflows, newer.runId)).detail).toBe("Changed GEN-205, approved");
      }),
    );
    expect(w.tickets.get(ticket)?.body).toBe("It drops the last item. Round once an order.");
  });

  it("are apart when the older was answered before the newer was proposed", async () => {
    let ticket = "";
    const w = await on((workflows, w) =>
      Effect.gen(function* () {
        ticket = w.file({ key: "GEN-205", title: "Fix the cart", body: "It drops items." });
        const older = yield* put(workflows, "proposal", change(ticket, "Round every line"));
        // The tracker takes no change, so the run waits, its card answered.
        w.readOnly(true);
        yield* say(workflows, older.runId, "proposal", "Yes");
        expect((yield* ends(workflows, older.runId)).status).toBe("paused");
        w.readOnly(false);
        const newer = yield* put(workflows, "proposal", change(ticket, "Round once an order"));
        yield* placed(workflows, newer.runId);
        expect(yield* open(workflows)).toEqual([newer.runId]);
        yield* say(workflows, newer.runId, "proposal", "Yes");
        expect((yield* ends(workflows, newer.runId)).detail).toBe("Changed GEN-205, approved");
      }),
    );
    expect(w.tickets.get(ticket)?.body).toBe("It drops the last item. Round once an order.");
  });

  it("never act on the older's, when it comes up only after the newer's", async () => {
    const LATE =
      "Nothing was done: a newer card to change this ticket was up when the owner answered";
    await on((workflows, w) =>
      Effect.gen(function* () {
        for (const [turn, said] of ["No", "Yes", undefined, "at once"].entries()) {
          // Proposed first, but its run can't read the ticket until later.
          const ticket = `https://linear.app/team/issue/GEN-${turn}`;
          const older = yield* put(workflows, "proposal", change(ticket, "Round every line"));
          expect(older.status).toBe("paused");
          const filed = w.file({ key: `GEN-${turn}`, title: "Fix the cart", body: "As it was." });
          expect(filed).toBe(ticket);
          const newer = yield* put(workflows, "proposal", change(ticket, "Round once an order"));
          if (said === "Yes" || said === "No") {
            yield* say(workflows, newer.runId, "proposal", said);
            yield* ends(workflows, newer.runId);
          }
          yield* workflows.resume(older.runId);
          if (said === "at once") {
            yield* workflows
              .waitFor(older.runId, (run) => run.detail === "proposal" || run.endedAt !== null)
              .pipe(Effect.timeout("30 seconds"));
            yield* say(workflows, older.runId, "proposal", "Yes");
          }
          const ended = yield* workflows
            .waitFor(older.runId, (run) => run.endedAt !== null)
            .pipe(Effect.timeout("30 seconds"));
          expect(said === "at once" ? [GAVE_WAY, LATE] : [GAVE_WAY]).toContain(ended.detail);
          const still = said === "Yes" || said === "No" ? [] : [newer.runId];
          expect(yield* open(workflows)).toEqual(still);
          expect(w.tickets.get(ticket)?.body).toBe(
            said === "Yes" ? "It drops the last item. Round once an order." : "As it was.",
          );
          for (const runId of still) yield* workflows.withdraw(runId, "proposal", DISPATCHER);
        }
      }),
    );
  });

  it("act on one Yes when both are answered as the newer, which names the older, goes up", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        for (let turn = 0; turn < 4; turn++) {
          const ticket = w.file({ key: `GEN-${turn}`, title: "Fix the cart", body: "As it was." });
          const older = yield* put(workflows, "proposal", change(ticket, "Round every line"));
          const newer = yield* put(workflows, "proposal", {
            ...change(ticket, "Round once an order"),
            replaces: { run: older.runId, question: "proposal" },
          });
          yield* say(workflows, older.runId, "proposal", "Yes");
          yield* say(workflows, newer.runId, "proposal", "Yes");
          yield* ends(workflows, older.runId);
          expect((yield* ends(workflows, newer.runId)).detail).toBe(
            `Changed GEN-${turn}, approved`,
          );
          expect(w.tickets.get(ticket)?.body).toBe("It drops the last item. Round once an order.");
        }
      }),
    );
  });

  it("proposed at the same moment leave one open", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const ticket = w.file({ key: "GEN-205", title: "Fix the cart", body: "It drops items." });
        const made = yield* Effect.forEach(
          ["one", "two", "three", "four"],
          (what) => start(workflows, "proposal", change(ticket, what)),
          { concurrency: "unbounded" },
        );
        const newest = (yield* workflows.list({ limit: 100 })).find((run) =>
          made.includes(run.runId),
        )!.runId;
        for (const runId of made) {
          if (runId !== newest) expect((yield* ends(workflows, runId)).detail).toBe(GAVE_WAY);
        }
        expect(yield* open(workflows)).toEqual([newest]);
      }),
    );
  });

  it("leave the newest open when they name the same card to replace", async () => {
    await on((workflows, w) =>
      Effect.gen(function* () {
        const ticket = w.file({ key: "GEN-205", title: "Fix the cart", body: "It drops items." });
        for (let turn = 0; turn < 3; turn++) {
          const old = yield* put(workflows, "proposal", change(ticket, "Round every line"));
          const replaces = { run: old.runId, question: "proposal" };
          const made = yield* Effect.forEach(
            ["one", "two", "three"],
            (what) => start(workflows, "proposal", { ...change(ticket, what), replaces }),
            { concurrency: "unbounded" },
          );
          for (const runId of made) yield* placed(workflows, runId);
          const newest = (yield* workflows.list({ limit: 100 })).find((run) =>
            made.includes(run.runId),
          )!.runId;
          expect(yield* open(workflows)).toEqual([newest]);
        }
      }),
    );
  });

  it("are settled after a restart that came as the newer went up", async () => {
    let older = "";
    let newer = "";
    await on(
      (workflows, w) =>
        Effect.gen(function* () {
          const ticket = w.file({ key: "GEN-205", title: "Fix the cart", body: "It drops items." });
          older = (yield* put(workflows, "proposal", change(ticket, "Round every line"))).runId;
          newer = (yield* put(workflows, "proposal", change(ticket, "Round once an order"))).runId;
        }),
      (workflows) =>
        Effect.gen(function* () {
          expect((yield* ends(workflows, older)).detail).toBe(GAVE_WAY);
          expect(yield* open(workflows)).toEqual([newer]);
        }),
    );
  });
});
