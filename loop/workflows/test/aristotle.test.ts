// How the client reads the Aristotle CLI's replies, against the fake CLI: no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import "./globals.ts";
import * as aristotle from "../lib/aristotle.ts";
import { type FakeTask, installAristotle } from "./harness.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const proved: FakeTask = {
  result: { status: "COMPLETE", summary: "", properties: [{ name: "p", outcome: "proved" }] },
};

/** The fake with `script`, gone after the test, and what came of sending it `src/a.c`. */
const sending = Effect.fn("sending")(function* (
  script: ReadonlyArray<FakeTask>,
  options: Omit<Parameters<typeof installAristotle>[1], "script"> = {},
) {
  const folder = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-aristotle-"))),
    (made) => Effect.sync(() => NodeFS.rmSync(made, { recursive: true, force: true })),
  );
  const fake = installAristotle(folder, { script, ...options });
  const upload = NodePath.join(folder, "upload");
  NodeFS.mkdirSync(NodePath.join(upload, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(upload, "src", "a.c"), "int a;\n");
  const sent = yield* aristotle.submit(fake.config, {
    folder: upload,
    prompt: "Prove it.",
    name: "loop test",
  });
  return { config: fake.config, sent, upload, read: fake.read };
});

/** The same, where it started. */
const started = Effect.fn("started")(function* (...args: Parameters<typeof sending>) {
  const { sent, ...run } = yield* sending(...args);
  if (sent.state !== "started") return yield* Effect.die(`The fake didn't start: ${sent.state}`);
  return { ...run, project: sent.project, task: sent.task };
});

/** Two proofs in one conversation project: the first at its end, and the second sent. */
const continued = Effect.fn("continued")(function* (
  first: FakeTask,
  second: FakeTask,
  options: Parameters<typeof started>[1] = {},
) {
  const run = yield* started([first, second], { conversation: "new", ...options });
  const { config, project, upload } = run;
  const ended = yield* aristotle.watch(config, project, run.task, 5000);
  if (ended.state !== "ended") return yield* Effect.die(`The first didn't end: ${ended.state}`);
  const before: aristotle.Before = {
    properties: (yield* aristotle.propertiesOf(config, project))!,
    questions: yield* aristotle.openIds(config, project, run.task),
    updated: ended.result.updated,
  };
  const sent = yield* aristotle.continueProject(config, project, {
    folder: upload,
    prompt: "Prove it again.",
    count: 1,
  });
  if (sent.state !== "started") return yield* Effect.die(`It didn't go on: ${sent.state}`);
  const watch = (than: aristotle.Before = before) =>
    aristotle.watch(config, project, sent.task, 5000, than);
  const answer = (than: aristotle.Before = before) =>
    aristotle.answerWorking(config, project, sent.task, "q-1", "So.", than);
  return { ...run, before, watch, answer };
});

describe("Aristotle's CLI, as the client reads it", () => {
  it.live("reads an ended run whose properties couldn't be read as still going, then again", () =>
    Effect.gen(function* () {
      const run = yield* started([{ ...proved, unreadFor: 1 }]);
      const watch = aristotle.watch(run.config, run.project, run.task, 5000);
      expect(yield* watch).toEqual({ state: "running" });
      const again = yield* watch;
      expect(again.state === "ended" && again.result.properties.map((p) => p.name)).toEqual(["p"]);
    }),
  );

  it.live("cuts what it says of a refuted property once all that hides in it is spelled out", () =>
    Effect.gen(function* () {
      const hidden = "\u202e".repeat(5_000);
      const run = yield* started([
        {
          ...proved,
          hold: true,
          progress: [
            [
              {
                name: `p${hidden}`,
                outcome: "refuted",
                states: hidden,
                evidence_message: hidden,
                at: `src/${hidden}.c`,
                paths: Array.from({ length: 9 }, () => hidden),
              },
            ],
          ],
        },
      ]);
      yield* aristotle.watch(run.config, run.project, run.task, 1000);
      const [only] = (yield* aristotle.standing(run.config, run.project))!;
      const { states, why, at, paths, morePaths } = only!.refutation!;
      expect([only!.name, states, why, at!].map(({ length }) => length)).toEqual([
        160, 800, 1_500, 200,
      ]);
      expect(paths.map(({ length }) => length)).toEqual([200, 200, 200, 200, 200]);
      expect(morePaths).toBe(4);
      expect(JSON.stringify(only)).not.toContain("\u202e");
      expect(why).toMatch(/^<U\+202E><U\+202E>.*…$/);
    }),
  );

  it.live.each([
    ["the site has no such page", undefined, null],
    ["it lists no run yet", {}, null],
    ["it gives no number", { "t-1": null }, null],
    ["it gives one below nothing", { "t-1": -1 }, null],
    ["another run there has no number", { "t-1": 20_000, other: null }, null],
    ["it answers something else", "<html>Sign in</html>", null],
    ["it has the run's own", { other: 50_000, "t-1": 0 }, { credits: 0, of: "run" }],
    ["one run alone is there, by another id", { one: 20_000 }, { credits: 20_000, of: "run" }],
    [
      "several are, by other ids",
      { one: 12_340_000, two: 10_000 },
      { credits: 12_350_000, of: "project" },
    ],
  ] as const)("reads what a run has cost when %s", ([, cost, read]) =>
    Effect.gen(function* () {
      const costs = cost === undefined ? {} : { costs: [cost] };
      const run = yield* started([{ ...proved, hold: true }], costs);
      const { config, project, task } = run;
      expect(yield* aristotle.costSoFar(config, project, task, true)).toEqual(read);
      // In a project that had runs before, one alone by another id may be one of those.
      if (cost !== undefined && typeof cost !== "string" && "one" in cost) {
        expect((yield* aristotle.costSoFar(config, project, task, false))?.of).toBe("project");
      }
      // Of this project alone, and by no call of the CLI that could start anything.
      expect(new Set(run.read()?.costsAsked)).toEqual(new Set([project]));
    }),
  );

  it.live("says a conversation project's cost is the project's once it had runs before", () =>
    Effect.gen(function* () {
      const row = { run_id: "p-1", credits: 20_000 };
      const costs = [{ "p-1": 20_000 }, { "p-1": 20_000 }, JSON.stringify({ runs: [row, row] })];
      const run = yield* started([{ ...proved, hold: true }], { conversation: "new", costs });
      expect([run.project, run.task]).toEqual(["p-1", "p-1"]);
      const read = (alone: boolean) =>
        aristotle.costSoFar(run.config, run.project, run.task, alone);
      expect(yield* read(true)).toEqual({ credits: 20_000, of: "run" });
      expect(yield* read(false)).toEqual({ credits: 20_000, of: "project" });
      expect(yield* read(true)).toEqual({ credits: 40_000, of: "project" });
    }),
  );

  const HALF = { name: "q", outcome: "in_progress" };
  const asks = (of: object) => ({ questions: [{ id: "q-1", content: "Why?", ...of }] });
  const stopped = (of: object) => ({ endsAsking: 0, ...asks(of) });
  it.live.each([
    // What a watch finds of it, so what there is to take a card back for, and how it stands for its
    // dispatcher, who also hears of an end whose properties can't be read yet.
    ["works on", { hold: true }, "running", null, "going"],
    ["asks as it works", { hold: true, ...asks({}) }, "asked", "asked", "going"],
    [
      "asks without saying that it waits",
      { hold: true, ...asks({ state: "" }) },
      "asked",
      "asked",
      "going",
    ],
    ["asks a question without an id", { hold: true, ...asks({ id: "" }) }, "asked", null, "going"],
    ["stopped for an answer", stopped({}), "asked", "asked", "going"],
    [
      "stopped for an answer it takes no more",
      stopped({ state: "UNANSWERED" }),
      "asked",
      null,
      "going",
    ],
    ["stopped for a question without an id", stopped({ id: "" }), "asked", null, "going"],
    ["ended with a property undecided", { endsAtLook: 1 }, "ended", "ended", "ended"],
    ["ended, its properties unread", { endsAtLook: 1, unreadFor: 9 }, "running", null, "ended"],
    [
      "paused",
      { hold: true, pauses: [{ looks: 9, summary: "", properties: [HALF] }] },
      "paused",
      "paused",
      "paused",
    ],
  ] as const)(
    "finds the news a watch would of a run that %s",
    ([, script, watched, news, stands]) =>
      Effect.gen(function* () {
        const run = yield* started(
          [{ result: { status: "COMPLETE", summary: "", properties: [HALF] }, ...script }],
          { conversation: "new" },
        );
        const { config, project, task } = run;
        const look = (handled: ReadonlyArray<string>) =>
          aristotle.newsOf(config, project, task, undefined, handled);
        expect(yield* look([])).toBe(news);
        expect((yield* aristotle.watch(config, project, task, 1000)).state).toBe(watched);
        expect(yield* look(["q-1"])).toBe(news === "asked" ? null : news);
        expect((yield* aristotle.liveNow(config, project, task))?.stands).toBe(stands);
      }),
  );

  it.live(
    "finds no news in the last run's end while a project that goes again still shows it",
    () =>
      Effect.gen(function* () {
        const run = yield* continued(proved, { hold: true });
        const { config, project, before } = run;
        const look = aristotle.newsOf(config, project, project, before, []);
        expect(yield* look).toBeNull();
        // Ended, but not since `before`.
        const over = { ...before, updated: "9999-01-01T00:00:00.000Z" };
        const ended = yield* continued(proved, { ...proved, endsAtLook: 1 });
        const at = (than: aristotle.Before) =>
          aristotle.newsOf(ended.config, ended.project, ended.project, than, []);
        expect([yield* at(over), yield* at(ended.before)]).toEqual([null, "ended"]);
      }),
  );

  it.live("tells a finished proof with a question open from one that waits for the answer", () =>
    Effect.gen(function* () {
      const kept = { name: "p", outcome: "proved" };
      for (const [status, summary, properties, stands] of [
        ["COMPLETE", "All done.", [kept, { name: "q", outcome: "refuted" }], "ended"],
        // Every property decided, with no closing reply.
        ["COMPLETE", "", [kept, { name: "q", outcome: "unresolved" }], "ended"],
        // One the CLI doesn't know the outcome of: then the closing reply tells.
        ["COMPLETE", "All done.", [kept, { name: "q", outcome: "unknown" }], "ended"],
        ["COMPLETE", "", [kept, { name: "q", outcome: "unknown" }], "asked"],
        ["COMPLETE", "I asked.", [kept, { name: "q", outcome: "in_progress" }], "asked"],
        ["COMPLETE", "I asked.", [], "asked"],
        ["COMPLETE_WITH_ERRORS", "", [], "ended"],
      ] as const) {
        const run = yield* started(
          [
            {
              result: { status, summary, properties },
              questions: [{ id: "q-1", content: "Why?" }],
              endsAsking: 0,
            },
          ],
          { conversation: "new" },
        );
        const watched = yield* aristotle.watch(run.config, run.project, run.task, 5000);
        expect([status, summary, properties, watched.state]).toEqual([
          status,
          summary,
          properties,
          stands,
        ]);
        if (watched.state === "ended") expect(watched.result.left).toEqual(["Why?"]);
        // An answer goes by the same rule.
        const { config, project, task } = run;
        expect(yield* aristotle.answerWorking(config, project, task, "q-1", "So.")).toBe(
          stands === "ended" ? "ended" : "answered",
        );
      }
    }),
  );

  it.live("tells a paused proof, and why it paused, from an ended one", () =>
    Effect.gen(function* () {
      for (const [summary, scope, why] of [
        ["Aristotle paused because your organization ran out of credits.", undefined, "credits"],
        ["Paused.", "organization", "credits"],
        ["Aristotle paused: you reached your monthly credit budget.", undefined, "budget"],
        ["Paused.", "member", "budget"],
        ["Aristotle paused at a credit check-in after using 500 credits.", undefined, "check-in"],
        ["Paused.", undefined, null],
      ] as const) {
        const { config, project, task } = yield* started(
          [
            {
              ...proved,
              pauses: [
                {
                  looks: 4,
                  summary,
                  ...(scope === undefined ? {} : { scope }),
                  properties: [{ name: "p", outcome: "in_progress" }],
                },
              ],
            },
          ],
          { conversation: "new" },
        );
        const watch = aristotle.watch(config, project, task, 5000);
        const paused = yield* watch;
        if (paused.state !== "paused") return yield* Effect.die(`It reads as ${paused.state}`);
        expect([summary, scope, paused.why]).toEqual([summary, scope, why]);
        expect(paused.result.properties.map(({ name }) => name)).toEqual(["p"]);
        // No answer goes to it, as that would set it going.
        expect(yield* aristotle.answerWorking(config, project, task, "q-1", "So.")).toBe("paused");
        const { updated } = paused.result;
        expect(yield* aristotle.wentOn(config, project, task, updated)).toBe(false);
        // The fourth look is the last that finds it paused.
        expect(yield* aristotle.wentOn(config, project, task, updated)).toBe(false);
        expect(yield* aristotle.wentOn(config, project, task, updated)).toBe(true);
        expect((yield* watch).state).toBe("ended");
      }
    }),
  );

  it.live(
    "tells a pause's look that fails for good from one that passes, as the next watch does",
    () =>
      Effect.gen(function* () {
        for (const [code, went, known] of [
          [2, null, "fails"],
          [3, false, "running"],
          [4, null, "fails"],
          [5, null, "fails"],
          [6, false, "running"],
        ] as const) {
          const { config, project, task } = yield* started(
            [
              {
                ...proved,
                pauses: [
                  {
                    looks: 9,
                    summary: "Paused.",
                    properties: [],
                    exits: { 2: code, 3: code, 4: code },
                  },
                ],
              },
            ],
            { conversation: "new" },
          );
          const watch = (seen?: boolean) =>
            aristotle.watch(config, project, task, 5000, undefined, seen).pipe(
              Effect.map(({ state }) => state),
              Effect.orElseSucceed(() => "fails"),
            );
          expect(yield* watch()).toBe("paused");
          expect([code, yield* aristotle.wentOn(config, project, task, null)]).toEqual([
            code,
            went,
          ]);
          expect([code, yield* watch(true)]).toEqual([code, known]);
          // A run just started may not be there yet.
          if (code === 4) expect(yield* watch()).toBe("running");
        }
      }),
  );

  it.live("says whether there are credits left, or nothing where it can't tell", () =>
    Effect.gen(function* () {
      for (const [credits, left] of [
        [0, "none"],
        [1, "some"],
        ["out_of_credits", "none"],
        ["low", "some"],
        ["disabled", null],
        ["unread", null],
      ] as const) {
        const { config } = yield* started([proved], { credits: [credits] });
        expect([credits, yield* aristotle.creditsLeft(config)]).toEqual([credits, left]);
      }
    }),
  );

  it.live("counts no proof as finished by its old reply and results once it works again", () =>
    Effect.gen(function* () {
      const questions = ["q-1", "q-2"].map((id) => ({ id, content: `${id}?` }));
      const result = { ...proved.result!, summary: "All done." };
      const run = yield* started([{ result, questions, endsAsking: 0 }], { conversation: "new" });
      const watch = aristotle.watch(run.config, run.project, run.task, 1000);
      expect((yield* watch).state).toBe("ended");
      // As someone answering on Aristotle's page would, or this workflow before it checked.
      expect(yield* aristotle.answer(run.config, run.project, "q-1", "So.")).toBe("answered");
      expect(yield* watch).toMatchObject({ state: "asked", questions: [{ id: "q-2" }] });
      const { config, project, task } = run;
      expect(yield* aristotle.answerWorking(config, project, task, "q-2", "So.")).toBe("answered");
      expect((yield* watch).state).toBe("running");
    }),
  );

  it.live("says what a proof left open, less the questions an earlier one did", () =>
    Effect.gen(function* () {
      const asked = [{ id: "q-1", content: "Why?" }];
      const result = { ...proved.result!, status: "OUT_OF_BUDGET" };
      for (const [conversation, questions, left] of [
        [true, [], ["Why?"]],
        [true, ["q-1"], []],
        // Unknown what was open before: nothing is said rather than another proof's question.
        [true, null, undefined],
        [false, null, ["Why?"]],
      ] as const) {
        const run = yield* started(
          [{ result, questions: asked, endsAsking: 0 }],
          conversation ? { conversation: "new" } : {},
        );
        expect(yield* aristotle.openIds(run.config, run.project, run.task)).toEqual(["q-1"]);
        const { config, project, task } = run;
        const watched = yield* aristotle.watch(config, project, task, 5000, {
          properties: [],
          questions,
        });
        expect(watched.state === "ended" && watched.result.left).toEqual(left);
      }
    }),
  );

  // What the first proof left: every property decided, and a question of its own.
  const FIRST: FakeTask = {
    result: {
      status: "COMPLETE",
      summary: "All done.",
      properties: [
        { name: "p", outcome: "proved" },
        { name: "q", outcome: "refuted", evidence_message: "n = 8" },
      ],
    },
    questions: [{ id: "q-0", content: "Before?" }],
    endsAsking: 0,
  };
  const asking = { questions: [{ id: "q-1", content: "Why?" }], endsAsking: 0 };
  const ending = (properties: NonNullable<FakeTask["result"]>["properties"], summary = "") => ({
    result: { status: "COMPLETE", summary, properties },
  });

  it.live("judges a second proof by the properties it changed itself", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, FakeTask, "asked" | "ended"]> = [
        ["stops to ask before it states any", { ...asking, ...ending([]) }, "asked"],
        [
          "stops with a new one open",
          { ...asking, ...ending([{ name: "r", outcome: "in_progress" }], "I asked.") },
          "asked",
        ],
        [
          "finishes a new one",
          { ...asking, ...ending([{ name: "r", outcome: "proved" }]) },
          "ended",
        ],
        [
          "stops with an old one reopened",
          { ...asking, ...ending([{ name: "p", outcome: "in_progress" }]) },
          "asked",
        ],
        [
          "decides an old one otherwise",
          { ...asking, ...ending([{ name: "q", outcome: "proved" }]) },
          "ended",
        ],
        [
          "reopens an old one and proves it again, which reads as before",
          {
            ...asking,
            progress: [[{ name: "p", outcome: "in_progress" }]],
            ...ending([{ name: "p", outcome: "proved" }]),
          },
          "ended",
        ],
        [
          "changes nothing, only touching an old one",
          { ...asking, ...ending([{ name: "p", outcome: "proved" }], "I asked.") },
          "asked",
        ],
        ["changes nothing and asks nothing", ending([]), "ended"],
      ];
      for (const [does, second, state] of cases) {
        const run = yield* continued(FIRST, second);
        const watched = yield* run.watch();
        expect([does, watched.state]).toEqual([does, state]);
        const asks = second.questions === undefined ? undefined : ["Why?"];
        if (watched.state === "ended") {
          expect([does, watched.result.left]).toEqual([does, asks ?? []]);
        }
        if (watched.state === "asked") {
          expect(watched.questions.map(({ id }) => id)).toEqual(["q-1"]);
        }
        // An answer goes by the same rule.
        if (asks !== undefined) {
          expect([does, yield* run.answer()]).toEqual([
            does,
            state === "ended" ? "ended" : "answered",
          ]);
        }
      }
    }),
  );

  it.live("takes no question an earlier proof left for a second proof's", () =>
    Effect.gen(function* () {
      const run = yield* continued(FIRST, { ...asking, ...ending([]) });
      expect(run.before.questions).toEqual(["q-0"]);
      // As if the only question it lists had been open before.
      const watched = yield* run.watch({ ...run.before, questions: ["q-1"] });
      expect(watched.state === "ended" && watched.result.left).toEqual([]);
      // Aristotle didn't list those: once this proof shows, the ones it waits on are its own.
      expect(yield* run.watch({ ...run.before, questions: null })).toMatchObject({
        state: "asked",
        questions: [{ id: "q-1" }],
      });
    }),
  );

  it.live("looks again and answers nothing while a second proof can't be told", () =>
    Effect.gen(function* () {
      const shown = yield* continued(FIRST, { ...asking, ...ending([]) });
      expect((yield* shown.watch()).state).toBe("asked");
      const { updated } = shown.read()!.projects[0]!.tasks[1]!;
      // The task's time hasn't moved past the last run's, or that one's was never given.
      for (const last of [updated, null]) {
        const before = { ...shown.before, updated: last };
        expect(yield* shown.watch(before)).toEqual({ state: "running" });
        expect(yield* shown.answer(before)).toBe("unsent");
      }
      expect(shown.read()!.projects[0]!.tasks[1]!.answers).toEqual({});
    }),
  );

  it.live("looks again and answers nothing while it can't tell whether the proof finished", () =>
    Effect.gen(function* () {
      for (const looks of ["limited", "unread"] as const) {
        const run = yield* started(
          [{ ...proved, questions: [{ id: "q-1", content: "Why?" }], endsAsking: 0 }],
          { conversation: "new", looks },
        );
        const { config, project, task } = run;
        expect(yield* aristotle.watch(config, project, task, 5000)).toEqual({ state: "running" });
        expect(yield* aristotle.answerWorking(config, project, task, "q-1", "So.")).toBe("unsent");
        expect(run.read()!.projects[0]!.tasks[0]!.answers).toEqual({});
      }
    }),
  );

  it.live("answers only a proof it knows is under way, and looks again at any other", () =>
    Effect.gen(function* () {
      for (const [underWay, state, went] of [
        ["QUEUED", "asked", "answered"],
        ["UNKNOWN", "running", "unsent"],
        ["ARCHIVING", "running", "unsent"],
      ] as const) {
        const run = yield* started([
          { ...proved, questions: [{ id: "q-1", content: "Why?" }], underWay },
        ]);
        const { config, project, task } = run;
        const watched = yield* aristotle.watch(config, project, task, 5000);
        const sent = yield* aristotle.answerWorking(config, project, task, "q-1", "So.");
        expect([underWay, watched.state, sent]).toEqual([underWay, state, went]);
      }
    }),
  );

  it.live("cuts nothing Aristotle wrote in the middle of an emoji", () =>
    Effect.gen(function* () {
      const long = (max: number) => `${"a".repeat(max - 2)}😀tail`;
      const run = yield* started([
        {
          result: {
            status: "COMPLETE",
            summary: long(6000),
            properties: [{ name: long(200), outcome: "refuted", evidence_message: long(1000) }],
          },
        },
      ]);
      const ended = yield* aristotle.watch(run.config, run.project, run.task, 5000);
      if (ended.state !== "ended") return yield* Effect.die(`It didn't end: ${ended.state}`);
      const { summary, properties: read } = ended.result;
      const texts = [summary, read[0]!.name, read[0]!.why];
      expect(texts.map((text) => [text.isWellFormed(), text.endsWith("…")])).toEqual([
        [true, true],
        [true, true],
        [true, true],
      ]);
    }),
  );

  it.live("marks a property alike from `properties` and from `show`", () =>
    Effect.gen(function* () {
      const run = yield* started([
        {
          result: {
            status: "COMPLETE",
            summary: "",
            properties: [
              { name: "p", outcome: "proved" },
              { name: "q", outcome: "unresolved" },
            ],
          },
        },
      ]);
      const watched = yield* aristotle.watch(run.config, run.project, run.task, 5000);
      if (watched.state !== "ended") return yield* Effect.die(`Not ended: ${watched.state}`);
      // `properties` gives q's failure message too, which `show` leaves out.
      const before = yield* aristotle.propertiesOf(run.config, run.project);
      expect(before).toEqual(watched.result.properties.map(({ id, mark }) => ({ id, mark })));
    }),
  );

  it.live("sends an answer of any length or with a NUL, cut to what one argument holds", () =>
    Effect.gen(function* () {
      const run = yield* started([{ ...proved, questions: [{ id: "q-1", content: "Why?" }] }]);
      const long = `a\u0000${"b".repeat(200_000)}`;
      expect(yield* aristotle.answer(run.config, run.project, "q-1", long)).toBe("answered");
      const sent = run.read()!.projects[0]!.tasks[0]!.answers["q-1"]!;
      expect(sent.length).toBe(20_000);
      expect(sent.startsWith("ab")).toBe(true);
    }),
  );

  it.live("reads which properties a run added, within the CLI's event limit", () =>
    Effect.gen(function* () {
      const run = yield* started([proved]);
      expect((yield* aristotle.watch(run.config, run.project, run.task, 5000)).state).toBe("ended");
      // The fake, like the CLI, refuses a limit over 100.
      expect(yield* aristotle.changedBy(run.config, run.project, run.task!)).toEqual(["d-1"]);
    }),
  );

  it.live("can't tell from a rate-limited lookup by name, so the run looks again", () =>
    Effect.gen(function* () {
      const run = yield* started([proved], { lookupLimited: true });
      expect(yield* aristotle.findByName(run.config, "loop test")).toEqual({ state: "unknown" });
    }),
  );

  it.live("reads a refusal for credits as one, however the account's CLI gives it", () =>
    Effect.gen(function* () {
      for (const conversation of [undefined, "new"] as const) {
        for (const scope of [undefined, "member"] as const) {
          const { sent, read } = yield* sending([], {
            outOfCredits: { sends: 1, ...(scope === undefined ? {} : { scope }) },
            ...(conversation === undefined ? {} : { conversation }),
          });
          expect(sent).toMatchObject({
            state: "refused",
            short: scope ?? "organization",
            // The CLI's own words, and not what it says after them.
            why: expect.stringMatching(/credit/),
          });
          expect(read()!.projects).toEqual([]);
        }
      }
    }),
  );

  it.live("can't tell from a refusal for credits that followed a try which may have gone in", () =>
    Effect.gen(function* () {
      const refusedAfter = (again: string) =>
        Effect.map(
          sending([], { outOfCredits: { sends: 1, again }, conversation: "new" }),
          ({ sent }) => sent,
        );
      const ordinary = yield* Effect.map(
        sending([], { outOfCredits: { sends: 1, again: "429 on POST /projects" } }),
        ({ sent }) => sent,
      );
      for (const sent of [yield* refusedAfter("ReadTimeout on POST /projects"), ordinary]) {
        expect(sent).toMatchObject({
          state: "unknown",
          said: expect.stringContaining("credits"),
        });
      }
      // Nor from any other refusal of the last try.
      const blocked = (proxiedAfter: string) =>
        Effect.map(sending([], { proxiedAfter, conversation: "new" }), ({ sent }) => sent);
      expect(yield* blocked("ReadTimeout on POST /projects")).toMatchObject({ state: "unknown" });
      expect(yield* blocked("429 on GET /project/p-1")).toMatchObject({ state: "refused" });
      // A read or an upload starts nothing, however often it is made.
      for (const harmless of [
        "429 on GET /project/p-1: Too many",
        "ReadTimeout on POST /uploads",
      ]) {
        expect(yield* refusedAfter(harmless)).toMatchObject({
          state: "refused",
          short: "organization",
        });
      }
    }),
  );

  it.live("takes no send for refused once it went in, whatever the read after it came to", () =>
    Effect.gen(function* () {
      const first = yield* sending([proved], { blockedAfter: "submit", conversation: "new" });
      expect(first.sent).toMatchObject({
        state: "unknown",
        said: expect.stringContaining("blocked by a proxy"),
      });
      expect(yield* aristotle.findByName(first.config, "loop test")).toMatchObject({
        state: "started",
      });
      const run = yield* started([proved, proved], { blockedAfter: "continue" });
      expect(
        yield* aristotle.continueProject(run.config, run.project, {
          folder: run.upload,
          prompt: "Prove it again.",
          count: 1,
        }),
      ).toMatchObject({ state: "unknown" });
      expect(run.read()!.projects[0]!.tasks).toHaveLength(2);
    }),
  );

  it.live("tells a project Aristotle doesn't have from a look that got no answer", () =>
    Effect.gen(function* () {
      const since = yield* nowIso;
      const find = (options: Parameters<typeof sending>[1], from: string | undefined = since) =>
        Effect.gen(function* () {
          const { config, sent } = yield* sending([proved], options);
          expect(sent).toMatchObject({ state: "unknown" });
          return yield* aristotle.findByName(config, "loop test", from);
        });
      const other = { id: "p-old", name: "An older one", files: {} };
      const lost = { dropSubmits: 1, projects: [other] };
      expect(yield* find(lost)).toEqual({ state: "absent" });
      expect(yield* find({ ...lost, credits: [0] })).toEqual({
        state: "absent",
        short: "organization",
      });
      expect(yield* find({ ...lost, lookupLimited: true })).toEqual({ state: "unknown" });
      // A proxy refuses with the exit a missing project has.
      expect(yield* find({ ...lost, lookupBlocked: true })).toEqual({ state: "unknown" });
      // Made, but cut off before it got its name.
      expect(yield* find({ loseSubmit: true, unnamed: true })).toEqual({ state: "unknown" });
      // It comes first in the list, before one from long ago.
      expect(yield* find({ loseSubmit: true, unnamed: true, projects: [other] })).toEqual({
        state: "unknown",
      });
      // Made, and archived since, which the lookup by name leaves out.
      for (const unnamed of [false, true]) {
        const archived = { loseSubmit: true, archivesNew: true, unnamed };
        expect(yield* find(archived)).toEqual({ state: "unknown" });
      }
      const { config } = yield* sending([], lost);
      expect(yield* aristotle.findByName(config, "loop test")).toEqual({ state: "unknown" });
    }),
  );

  it.live("says whether credits are left, and nothing where the CLI doesn't", () =>
    Effect.gen(function* () {
      for (const [credits, left] of [
        [1, "yes"],
        [0, "no"],
        ["out_of_credits", "no"],
        ["disabled", "yes"],
        ["unread", "unknown"],
      ] as const) {
        const { config } = yield* sending([proved], { credits: [credits] });
        expect(yield* aristotle.credits(config)).toBe(left);
      }
    }),
  );

  it.live("reads a run Aristotle doesn't list yet as still going, even from a wait cut off", () =>
    Effect.gen(function* () {
      for (const unlistedExit of [0, 130]) {
        const run = yield* started([{ ...proved, unlistedFor: 1, unlistedExit }]);
        const watch = aristotle.watch(run.config, run.project, run.task, 5000);
        expect(yield* watch).toEqual({ state: "running" });
        expect((yield* watch).state).toBe("ended");
      }
    }),
  );

  it.live(
    "says a lost answer may have gone in, and one Aristotle surely didn't take wasn't sent",
    () =>
      Effect.gen(function* () {
        const question = { id: "q-1", content: "Overwrite?" };
        for (const [answers, said] of [
          ["lost", "unsure"],
          ["interrupted", "unsure"],
          ["limited", "unsure"],
          ["refusedByProxy", "unsent"],
          ["refused", "unsent"],
          ["unsent", "unsent"],
          ["blocked", "unsent"],
        ] as const) {
          const run = yield* started([{ ...proved, questions: [question], answers }]);
          expect(yield* aristotle.answer(run.config, run.project, "q-1", "No.")).toBe(said);
        }
        // Aristotle's own exit 4: the question takes no answer any more.
        const closed = yield* started([{ ...proved, questions: [question], closed: true }]);
        expect(yield* aristotle.answer(closed.config, closed.project, "q-1", "No.")).toBe("closed");
      }),
  );

  it.live("finds the project holds a file only as it was sent", () =>
    Effect.gen(function* () {
      const run = yield* started([proved]);
      const holds = (path: string, content: string) =>
        aristotle.holds(run.config, run.project, [{ path, content }]);
      expect(yield* holds("src/a.c", "int a;\n")).toEqual({ state: "held" });
      expect(yield* holds("src/a.c", "int b;\n")).toEqual({
        state: "other",
        why: "Aristotle's project holds another src/a.c",
      });
      expect(yield* holds("src/b.c", "int b;\n")).toEqual({
        state: "other",
        why: "Aristotle's project has no src/b.c",
      });
    }),
  );

  it.live("takes a download refused, rate limited or cut off as no answer, never as missing", () =>
    Effect.gen(function* () {
      const run = yield* started([proved], { downloads: ["refused", "limited", "cut", "sent"] });
      const holds = aristotle.holds(run.config, run.project, [
        { path: "src/a.c", content: "int a;\n" },
      ]);
      for (const why of [
        "Error: request blocked by a proxy (403 Forbidden, via proxy.test)",
        "Error: too many requests",
        "exit 130",
      ]) {
        expect(yield* holds).toEqual({
          state: "unread",
          why: `Aristotle's CLI couldn't read them back (${why})`,
        });
      }
      expect(yield* holds).toEqual({ state: "held" });
    }),
  );
});

describe("the projects a login has", () => {
  const files = { "src/a.c": "int a;\n", "README.md": "Words.\n" };
  const made = (id: string, more: object = {}) => ({ id, name: `Project ${id}`, files, ...more });

  it.live("lists each it can change, over as many pages as there are", () =>
    Effect.gen(function* () {
      const { config } = yield* started([], {
        pageSize: 2,
        projects: [made("a"), made("b", { readOnly: true }), made("c"), made("d"), made("e")],
      });
      const listed = yield* aristotle.listProjects(config);
      expect(listed?.cut).toBe(false);
      // The first is the one `started` made, as the newest.
      expect(listed?.projects.map(({ id }) => id).slice(1)).toEqual(["a", "c", "d", "e"]);
      expect(listed?.projects[1]?.name).toBe("Project a");
    }),
  );

  it.live("lists none, rather than some, when Aristotle doesn't answer", () =>
    Effect.gen(function* () {
      const { config } = yield* started([], { looks: "limited" });
      expect(yield* aristotle.listProjects(config)).toBeNull();
    }),
  );

  it.live("says whether something runs in one, and why it can't be used", () =>
    Effect.gen(function* () {
      const { config } = yield* started([], {
        projects: [
          made("idle"),
          made("busy", { otherRun: { looks: 1 } }),
          made("paused", { otherRun: { looks: 9, status: "PAUSED" } }),
          made("theirs", { readOnly: true }),
        ],
      });
      const now = (id: string) => aristotle.projectNow(config, id);
      expect(yield* now("idle")).toMatchObject({ state: "idle", hasFiles: true, task: null });
      expect(yield* now("busy")).toMatchObject({ state: "busy", paused: false });
      expect(yield* now("busy")).toMatchObject({ state: "idle" });
      expect(yield* now("paused")).toMatchObject({ state: "busy", paused: true });
      expect(yield* now("theirs")).toMatchObject({ state: "gone" });
      expect(yield* now("none")).toMatchObject({ state: "gone" });
    }),
  );

  it.live("takes one that just stopped for an answer as going, as it goes on by itself", () =>
    Effect.gen(function* () {
      const result = { status: "COMPLETE", summary: "Done.", properties: [] };
      const asks = { questions: [{ id: "q", content: "Which?" }], stopsToWait: true, result };
      const now = ({ config, project }: { config: aristotle.AristotleConfig; project: string }) =>
        Effect.map(aristotle.projectNow(config, project), ({ state }) => state);
      expect(yield* now(yield* started([asks], { conversation: "new" }))).toBe("busy");
      // Aristotle no longer waits for an answer to one left open months ago.
      const old = yield* started([asks], { conversation: "new", longAgo: true });
      expect(yield* now(old)).toBe("idle");
      // Nor does a run in any other project once it ended, whatever it left open.
      const left = yield* started([{ questions: asks.questions, endsAsking: 0, result }]);
      yield* aristotle.watch(left.config, left.project, left.task, 5000);
      expect(yield* now(left)).toBe("idle");
      // Nor does one that ended for good, as its questions then say.
      const closed = yield* started(
        [{ questions: asks.questions, endsAsking: 0, closes: true, result }],
        { conversation: "new" },
      );
      yield* aristotle.watch(closed.config, closed.project, closed.task, 5000);
      expect(yield* now(closed)).toBe("idle");
      // One that just ended with nothing open is free at once, in a project of either kind.
      for (const options of [{}, { conversation: "new" }] as const) {
        const ended = yield* started([{ result }], options);
        yield* aristotle.watch(ended.config, ended.project, ended.task, 5000);
        expect(yield* now(ended)).toBe("idle");
      }
    }),
  );

  it.live("reads every file one holds as git names it, or says why it can't", () =>
    Effect.gen(function* () {
      const { config } = yield* started([], { projects: [made("a")] });
      expect(yield* aristotle.filesHeld(config, "a")).toEqual({
        files: {
          // `git hash-object` of each.
          "src/a.c": "4e610c04d58371663d95ca8237eea260b08f090c",
          "README.md": "c4328ef315972973ff140b5c8bdd9d24ffba8dab",
        },
      });
      const refused = yield* started([], { projects: [made("a")], archives: "refused" });
      expect(yield* aristotle.filesHeld(refused.config, "a")).toEqual({
        unread: "Error: the archive is too large for Acme Orchard",
      });
    }),
  );
});
