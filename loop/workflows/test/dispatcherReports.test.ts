// A dispatcher's digest end to end, on the test V3 Studio of `dispatcher-harness.ts`.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import type { Watched } from "../lib/wakes.ts";
import { permittingWarden, world } from "./dispatcher-harness.ts";

const DAY = 86_400_000;
const watchedKey = keys.dispatcherWatched("example");
const ON = { dispatcher_digest: true, dispatcher_zone: "UTC" };
const factsIn = (prompt: string) => prompt.split("The facts:\n\n")[1] ?? "";
const reports = (w: ReturnType<typeof world>) =>
  w.turns.filter((turn) => /daily digest|weekly report/.test(turn.prompt.split("\n")[0] ?? ""));

const marked = Effect.gen(function* () {
  const state = (yield* (yield* Workflows.Workflows).stored(watchedKey))[0]?.value;
  return state as unknown as Watched;
});
/** As if the last digest was `days` before the mark, so the next look finds one due; its new mark. */
const backdate = (days: number) =>
  Effect.gen(function* () {
    const state = yield* marked;
    const digest = state.reports?.digest;
    if (digest === undefined) return yield* Effect.die(new Error("The digest is off."));
    const then = digest.slot - days * DAY;
    const reports = { digest: { ...digest, slot: then, from: then } };
    const workflows = yield* Workflows.Workflows;
    yield* workflows.storeSet(watchedKey, { ...state, reports } as never);
    return then;
  });
const notices = Effect.gen(function* () {
  return (yield* (yield* Workflows.Workflows).stored("phone-notices/")).map(({ value }) => value);
});
/** Starts the dispatcher with its first news told, then a life with `fields` turned on. */
const turnedOn = (w: ReturnType<typeof world>, fields: Parameters<typeof w.change>[0]) =>
  Effect.gen(function* () {
    yield* w.migrate;
    yield* w.serve(Effect.andThen(w.watch, w.restsAt("events/2")));
    yield* w.change(fields);
  });

describe("a project's digest", () => {
  it("is sent once, late, for the days the server was off, and never again after a restart", async () => {
    const spent: Record<string, Array<{ day: number; usd_micros: number }>> = { "project-1": [] };
    const warden = await permittingWarden({
      settings: { daily_floors: { "project-1": 20_000_000 }, spent },
    });
    const w = world(
      { runs: 1, wakes: 60 },
      {
        saves: true,
        warden: warden.port,
        // GEN-2 ends outside the newest runs a look reads.
        newest: 1,
        replies: (prompt) => `Hello.\n\n${factsIn(prompt)}`,
      },
    );
    let told: ReadonlyArray<unknown> = [];
    await w
      .run(
        Effect.gen(function* () {
          yield* turnedOn(w, ON);
          yield* w.serve(
            Effect.gen(function* () {
              // Turned on: nothing of the time before is due.
              yield* w.watch;
              expect(reports(w)).toHaveLength(0);
              w.file({ key: "GEN-1", title: "Sort the orders", body: "By date." });
              yield* w.ticket("end", "GEN-2 Add a dark mode toggle");
              yield* w.ticket("end", "GEN-4 Fix the logo");
              yield* w.ticket("ask", "GEN-3 Show prices with tax");
              const today = Math.floor(((yield* backdate(3)) + 3 * DAY) / DAY);
              // Tomorrow too, for a test that runs past midnight.
              spent["project-1"]?.push(
                { day: today, usd_micros: 3_100_000 },
                { day: today + 1, usd_micros: 3_100_000 },
              );
            }),
          );
          yield* w.serve(
            Effect.gen(function* () {
              yield* w.watch;
              yield* w.restsAt("events/4");
              yield* w.watch;
              told = yield* notices;
            }),
          );
          yield* w.serve(Effect.andThen(w.watch, w.restsAt("events/4")));
        }),
      )
      .finally(warden.close);
    const [digest, ...more] = reports(w);
    expect(more).toEqual([]);
    expect(digest?.role).toBe("dispatcher");
    const facts = factsIn(digest?.prompt ?? "");
    expect(facts).toContain('"GEN-3 Show prices with tax" asks: "Merge example/shop#91');
    expect(facts).toContain('**Merged**\n- "GEN-2 Add a dark mode toggle"');
    expect(facts).toContain('- "GEN-1 Sort the orders"');
    expect(facts).toContain("$3.10 so far today, of the $20.00 daily limit.");
    expect(told).toEqual([{ title: "Daily digest", projectId: "project-1", threadId: "thread-1" }]);
  });

  it("asks once more for a fact left out, then sends the facts alone, with one notice", async () => {
    const w = world({ runs: 1, wakes: 60 }, { saves: true });
    let told: ReadonlyArray<unknown> = [];
    await w.run(
      Effect.gen(function* () {
        yield* turnedOn(w, ON);
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.watch;
            yield* w.ticket("end", "GEN-2 Add a dark mode toggle");
            yield* backdate(1.5);
            yield* w.watch;
            yield* w.restsAt("events/6");
            told = yield* notices;
          }),
        );
      }),
    );
    const prompts = reports(w).map((turn) => turn.prompt);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("Left out or changed:");
    expect(prompts[2]).toContain("its facts alone");
    expect(prompts.every((prompt) => prompt.includes("GEN-2 Add a dark mode toggle"))).toBe(true);
    expect(told).toHaveLength(1);
  });

  it.each([
    ["", false],
    [", even if turned on again before its next try", true],
  ])("isn't sent once turned off while it waits for a busy thread%s", async (_, again) => {
    const w = world({ runs: 1, wakes: 60 }, { saves: true, busy: new Set(["wake/3/0"]) });
    let told: ReadonlyArray<unknown> = [];
    await w.run(
      Effect.gen(function* () {
        yield* turnedOn(w, ON);
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.watch;
            yield* w.ticket("end", "GEN-2 Add a dark mode toggle");
            yield* backdate(1.5);
            yield* w.watch;
            yield* w.restsAt("sleep wake/3/0/busy");
            yield* w.minuteKept;
          }),
        );
        yield* w.change({ dispatcher_digest: false });
        if (again) {
          yield* w.serve(w.watch);
          yield* w.change({ dispatcher_digest: true });
        }
        yield* w.wakeSleepers;
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.restsAt("events/4");
            const { delivered, batch } = yield* marked;
            expect(delivered).toBe(batch?.upTo);
            told = yield* notices;
          }),
        );
      }),
    );
    expect(reports(w)).toEqual([]);
    expect(told).toEqual([]);
  });

  it("isn't sent with nothing to tell, nor for a project that didn't turn it on", async () => {
    const w = world({ runs: 1, wakes: 60 }, { saves: true });
    const slots: Array<number> = [];
    await w.run(
      Effect.gen(function* () {
        yield* turnedOn(w, ON);
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.watch;
            slots.push(yield* backdate(2));
            yield* w.watch;
            slots.push((yield* marked).reports?.digest?.slot ?? 0);
          }),
        );
        yield* w.change({ dispatcher_digest: false });
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.ticket("end", "GEN-2 Add a dark mode toggle");
            yield* backdate(2);
            yield* w.watch;
            yield* w.restsAt("events/3");
            expect((yield* marked).reports).toEqual({});
          }),
        );
      }),
    );
    // Looked at and done with, though nothing was sent.
    expect(slots[1]).toBeGreaterThan((slots[0] ?? 0) + 0.9 * DAY);
    expect(reports(w)).toEqual([]);
  });

  it("lists an experiment's card, then the experiment's own question, as waiting for the owner", async () => {
    const w = world(
      { runs: 1, wakes: 60 },
      {
        saves: true,
        experiments: ["stand-in-experiment"],
        replies: (prompt) => `Hello.\n\n${factsIn(prompt)}`,
      },
    );
    await w.run(
      Effect.gen(function* () {
        yield* turnedOn(w, ON);
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const input = {
              project: "example",
              tries: 1,
              each: 10_000,
              limit: 50_000,
              hold: "ask",
            };
            const { runId } = yield* workflows.start(
              "loop-dispatcher-experiment",
              {
                projectId: "project-1",
                workflow: "stand-in-experiment",
                title: "Try the cheap arm first",
                body: "It may win sooner.",
                input,
              },
              {
                idempotencyKey: `${keys.dispatcherExperimentProposals("project-1")}1/`,
                subject: {
                  kind: "thread",
                  key: "thread-1",
                  address: { threadId: "thread-1", projectId: "project-1" },
                  title: "",
                },
              },
            );
            const asks = (id: string) =>
              workflows
                .waitFor(id, (run) => run.status === "waiting")
                .pipe(Effect.timeout("30 seconds"));
            yield* w.watch;
            yield* asks(runId);
            yield* backdate(1.5);
            yield* w.watch;
            yield* w.restsAt("events/3");
            const { questions } = yield* workflows.get(runId);
            yield* workflows.answer(
              runId,
              "experiment",
              { choice: "Yes", asking: questions[0]?.asking ?? "" },
              { label: "test", sessionId: "owner-session" },
            );
            yield* workflows
              .waitFor(runId, (run) => run.status === "completed")
              .pipe(Effect.timeout("30 seconds"));
            const [run] = (yield* workflows.list({ limit: 100 })).filter(
              (one) => one.workflow === "stand-in-experiment",
            );
            yield* asks(run!.runId);
            yield* backdate(1.5);
            yield* w.watch;
            yield* w.restsAt("events/5");
          }),
        );
      }),
    );
    const [first, second, ...more] = reports(w).map((turn) => factsIn(turn.prompt));
    expect(more).toEqual([]);
    expect(first).toContain(
      '**Waiting for you**\n- "Spend at most $0.05 on this experiment? Try the cheap arm first" [Open the run]',
    );
    expect(second).toContain('**Waiting for you**\n- "Go on?" [Open the run]');
    expect(second).not.toContain("Spend at most");
  });
});
