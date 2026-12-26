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
  options: { readonly lookupLimited?: boolean; readonly downloadRefused?: boolean } = {},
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
      expect(yield* holds("src/a.c", "int a;\n")).toBeNull();
      expect(yield* holds("src/a.c", "int b;\n")).toBe("Aristotle's project holds another src/a.c");
      expect(yield* holds("src/b.c", "int b;\n")).toBe("Aristotle's project has no src/b.c");
    }),
  );

  it.live("doesn't confirm files a refused download couldn't read back", () =>
    Effect.gen(function* () {
      const run = yield* started([proved], { downloadRefused: true });
      expect(
        yield* aristotle.holds(run.config, run.project, [{ path: "src/a.c", content: "int a;\n" }]),
      ).toBe(
        "Aristotle's CLI couldn't read them back (Error: request blocked by a proxy (403 Forbidden, via proxy.test))",
      );
    }),
  );
});
