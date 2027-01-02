// The switch that has the server update itself, against a stand-in of the updater.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { wakes } from "./dispatcher-harness.ts";
import { DONE, mainUpTo, SECOND, setup as setUp, THIRD } from "./update-harness.ts";

const TIMEOUT = 60_000;

describe("the switch", () => {
  it(
    "off, starts nothing",
    async () => {
      const s = await setUp();
      await s.run(
        s.serve(() =>
          Effect.gen(function* () {
            expect((yield* s.look).status).toBe("skipped");
            expect(yield* s.updates).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "on, updates without a card, once for each version, and the dispatcher hears of it",
    async () => {
      const s = await setUp({ itself: true });
      s.says(...DONE(SECOND));
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            yield* s.watch;
            yield* s.restsAt("events/2");
            yield* s.look;
            const [first] = yield* s.updates;
            const run = yield* s.ended(workflows, first!.runId);
            expect(run.status).toBe("completed");
            expect((yield* workflows.get(run.runId)).questions).toEqual([]);
            yield* s.look;
            expect(s.calls()).toHaveLength(1);
            yield* s.watch;
            yield* s.restsAt("events/3");
            expect(wakes(s.turns).at(-1)!.prompt).toContain("The server updated to the version of");
            s.github.mainline = mainUpTo(THIRD);
            s.says(...DONE(THIRD));
            yield* s.look;
            yield* s.ended(workflows, (yield* s.updates)[0]!.runId);
            expect(s.calls().at(-1)).toContain(THIRD);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "tries a version again that only came at a bad moment, or the newer one by then",
    async () => {
      const s = await setUp({ itself: true, times: { again: 0 } });
      s.says(
        "v3studio-update: these are still at work after 100 minutes; nothing changed:",
        'thread "x"',
      );
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            yield* s.look;
            yield* s.ended(workflows, (yield* s.updates)[0]!.runId);
            s.github.mainline = mainUpTo(THIRD);
            s.says("v3studio-update: the build failed; nothing changed");
            yield* s.look;
            yield* s.ended(workflows, (yield* s.updates)[0]!.runId);
            // A version that failed isn't tried again.
            yield* s.look;
            expect(s.calls()).toEqual([
              expect.stringContaining(SECOND),
              expect.stringContaining(THIRD),
            ]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "takes the place of a card that was open, and shows the two commands once",
    async () => {
      const s = await setUp();
      s.says(...DONE(SECOND));
      await s.run(
        Effect.gen(function* () {
          const asked = yield* s.serve((workflows) => s.propose(workflows));
          yield* s.change({ dispatcher_server_updates: true });
          yield* s.serve((workflows) =>
            Effect.gen(function* () {
              yield* s.look;
              expect((yield* s.ended(workflows, asked)).detail).toContain("taken back");
              s.github.files.set("loop/warden/loop-warden.service", "[Unit]\nAfter=x\n");
              yield* s.look;
              const [needs] = yield* s.updates;
              yield* workflows.waitFor(needs!.runId, (run) => run.status === "waiting");
              yield* s.look;
              s.github.mainline = mainUpTo(THIRD);
              yield* s.look;
              expect(yield* s.updates).toHaveLength(2);
              // Both commands ran: the card goes, and the next look updates.
              s.setUpWith("[Unit]\nAfter=x\n");
              s.says(...DONE(THIRD));
              yield* s.look;
              yield* s.ended(workflows, needs!.runId);
              yield* s.look;
              yield* s.ended(workflows, (yield* s.updates)[0]!.runId);
              expect(s.calls()).toEqual([expect.stringContaining(THIRD)]);
            }),
          );
        }),
      );
    },
    TIMEOUT,
  );
});
