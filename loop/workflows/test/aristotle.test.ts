// How the client reads the Aristotle CLI's replies, against the fake CLI: no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import "./globals.ts";
import * as aristotle from "../lib/aristotle.ts";
import { type FakeTask, installAristotle } from "./harness.ts";

const proved: FakeTask = {
  result: { status: "COMPLETE", summary: "", properties: [{ name: "p", outcome: "proved" }] },
};

/** The fake with `script`, and one project it started from `src/a.c`, gone after the test. */
const started = Effect.fn("started")(function* (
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
  if (sent.state !== "started") return yield* Effect.die(`The fake didn't start: ${sent.state}`);
  return { config: fake.config, project: sent.project, task: sent.task, read: fake.read };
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
      const questions = [{ id: "q-1", content: "Why?" }];
      const result = { ...proved.result!, status: "OUT_OF_BUDGET" };
      for (const [conversation, earlier, left] of [
        [true, [], ["Why?"]],
        [true, ["q-1"], undefined],
        // Unknown what was open before: nothing is said rather than another proof's question.
        [true, null, undefined],
        [false, null, ["Why?"]],
      ] as const) {
        const run = yield* started(
          [{ result, questions, endsAsking: 0 }],
          conversation ? { conversation: "new" } : {},
        );
        expect(yield* aristotle.openIds(run.config, run.project, run.task)).toEqual(["q-1"]);
        const { config, project, task } = run;
        const watched = yield* aristotle.watch(config, project, task, 5000, earlier);
        expect(watched.state === "ended" && watched.result.left).toEqual(left);
      }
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
