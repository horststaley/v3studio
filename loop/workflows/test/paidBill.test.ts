// The training provider's bill beside the project's own record, the program's build at its pinned
// commit, and the settings a proposal may make.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { INPUT, paid, type Service } from "./paid-harness.ts";

const DAY = 24 * 60 * 60_000;
const ABOVE = "The training provider's bill is above the project's own record";
const UNREAD = "The training provider's bill couldn't be read for three days";
let days = 0;
/** One daily look at the bill, as its timer would start it. */
const look = (p: ReturnType<typeof paid>, workflows: Service) =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(
      "paid-experiment-bill",
      { scheduledAt: `day-${++days}` },
      { idempotencyKey: `day-${days}` },
    );
    return yield* p.ended(workflows, runId);
  });
const told = (p: ReturnType<typeof paid>, workflows: Service) =>
  Effect.map(p.notices(workflows), (all) => all.map((one) => one.title));

describe("the training provider's bill", () => {
  it("above the project's record starts nothing, and tells the owner once", async () => {
    const p = paid({ bill: "above", billed: 3_000_000, recorded: 1_500_000 });
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          const run = yield* p.ended(workflows, id);
          expect(run.detail).toBe(
            "Not started: the training provider's bill is above the project's own record (the bill is $3.00 and the record $1.50). Nothing was charged.",
          );
          yield* p.left(workflows, id);
          expect(p.calls().map((call) => call.command)).not.toContain("plan");
          expect(yield* told(p, workflows)).toEqual([ABOVE]);
          const { questions } = yield* workflows.get((yield* p.notices(workflows))[0]!.runId);
          const { body } = (questions[0]!.request as { data: { body: string } }).data;
          expect(body).toContain("The bill is $3.00 and the record $1.50");

          // The daily look finds the same and says nothing again, until it was fine between.
          expect((yield* look(p, workflows)).status).toBe("skipped");
          expect(yield* told(p, workflows)).toHaveLength(1);
          p.say({});
          yield* look(p, workflows);
          p.say({ bill: "above" });
          expect((yield* look(p, workflows)).status).toBe("completed");
          expect(yield* told(p, workflows)).toEqual([ABOVE, ABOVE]);
        }),
      ),
    );
  });

  it("that can't be read lets a run go on, and is told once after three days", async () => {
    const p = paid({ bill: "unknown" });
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          expect((yield* p.ended(workflows, id)).status).toBe("completed");
          expect(yield* told(p, workflows)).toEqual([]);

          const key = "paid-experiment/bill/example/";
          const last = (yield* workflows.stored(key))[0]!.value as { readonly read: number };
          const read = (ago: number) => p.store(key, `{"read":${last.read - ago},"told":null}`);
          yield* read(2 * DAY);
          expect((yield* look(p, workflows)).status).toBe("skipped");
          yield* read(3 * DAY);
          // No answer at all counts as none read too.
          p.say({ faults: { bill: ["garbage"] }, lasts: ["bill"] });
          expect((yield* look(p, workflows)).status).toBe("completed");
          expect(yield* told(p, workflows)).toEqual([UNREAD]);
          yield* look(p, workflows);
          expect(yield* told(p, workflows)).toHaveLength(1);
        }),
      ),
    );
  });
});

describe("the project's program", () => {
  it("is built once at its pinned commit for every run, and again only if it never got done", async () => {
    const p = paid();
    const tree = NodePath.join(p.data, `program-${p.commit}`);
    // What a build that was killed halfway leaves: a program, and nothing that says it is done.
    NodeFS.mkdirSync(NodePath.join(tree, "build"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(tree, "build", "experiment"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          for (const title of ["One", "Two"]) {
            const id = yield* p.begin(workflows, { ...INPUT, title });
            expect((yield* p.ended(workflows, id)).status).toBe("completed");
            // What is changed in the owner's checkout meanwhile changes no run.
            NodeFS.writeFileSync(NodePath.join(p.checkout, "src", "experiment.mjs"), "broken(");
          }
          expect(p.builds()).toBe(1);
          expect(NodeFS.readFileSync(`${tree}.built`, "utf8")).toBe(`${p.commit}\n`);
        }),
      ),
    );
  });

  it("that doesn't build, or isn't there, starts nothing and says so plainly", async () => {
    const broken = paid();
    NodeFS.writeFileSync(NodePath.join(broken.control, "no-build"), "");
    const missing = paid({}, { commit: "0".repeat(40) });
    for (const [p, why] of [
      [broken, "it didn't build on the server"],
      [missing, "its pinned commit couldn't be checked out on the server"],
    ] as const) {
      p.use();
      await p.run(
        p.first((workflows) =>
          Effect.gen(function* () {
            const id = yield* p.begin(workflows);
            const run = yield* p.ended(workflows, id);
            expect(run.status).toBe("stopped");
            expect(run.detail).toBe(
              `Not started: the project's program isn't ready, as ${why}. Nothing was charged.`,
            );
            expect(p.calls()).toEqual([]);
            expect(yield* workflows.stored("at-work/")).toEqual([]);
          }),
        ),
      );
    }
  });
});

describe("a proposal's settings", () => {
  it("are the ones the server's settings allow, each within its bounds, or no card goes up", async () => {
    const p = paid();
    const { settings } = INPUT;
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          for (const [wrong, says] of [
            [{ ...settings, passes: 5 }, '"passes"'],
            [{ ...settings, passes: 1.5 }, '"passes"'],
            [{ ...settings, words: "--most 9" }, '"words"'],
            [{ ...settings, learning_rate: "0.0002" }, '"learning_rate"'],
            [{ ...settings, asks: "Is it short?\n--most 9" }, '"asks"'],
            [{ ...settings, asks: "Is it \u202eshort?" }, '"asks"'],
            [{ ...settings, asks: "x".repeat(81) }, '"asks"'],
            // The card would show each of these otherwise than the program gets it.
            [{ ...settings, asks: " " }, '"asks"'],
            [{ ...settings, asks: "Is it  short?" }, '"asks"'],
            [{ ...settings, asks: "Is it\u00a0short?" }, '"asks"'],
            [{ ...settings, asks: "Is it short? " }, '"asks"'],
            [{ ...settings, words: "very  long" }, '"words"'],
            [{ ...settings, asks: 7 }, '"asks"'],
            [{ ...settings, extra: 1 }, '"extra"'],
            [{ passes: 2, words: "short", asks: "Why?" }, '"learning_rate"'],
          ] as const) {
            const card = yield* p.propose(workflows, { ...INPUT, settings: wrong });
            expect(card.status).toBe("stopped");
            expect(card.detail).toContain(`\`settings\` doesn't fit at ${says}.`);
            // It says what does, for the next try.
            expect(card.detail).toContain('"passes", a whole number from 1 to 4');
            expect(card.detail).toContain('"words", one of "short", "long";');
            expect(card.detail).toContain('"asks", one line of text, 1 to 80 characters');
          }
          const other = yield* p.propose(workflows, { ...INPUT, project: "elsewhere" });
          expect(other.detail).toContain("name no program for paid experiments of elsewhere");
          expect(p.calls()).toEqual([]);
        }),
      ),
    );
  });
});
