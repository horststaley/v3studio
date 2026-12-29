// A project's paid experiment that is cancelled, wherever it is, and the next one's turn after it.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { count, INPUT, paid } from "./paid-harness.ts";

describe("a paid experiment that is cancelled", () => {
  it("is stopped to the end, whatever it was at", async () => {
    const p = paid();
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          for (const [command, starts] of [
            ["bill", 0],
            ["plan", 0],
            ["go", 1],
            ["stop", 1],
          ] as const) {
            p.next({ stops: 3 });
            const id = yield* p.begin(workflows);
            yield* p.until((calls) => count(calls, command) >= 1);
            yield* workflows.cancel(id, "The owner cancelled it");
            expect((yield* p.ended(workflows, id)).status).toBe("cancelled");
            yield* p.left(workflows, id);
            expect(p.starts()).toBe(starts);
          }
          expect(yield* p.notices(workflows)).toEqual([]);
        }),
      ),
    );
  });

  it("goes on stopping after a restart that came between the cancel and the end", async () => {
    const p = paid({ stops: 8 });
    await p.run(
      Effect.gen(function* () {
        const id = yield* p.first((workflows) =>
          Effect.gen(function* () {
            const id = yield* p.begin(workflows);
            yield* p.until((calls) => count(calls, "go") >= 2);
            yield* Effect.raceFirst(
              workflows.cancel(id, "The owner cancelled it"),
              p.until((calls) => count(calls, "stop") >= 2),
            );
            return id;
          }),
        );
        yield* p.again((workflows) => p.left(workflows, id));
        expect(p.starts()).toBe(1);
      }),
    );
  });

  it("has the next one wait until the one before has stopped", async () => {
    const p = paid({ stops: 1000 }, { times: { alarm: 60_000 } });
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const first = yield* p.begin(workflows);
          yield* p.until((calls) => count(calls, "go") >= 2);
          // While one goes, its dispatcher can propose no other.
          expect((yield* p.propose(workflows, INPUT)).detail).toContain(
            "Another experiment is going",
          );
          yield* Effect.forkChild(workflows.cancel(first, "The owner cancelled it"));
          yield* p.ended(workflows, first);
          const second = yield* p.begin(workflows, { ...INPUT, title: "Another" });
          yield* workflows
            .waitFor(
              second,
              (run) => run.status === "waiting" && run.detail === "sleep turn/1/rest",
            )
            .pipe(Effect.timeout("20 seconds"));
          const asked = p.calls().length;
          yield* p.until((calls) => calls.length > asked + 5);
          expect(
            new Set(
              p
                .calls()
                .slice(asked)
                .map((call) => call.command),
            ),
          ).toEqual(new Set(["stop"]));
          expect(p.starts()).toBe(1);

          p.say({});
          expect((yield* p.ended(workflows, second)).status).toBe("completed");
          // Each was stopped, and the second asked nothing before the first had.
          expect(p.stopped()).toBe(2);
          expect(p.starts()).toBe(2);
          const folders = p.calls().flatMap((call) => call.args.slice(0, 1));
          const [a, b] = [...new Set(folders)] as [string, string];
          expect(folders.lastIndexOf(a)).toBeLessThan(folders.indexOf(b));
          expect(yield* workflows.stored("at-work/")).toEqual([]);
        }),
      ),
    );
  });
});
