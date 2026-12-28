// A ticket whose run ended without a merge, started again by its project's dispatcher: end to end
// on the test V3 Studio of `dispatcher-harness.ts`, its GitHub and its warden stand-ins.
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { issueReference } from "../../../apps/server/src/workflows/runReferences.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { branchOf } from "../lib/decide.ts";
import * as keys from "../lib/keys.ts";
import { permittingWarden, urlOf, wakes, world } from "./dispatcher-harness.ts";
import { fakeGitHub, issue as sample, REPO, sha } from "./harness.ts";

type Service = Workflows.Workflows["Service"];
type World = ReturnType<typeof world>;
const mine = { projectId: "project-1" };
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused"];
const TITLE = "Fix the cart";
const BODY = "It drops the last item.";
const issue = { scope: sample.scope, key: "GEN-7" };
const URL_7 = urlOf("GEN-7");
const APPROVAL = keys.dispatcherApproval("example", issue);
const NEEDS_YES =
  "Not started: GEN-7 ran before, and that run stopped: it starts again only on the owner's Yes to it as it reads now, given after that run ended. Propose it again, changed or as it reads";
let count = 0;

/** The dispatcher's `start` of GEN-7, not waited for. */
const starting = (workflows: Service) =>
  Effect.map(
    workflows.start(
      "loop-dispatcher-start",
      { ...mine, ticket: URL_7 },
      { idempotencyKey: `start/${++count}/` },
    ),
    ({ runId }) => runId,
  );
/** What the dispatcher's start `runId` came to. */
const cameTo = (workflows: Service, runId: string) =>
  workflows
    .waitFor(runId, (run) => ENDED.includes(run.status))
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.map((run) => run.detail),
    );
const startTicket = (workflows: Service) =>
  Effect.flatMap(starting(workflows), (runId) => cameTo(workflows, runId));

/** Proposes GEN-7 as `body` reads; the card's run, once it asks. */
const propose = (workflows: Service, body = BODY) =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(
      "loop-dispatcher-propose",
      { ...mine, title: TITLE, body, ticket: URL_7 },
      { idempotencyKey: `${keys.dispatcherProposals(mine.projectId)}${++count}/` },
    );
    yield* workflows
      .waitFor(runId, (run) => run.status === "waiting" && run.detail === "proposal")
      .pipe(Effect.timeout("30 seconds"));
    return runId;
  });
const sayYes = (workflows: Service, runId: string) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      "proposal",
      { choice: "Yes", asking: questions[0]?.asking ?? "" },
      { label: "test", sessionId: "owner-session" },
    );
    return yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
  });
const approve = (workflows: Service, body = BODY) =>
  Effect.flatMap(propose(workflows, body), (runId) => sayYes(workflows, runId));

/** GEN-7's runs, the first one first. */
const runsOf = (workflows: Service) =>
  Effect.map(workflows.list({ limit: 100 }), (runs) =>
    runs.filter((run) => run.workflow === "stand-in-picked").toReversed(),
  );
/** Has GEN-7's last run go on as `how` says, until it is there. */
const goesOn = (workflows: Service, how: string) =>
  Effect.gen(function* () {
    const runId = (yield* runsOf(workflows)).at(-1)?.runId ?? "";
    yield* workflows
      .waitFor(runId, (run) => run.status === "waiting" && run.detail === "hold")
      .pipe(Effect.timeout("30 seconds"));
    yield* workflows.signal({ runId, wait: "hold" }, how, { id: `goes-on/${++count}` });
    return yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status) || run.detail === "merge/1")
      .pipe(Effect.timeout("30 seconds"));
  });

const dispatching = (w: World) =>
  Effect.gen(function* () {
    w.file({ key: "GEN-7", title: TITLE, body: "" });
    yield* w.watch;
    yield* w.restsAt("events/2");
  });

/** Runs `body` on a server with GEN-7 filed and the project's dispatcher on. */
const served = <A, E>(
  w: World,
  body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>,
) =>
  w.run(
    Effect.gen(function* () {
      yield* w.migrate;
      yield* w.serve(
        Effect.gen(function* () {
          yield* dispatching(w);
          yield* body(yield* Workflows.Workflows);
        }),
      );
    }),
  );

/** `use` with GitHub's stand-in up. */
const withGitHub = async (
  use: (github: Awaited<ReturnType<typeof fakeGitHub>>) => Promise<unknown>,
) => {
  const github = await fakeGitHub();
  try {
    await use(github);
  } finally {
    github.close();
  }
};

/** A pull request GEN-7's run number `attempt` left. */
const pull = (attempt: number, over: { state?: "open" | "closed"; merged?: boolean } = {}) => ({
  number: 40 + attempt,
  state: "open" as const,
  merged: false,
  head: sha(`run ${attempt}`),
  headRef: branchOf({ ...sample, ...issue }, attempt),
  headRepo: REPO,
  base: "main",
  ...over,
});

/** A world whose watcher watches GEN-7's runs, and reads the tracker every look. */
const watched = (github: Awaited<ReturnType<typeof fakeGitHub>>) =>
  world(
    { runs: 2, wakes: 60 },
    { github: github.config, watches: "stand-in-picked", trackerEvery: 0 },
  );
/** The watcher's next look in `w`, once served, and the message it makes. */
const looking = (w: World) => {
  let n = 2;
  return Effect.gen(function* () {
    expect((yield* w.watch).status).toBe("completed");
    yield* w.restsAt(`events/${++n}`);
    return wakes(w.turns).at(-1)?.prompt ?? "";
  });
};
/** Has GEN-7's first run end without a merge and starts its second. */
const startedAgain = (workflows: Service) =>
  Effect.gen(function* () {
    yield* approve(workflows);
    yield* startTicket(workflows);
    yield* goesOn(workflows, "stop: declined: too vague");
    yield* approve(workflows);
    expect(yield* startTicket(workflows)).toBe("Started GEN-7 again");
  });

describe("starting a ticket again", () => {
  it("starts once for each Yes given after its last run ended, and never on an older one", () =>
    withGitHub(async (github) => {
      const w = world({ runs: 2, wakes: 6 }, { github: github.config });
      const told: Array<string | null> = [];
      let card: unknown;
      let runs: ReadonlyArray<string> = [];
      github.state.pulls.set(41, pull(1));
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          told.push(yield* startTicket(workflows));
          yield* goesOn(workflows, "stop: declined: it doesn't say [which](https://x.test) cart");
          // The Yes it started on doesn't start it again.
          told.push(yield* startTicket(workflows));
          // Proposed again as it reads: a new Yes is all it needs.
          const asked = yield* propose(workflows);
          card = (yield* workflows.get(asked)).questions[0]?.request;
          yield* sayYes(workflows, asked);
          told.push(yield* startTicket(workflows));
          told.push(yield* startTicket(workflows));
          yield* goesOn(workflows, "stop: no approval in 5 rounds");
          told.push(yield* startTicket(workflows));
          yield* approve(workflows, "It drops the last item of a full cart.");
          told.push(yield* startTicket(workflows));
          runs = (yield* runsOf(workflows)).map((run) =>
            run.endedAt === null ? "going" : run.status,
          );
          const stored = yield* workflows.stored(APPROVAL);
          expect(stored[0]?.value).toMatchObject({ used: keys.ticketRun("example", issue, 3) });
        }),
      );
      expect(told).toEqual([
        "Started GEN-7",
        NEEDS_YES,
        "Started GEN-7 again",
        "Not started: GEN-7's run is already going",
        NEEDS_YES,
        "Started GEN-7 again",
      ]);
      expect(runs).toEqual(["stopped", "stopped", "going"]);
      expect(card).toMatchObject({
        choiceDetails: [
          {
            description:
              "Change it as written; the dispatcher may then start it again, in a new pull request. An earlier one stays as it is.",
          },
          {},
        ],
        data: {
          body: `GEN-7 ran before, and that run stopped: \` declined: it doesn't say [which](https://x.test) cart \`\n\n\`\`\`\n${TITLE}\n\n${BODY}\n\`\`\``,
        },
      });
      // The start itself writes nothing on GitHub.
      expect(github.state.comments.size).toBe(0);
    }));

  it("lets a standing permit start a ticket the first time only", async () => {
    const warden = await permittingWarden();
    const told: Array<string | null> = [];
    try {
      const w = world({ runs: 2, wakes: 6 }, { warden: warden.port });
      await served(
        w,
        Effect.fn(function* (workflows) {
          told.push(yield* startTicket(workflows));
          yield* goesOn(workflows, "stop: declined: too vague");
          told.push(yield* startTicket(workflows));
        }),
      );
    } finally {
      warden.close();
    }
    expect(told).toEqual(["Started GEN-7", NEEDS_YES]);
  });

  it("says on the card that a run going gets the change, when it is one that looks", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const cards: Array<unknown> = [];
    await served(
      w,
      Effect.fn(function* (workflows) {
        const card = Effect.fn(function* (body: string) {
          const asked = yield* propose(workflows, body);
          const request = (yield* workflows.get(asked)).questions[0]?.request;
          cards.push((request as { choiceDetails: ReadonlyArray<unknown> }).choiceDetails[0]);
        });
        yield* approve(workflows);
        yield* startTicket(workflows);
        // One from before runs looked has no mark.
        yield* card("It drops every item.");
        const [run] = yield* runsOf(workflows);
        yield* workflows.storeSet(keys.followsTicket(run!.runId), true);
        yield* card("It drops half the items.");
        yield* goesOn(workflows, "stop: declined: too vague");
        yield* card("It drops no item.");
      }),
    );
    expect(cards).toMatchObject([
      { description: "Change it as written; the run going now keeps the text it began with." },
      {
        description:
          "Change it as written; the run going now gets it before its next review, fix or merge.",
      },
      { description: expect.stringContaining("the dispatcher may then start it again") },
    ]);
  });

  it("says that a run on the tracker the project had before keeps its text", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let card: unknown;
    await served(
      w,
      Effect.fn(function* (workflows) {
        const before = { ...sample, ...issue, displayKey: "GEN-7", url: URL_7 };
        const { runId } = yield* workflows.start(
          "stand-in-picked",
          { project: "example", issue: before },
          {
            idempotencyKey: keys.ticketRun("example", issue),
            subject: issueReference({ ...before, tracker: IssueTrackerKind.make("before") }),
          },
        );
        yield* workflows.storeSet(keys.followsTicket(runId), true);
        const asked = yield* propose(workflows, "It drops every item.");
        card = (yield* workflows.get(asked)).questions[0]?.request;
      }),
    );
    expect(card).toMatchObject({
      choiceDetails: [
        { description: "Change it as written; the run going now keeps the text it began with." },
        {},
      ],
    });
  });

  it("counts a Yes from when the owner gave it, not from when it was kept", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let told: string | null = null;
    await served(
      w,
      Effect.fn(function* (workflows) {
        yield* approve(workflows);
        yield* startTicket(workflows);
        // Said while the run goes, but the tracker takes the change only after it ended.
        const asked = yield* propose(workflows, "It drops every item.");
        expect((yield* workflows.get(asked)).questions[0]?.request).toMatchObject({
          data: {
            body: expect.stringContaining(
              "GEN-7's run is still going: a Yes given before it ends doesn't start it again.\n\n```",
            ),
          },
        });
        w.readOnly(true);
        expect((yield* sayYes(workflows, asked)).status).toBe("paused");
        yield* goesOn(workflows, "stop: declined: too vague");
        w.readOnly(false);
        yield* workflows.resume(asked);
        const kept = yield* workflows
          .waitFor(asked, (run) => run.status === "completed")
          .pipe(Effect.timeout("30 seconds"));
        expect(kept.detail).toBe("Changed GEN-7, approved");
        told = yield* startTicket(workflows);
      }),
    );
    expect(told).toBe(NEEDS_YES);
  });

  it("takes no Yes kept before the time of its answer was, however late it was kept", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let told: string | null = null;
    await served(
      w,
      Effect.fn(function* (workflows) {
        yield* approve(workflows);
        yield* startTicket(workflows);
        yield* goesOn(workflows, "stop: declined: too vague");
        yield* workflows.storeSet(APPROVAL, {
          url: URL_7,
          title: TITLE,
          body: BODY,
          sessionId: "owner-session",
          at: "2999-01-01T00:00:00.000Z",
        });
        told = yield* startTicket(workflows);
      }),
    );
    expect(told).toBe(NEEDS_YES);
  });

  it("starts nothing while a run is paused or asks", async () => {
    const told: Array<string | null> = [];
    for (const [how, status] of [
      ["fail", "paused"],
      ["ask", "waiting"],
    ] as const) {
      const w = world({ runs: 2, wakes: 6 });
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          expect((yield* goesOn(workflows, how)).status).toBe(status);
          yield* approve(workflows);
          told.push(yield* startTicket(workflows));
          expect(yield* runsOf(workflows)).toHaveLength(1);
        }),
      );
    }
    expect(told).toEqual(Array(2).fill("Not started: GEN-7's run is already going"));
  });

  it("never starts a merged ticket again, whichever run's pull request merged", () =>
    withGitHub(async (github) => {
      const told: Array<string | null> = [];
      // Its run merged it.
      const merged = world({ runs: 2, wakes: 6 }, { github: github.config });
      await served(
        merged,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* goesOn(workflows, "end");
          const asked = yield* propose(workflows);
          expect((yield* workflows.get(asked)).questions[0]?.request).toMatchObject({
            data: { body: expect.stringContaining("that run merged its pull request") },
          });
          yield* sayYes(workflows, asked);
          told.push(yield* startTicket(workflows));
        }),
      );
      // Merged by hand after its run stopped, and still after a second run left another open.
      const byHand = world({ runs: 2, wakes: 6 }, { github: github.config });
      await served(
        byHand,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* goesOn(workflows, "stop: the owner held the merge");
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* goesOn(workflows, "stop: the owner held the merge");
          github.state.pulls.set(41, pull(1, { state: "closed", merged: true }));
          github.state.pulls.set(42, pull(2));
          yield* approve(workflows);
          told.push(yield* startTicket(workflows));
          expect(yield* runsOf(workflows)).toHaveLength(2);
        }),
      );
      expect(told).toEqual([
        "Not started: GEN-7's run merged its pull request, so it doesn't start again",
        "Not started: GEN-7's pull request #41 is merged, so it doesn't start again",
      ]);
    }));

  it("finds a merge from a run the server no longer lists", () =>
    withGitHub(async (github) => {
      const w = world({ runs: 2, wakes: 6 }, { github: github.config });
      github.state.pulls.set(41, pull(1, { state: "closed", merged: true }));
      let told: string | null = null;
      await served(
        w,
        Effect.fn(function* (workflows) {
          // Only the second run is listed, as once the server pruned the first.
          yield* workflows.start(
            "stand-in-picked",
            { project: "example", issue: { ...sample, ...issue }, attempt: 2 },
            { idempotencyKey: keys.ticketRun("example", issue, 2) },
          );
          yield* goesOn(workflows, "stop: declined: too vague");
          yield* approve(workflows);
          told = yield* startTicket(workflows);
        }),
      );
      expect(told).toBe(
        "Not started: GEN-7's pull request #41 is merged, so it doesn't start again",
      );
    }));

  it("doesn't start again while GitHub can't say whether it merged", async () => {
    const w = world({ runs: 2, wakes: 6 });
    await served(
      w,
      Effect.fn(function* (workflows) {
        yield* approve(workflows);
        yield* startTicket(workflows);
        yield* goesOn(workflows, "stop: declined: too vague");
        yield* approve(workflows);
        const run = yield* workflows
          .waitFor(yield* starting(workflows), (now) => ENDED.includes(now.status))
          .pipe(Effect.timeout("30 seconds"));
        expect(run.status).toBe("paused");
        expect(yield* runsOf(workflows)).toHaveLength(1);
        // The Yes is still there for a later start.
        expect((yield* workflows.stored(APPROVAL))[0]?.value).not.toHaveProperty("used");
      }),
    );
  });

  it("starts one run from two starts at once", () =>
    withGitHub(async (github) => {
      const w = world({ runs: 5, wakes: 6 }, { github: github.config });
      let told: ReadonlyArray<string | null> = [];
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* goesOn(workflows, "stop: declined: too vague");
          yield* approve(workflows);
          told = yield* Effect.all([startTicket(workflows), startTicket(workflows)], {
            concurrency: "unbounded",
          });
          expect(yield* runsOf(workflows)).toHaveLength(2);
        }),
      );
      expect(told.toSorted()).toEqual([
        "Not started: GEN-7's run is already going",
        "Started GEN-7 again",
      ]);
    }));

  it.each([
    ["before it took the Yes", false, false, "Started GEN-7 again"],
    ["once it took the Yes", true, false, "Started GEN-7 again"],
    ["once it started the run", true, true, "Not started: GEN-7's run is already going"],
  ])("starts one run when the server restarts %s", (_, took, started, outcome) =>
    withGitHub(async (github) => {
      const w = world({ runs: 5, wakes: 6 }, { github: github.config });
      const second = keys.ticketRun("example", issue, 2);
      let run = "";
      let told: string | null = null;
      await w.run(
        Effect.gen(function* () {
          yield* w.migrate;
          yield* w.serve(
            Effect.gen(function* () {
              yield* dispatching(w);
              const workflows = yield* Workflows.Workflows;
              yield* approve(workflows);
              yield* startTicket(workflows);
              yield* goesOn(workflows, "stop: declined: too vague");
              yield* approve(workflows);
              // The step is cut off by the restart, having got as far as the case says.
              const held = w.hang();
              run = yield* starting(workflows);
              yield* Effect.promise(() => held);
              if (took) {
                const kept = (yield* workflows.stored(APPROVAL))[0]?.value as object;
                yield* workflows.storeSet(APPROVAL, { ...kept, used: second });
              }
              if (started) {
                yield* workflows.start(
                  "stand-in-picked",
                  { project: "example", issue: { ...sample, ...issue }, attempt: 2 },
                  { idempotencyKey: second },
                );
              }
            }),
          );
          w.answers();
          yield* w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              told = yield* cameTo(workflows, run);
              expect(yield* runsOf(workflows)).toHaveLength(2);
              expect(yield* startTicket(workflows)).toBe(
                "Not started: GEN-7's run is already going",
              );
            }),
          );
        }),
      );
      expect(told).toBe(outcome);
    }),
  );

  it("counts the ticket as waiting only between its last run's end and the next one's start", () =>
    withGitHub(async (github) => {
      const w = watched(github);
      const looks = looking(w);
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          expect(yield* looks).toContain("no ready ticket is left");
          yield* goesOn(workflows, "stop: declined: too vague");
          // Ended, with no Yes since: nothing waits for a start.
          const ended = yield* looks;
          expect(ended).toContain('stopped. It said: "declined: too vague".');
          expect(ended).not.toContain("wait without a run");
          yield* approve(workflows);
          expect(yield* looks).toContain("(0 of 2 going, 1 waiting)");
          yield* startTicket(workflows);
          expect(yield* looks).toContain(
            "(1 of 2) than the owner's number, and no ready ticket is left",
          );
        }),
      );
    }));

  it("tells the dispatcher of the new run's question and end as of any other's", () =>
    withGitHub(async (github) => {
      const w = watched(github);
      const looks = looking(w);
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* startedAgain(workflows);
          yield* looks;
          yield* goesOn(workflows, "ask");
          expect(yield* looks).toContain('asks the owner a question. It reads: "Merge it?"');
          const run = (yield* runsOf(workflows)).at(-1)!;
          yield* workflows.cancel(run.runId, "The owner cancelled it");
          expect(yield* looks).toContain('was cancelled. It said: "The owner cancelled it".');
        }),
      );
    }));

  it("tells the dispatcher of the new run's pause as of any other's", () =>
    withGitHub(async (github) => {
      const w = watched(github);
      const looks = looking(w);
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* startedAgain(workflows);
          yield* looks;
          yield* goesOn(workflows, "fail");
          expect(yield* looks).toContain("paused for the 1st time, because a step failed.");
        }),
      );
    }));

  it("never takes a dispatcher's question for a run of the ticket it is about", () =>
    withGitHub(async (github) => {
      const w = world(
        { runs: 1, wakes: 60 },
        { github: github.config, watches: "stand-in-picked", trackerEvery: 0 },
      );
      const second = keys.ticketRun("example", issue, 2);
      await served(
        w,
        Effect.fn(function* (workflows) {
          /** Asks about GEN-7 under `key`, until the question is `status`. */
          const asks = (key: string, status: string) =>
            Effect.gen(function* () {
              const { runId } = yield* workflows.start(
                "loop-dispatcher-ask",
                {
                  ...mine,
                  title: "Which cart?",
                  question: "The ticket doesn't say.",
                  choices: [
                    { label: "The full one", does: "It is fixed there." },
                    { label: "Both", does: "It is fixed in each." },
                  ],
                  ticket: URL_7,
                },
                { idempotencyKey: key },
              );
              yield* workflows
                .waitFor(runId, (run) => run.status === status)
                .pipe(Effect.timeout("30 seconds"));
            });
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* w.watch;
          yield* w.restsAt("events/3");
          yield* goesOn(workflows, "stop: declined: which cart?");
          // One open as the server asks it, and one that ended under the ticket's next key itself.
          yield* asks(`${keys.dispatcherQuestions(mine.projectId)}1/`, "waiting");
          yield* asks(second, "stopped");
          yield* approve(workflows);
          yield* w.watch;
          yield* w.restsAt("events/4");
          const told = wakes(w.turns).at(-1)?.prompt ?? "";
          expect(told).toContain("(0 of 1 going, 1 waiting)");
          expect(told).not.toContain("Question: ");
          // The open question takes no place, and the ticket's next run is its second.
          expect(yield* startTicket(workflows)).toBe("Started GEN-7 again");
          expect((yield* workflows.stored(APPROVAL))[0]?.value).toMatchObject({ used: second });
          expect(yield* runsOf(workflows)).toHaveLength(2);
        }),
      );
    }));

  it("doesn't count a merged ticket as waiting, whatever the owner said since", async () => {
    const w = world({ runs: 2, wakes: 60 }, { watches: "stand-in-picked", trackerEvery: 0 });
    await served(
      w,
      Effect.fn(function* (workflows) {
        yield* approve(workflows);
        yield* startTicket(workflows);
        yield* goesOn(workflows, "end");
        yield* approve(workflows);
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    expect(wakes(w.turns).at(-1)?.prompt).toContain("no ready ticket is left");
  });

  it("doesn't count a ticket edited since the Yes as waiting", async () => {
    const w = world({ runs: 2, wakes: 60 }, { watches: "stand-in-picked", trackerEvery: 0 });
    await served(
      w,
      Effect.fn(function* (workflows) {
        yield* approve(workflows);
        yield* startTicket(workflows);
        yield* goesOn(workflows, "stop: declined: too vague");
        yield* approve(workflows);
        w.tickets.get(URL_7)!.body = "It drops every item.";
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    expect(wakes(w.turns).at(-1)?.prompt).toContain("no ready ticket is left");
  });

  it("tells how a run ended when the next one started before the watcher looked", () =>
    withGitHub(async (github) => {
      const w = world(
        { runs: 2, wakes: 60 },
        { github: github.config, watches: "stand-in-picked", newest: 1 },
      );
      await served(
        w,
        Effect.fn(function* (workflows) {
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* w.watch;
          yield* w.restsAt("events/3");
          yield* goesOn(workflows, "stop: declined: too vague");
          yield* approve(workflows);
          yield* startTicket(workflows);
          yield* w.watch;
          yield* w.restsAt("events/4");
        }),
      );
      expect(wakes(w.turns).at(-1)?.prompt).toContain('stopped. It said: "declined: too vague".');
    }));
});
