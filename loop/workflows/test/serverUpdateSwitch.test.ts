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
    "goes again for a version the updater refused for the password, once the server was set up for it",
    async () => {
      const s = await setUp({ itself: true });
      s.says(
        `v3studio-update: nothing changed: ${SECOND} has other unit or sudo files than those set up here, and they need`,
        "loop/vault/loop-vault.service",
      );
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            yield* s.look;
            const refused = yield* s.ended(workflows, (yield* s.updates)[0]!.runId);
            expect(refused.detail).toContain(`loop/update/setup-version.sh ${SECOND}`);
            yield* s.look;
            expect(s.calls()).toHaveLength(1);
            s.github.files.set("loop/vault/loop-vault.service", "[Unit]\nAfter=y\n");
            s.setUpWith("[Unit]\n", "[Unit]\nAfter=y\n");
            s.says(...DONE(SECOND));
            yield* s.look;
            expect((yield* s.ended(workflows, (yield* s.updates)[0]!.runId)).status).toBe(
              "completed",
            );
            expect(s.calls()).toHaveLength(2);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "off again, leaves no card that keeps the dispatcher from proposing",
    async () => {
      const s = await setUp({ itself: true });
      s.github.files.set("loop/warden/loop-warden.service", "[Unit]\nAfter=x\n");
      await s.run(
        Effect.gen(function* () {
          const left = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              yield* s.look;
              const { runId } = (yield* s.updates)[0]!;
              yield* workflows.waitFor(runId, (run) => run.status === "waiting");
              return runId;
            }),
          );
          yield* s.change({ dispatcher_server_updates: false });
          yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const asked = yield* s.propose(workflows);
              expect((yield* workflows.get(asked)).questions).toHaveLength(1);
              expect((yield* s.ended(workflows, left)).detail).toContain("taken back");
            }),
          );
        }),
      );
    },
    TIMEOUT,
  );

  it(
    "waits, too, for the run that uses an answer the owner gave just before",
    async () => {
      const s = await setUp({ itself: true, times: { settle: 25_000 } });
      s.says(...DONE(SECOND));
      s.put("going", "");
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const ticket = yield* s.ticket("twice", "GEN-9 A made-up ticket");
            yield* s.answer(workflows, ticket.runId, "Go on");
            yield* s.look;
            const { runId } = (yield* s.updates)[0]!;
            yield* s.once(Effect.map(s.kept, (kept) => kept.includes(`at-work/answer/${runId}`)));
            s.remove("going");
            expect((yield* s.ended(workflows, runId)).status).toBe("completed");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "takes the place of a card that was open, and says what to run for the password once",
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
              const card = yield* workflows.waitFor(
                needs!.runId,
                (run) => run.status === "waiting",
              );
              // By this the server keeps its dispatcher from taking that card back.
              expect(card.tags).toEqual(["by-itself"]);
              yield* s.look;
              s.github.mainline = mainUpTo(THIRD);
              yield* s.look;
              expect(yield* s.updates).toHaveLength(2);
              // The lines on it ran: the card goes, and the next look updates.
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
