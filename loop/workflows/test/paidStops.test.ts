// What cuts into a project's paid experiment: a server that goes down, and a program that falls
// silent or doesn't stop. In each it is stopped to the end, and nothing is started twice.
// `paidCancels.test.ts` has the cancels.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { count, ENDED, paid } from "./paid-harness.ts";

describe("a paid experiment that is cut into", () => {
  it("goes on where it was when the server is killed at every single call", async () => {
    // One ask a step, so hardly a step is kept before the next kill.
    const p = paid({}, { times: { step: 1 } });
    const cut: Array<string> = [];
    await p.run(
      Effect.gen(function* () {
        const id = yield* p.first((workflows) =>
          Effect.gen(function* () {
            const id = yield* p.begin(workflows);
            yield* p.until((calls) => calls.length > 0);
            cut.push(p.calls().at(-1)!.command);
            yield* p.snapshot;
            return id;
          }),
        );
        for (;;) {
          yield* p.killed;
          const before = p.calls().length;
          const status = yield* p.again((workflows) =>
            Effect.gen(function* () {
              // The first call asks again what was lost with the kill, and the next one is new.
              const run = yield* Effect.raceFirst(
                workflows.waitFor(id, (now) => ENDED.includes(now.status)),
                Effect.as(
                  p.until((calls) => calls.length > before + 1),
                  undefined,
                ),
              );
              if (run !== undefined) return run.status;
              cut.push(p.calls().at(-1)!.command);
              yield* p.snapshot;
              return undefined;
            }),
          );
          if (status === undefined) continue;
          expect(status).toBe("completed");
          break;
        }
        yield* p.again((workflows) => p.left(workflows, id));
        expect(p.starts()).toBe(1);
        expect(p.builds()).toBe(1);
        expect([...new Set(cut)]).toEqual(["bill", "plan", "go", "stop"]);
      }),
    );
  });

  it("is stopped after too long without a usable answer, and says why", async () => {
    const parts = [["train", 1, 9, 400_000]] as const;
    const silent = paid(
      { parts, faults: { go: ["", "garbage"] }, lasts: ["go"] },
      { times: { silent: 500 } },
    );
    await silent.run(
      silent.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* silent.begin(workflows);
          const run = yield* silent.ended(workflows, id);
          expect(run.status).toBe("stopped");
          expect(run.detail).toMatch(
            /^Stopped: the project's program gave no usable answer for \d+ seconds?\. \$0\.40 was charged\.$/,
          );
          yield* silent.left(workflows, id);
        }),
      ),
    );
  });

  it("waits as long for a program that can't run once it was told to start", async () => {
    const why = "broken: no Python environment";
    const parts = [["train", 1, 9, 400_000]] as const;
    const p = paid(
      { parts, faults: { go: ["", why] }, lasts: ["go"] },
      { times: { same: 100, silent: 1500 } },
    );
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          const run = yield* p.ended(workflows, id);
          expect(run.detail).toBe(
            "Stopped: the project's program can't run on the server, and says why: “no Python environment”. $0.40 was charged.",
          );
          // Far longer than the time for the same reason before a start.
          expect(count(p.calls(), "go")).toBeGreaterThan(8);
          yield* p.left(workflows, id);
        }),
      ),
    );
  });

  it("ends soon, and holds nothing up, when the program isn't set up on the server", async () => {
    const why = "broken: no Python environment";
    const p = paid({ faults: { bill: [why], stop: [why] }, lasts: ["bill", "stop"] });
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          const run = yield* p.ended(workflows, id);
          expect(run.status).toBe("stopped");
          expect(run.detail).toBe(
            "Not started: the project's program can't run on the server, and says why: “no Python environment”. Nothing was charged. The program never confirmed that it stopped, but it was never told to start.",
          );
          expect(count(p.calls(), "stop")).toBeGreaterThan(1);
          expect(p.starts()).toBe(0);
          expect(yield* workflows.stored("at-work/")).toEqual([]);
          expect(yield* p.notices(workflows)).toEqual([]);
        }),
      ),
    );
  });

  it("tells the owner once when it doesn't stop, and again when it has", async () => {
    const p = paid({ faults: { stop: ["garbage"] }, lasts: ["stop"] });
    await p.run(
      Effect.gen(function* () {
        const id = yield* p.first((workflows) =>
          Effect.gen(function* () {
            const id = yield* p.begin(workflows);
            yield* p.told(workflows, 1);
            const asked = count(p.calls(), "stop");
            yield* p.until((calls) => count(calls, "stop") > asked + 5);
            const told = yield* p.notices(workflows);
            expect(told.map((one) => [one.title, one.open])).toEqual([
              ["A paid experiment hasn't stopped and may still be costing money", true],
            ]);
            const { questions } = yield* workflows.get(told[0]!.runId);
            const { body } = (questions[0]!.request as { data: { body: string } }).data;
            expect(body).toContain("it hasn't said that everything is stopped and unloaded");
            expect(body).toContain("Try shorter answers");
            // It still counts as at work, so no update cuts in.
            expect(yield* workflows.stored("at-work/")).toHaveLength(1);
            return id;
          }),
        );
        // Told of it once, over a restart too.
        yield* p.again((workflows) =>
          Effect.gen(function* () {
            const asked = count(p.calls(), "stop");
            yield* p.until((calls) => count(calls, "stop") > asked + 5);
            expect(yield* p.notices(workflows)).toHaveLength(1);
            p.say({});
            yield* p.ended(workflows, id);
            yield* p.left(workflows, id);
            const told = yield* p.notices(workflows);
            expect(told.map((one) => [one.title, one.open])).toEqual([
              ["A paid experiment hasn't stopped and may still be costing money", false],
              ["The paid experiment that didn't stop has stopped now", true],
            ]);
          }),
        );
      }),
    );
  });
});
