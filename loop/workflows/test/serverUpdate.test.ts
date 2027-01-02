import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DONE, FIRST, mainUpTo, OLD, SECOND, setup as setUp, THIRD } from "./update-harness.ts";
import { REPO, sha } from "./harness.ts";

const TIMEOUT = 60_000;
type Setup = Awaited<ReturnType<typeof setUp>>;

/** A proposal to its end with this answer, the updater saying these lines. */
const whole = async (choice: string, lines: ReadonlyArray<string>, s?: Setup) => {
  const at = s ?? (await setUp());
  at.says(...lines);
  return at.run(
    at.serve((workflows) =>
      Effect.gen(function* () {
        const runId = yield* at.propose(workflows);
        const [question] = (yield* workflows.get(runId)).questions;
        yield* at.answer(workflows, runId, choice);
        return { run: yield* at.ended(workflows, runId), question, calls: at.calls() };
      }),
    ),
  );
};

describe("an update of the server the dispatcher proposes", () => {
  it(
    "shows what is new, and puts exactly that version in on a Yes",
    async () => {
      const { run, question, calls } = await whole("Update", DONE(SECOND));
      const request = question!.request as { title: string; choices: Array<string> };
      const { body } = (question!.request as unknown as { data: { body: string } }).data;
      expect(request.title).toBe("Update the server?");
      expect(request.choices).toEqual(["Update", "Not now"]);
      // These alone: not the version that runs, nor one from before it.
      expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
        "- ` A card says why `",
        "- `` `quotes` stay <b>quoted</b> ``",
      ]);
      expect(body).toContain("waits until no agent works");
      expect(calls).toEqual([`-n /usr/local/sbin/v3studio-update --wait 100 ${SECOND}`]);
      expect(run.status).toBe("completed");
      expect(run.detail).toMatch(
        new RegExp(
          `^The server updated to the version of .*\\d\\d:\\d\\d, with 2 changes \\(${SECOND.slice(0, 7)}\\)$`,
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "changes nothing on a No, or on a Yes from no app",
    async () => {
      const no = await whole("Not now", DONE(SECOND));
      expect(no.calls).toEqual([]);
      expect(no.run.detail).toBe("The owner said not now");
      const s = await setUp();
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const runId = yield* s.propose(workflows);
            yield* s.answer(workflows, runId, "Update", { label: "a program" });
            expect((yield* s.ended(workflows, runId)).detail).toContain("no app the owner");
            expect(s.calls()).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "names what was still at work when the wait ended",
    async () => {
      const { run } = await whole("Update", [
        "v3studio-update: these are still at work after 100 minutes; nothing changed:",
        'thread "Done: the server runs it"',
        'workflow step build of "GEN-7 A made-up ticket"',
      ]);
      expect(run.status).toBe("stopped");
      expect(run.detail).toContain(
        'Nothing changed: after 100 minutes this was still at work: thread "Done: the server runs it", workflow step build of "GEN-7',
      );
    },
    TIMEOUT,
  );

  it(
    "says that it failed and the old version is back",
    async () => {
      const { run } = await whole("Update", [
        "Stop v3studio.service",
        `v3studio-update: ${SECOND} didn't start and answer`,
        "The update stopped at 'started': putting the server back",
        `The server runs ${OLD} again, with its database as it was`,
      ]);
      expect(run.status).toBe("stopped");
      expect(run.detail).toMatch(/^The update failed, and the server is back on the version of /);
      expect(run.detail).toContain("the new version didn't start and answer");
    },
    TIMEOUT,
  );

  it(
    "goes on after the server restarts in the middle, and starts nothing twice",
    async () => {
      const s = await setUp();
      s.says("Stop v3studio.service");
      s.put("going", "");
      s.put("state", "active\n");
      await s.run(
        Effect.gen(function* () {
          const runId = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const id = yield* s.propose(workflows);
              yield* s.answer(workflows, id, "Update");
              yield* s.until(s.begun);
              return id;
            }),
          );
          const after = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              // The new version answers, and the updater still looks at it.
              const looked = s.asked();
              yield* s.until(() => s.asked() > looked + 1);
              expect((yield* workflows.get(runId)).run.endedAt).toBeNull();
              s.logs(...DONE(SECOND).slice(1));
              s.put("state", "inactive\n");
              return yield* s.ended(workflows, runId);
            }),
          );
          s.remove("going");
          expect(after.status).toBe("completed");
          expect(after.detail).toContain("The server updated to");
          expect(s.calls()).toHaveLength(1);
        }),
      );
    },
    TIMEOUT,
  );

  it(
    "says so when an update was cut off, and doesn't start it again",
    async () => {
      const { run, calls } = await whole("Update", ["Stop v3studio.service"]);
      expect(run.status).toBe("stopped");
      expect(run.detail).toContain("The update was cut off");
      expect(run.detail).toContain("--recover");
      expect(calls).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "takes one for cut off, too, whose log ends before it names the version",
    async () => {
      const s = await setUp();
      s.put("unnamed", "");
      s.says("The update stopped at 'started': putting the server back");
      s.put("state", "active\n");
      await s.run(
        Effect.gen(function* () {
          const runId = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const id = yield* s.propose(workflows);
              yield* s.answer(workflows, id, "Update");
              yield* s.until(() => s.asked() > 1);
              return id;
            }),
          );
          s.put("state", "inactive\n");
          yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const run = yield* s.ended(workflows, runId);
              expect(run.detail).toContain("The update was cut off");
              expect(s.calls()).toHaveLength(1);
            }),
          );
        }),
      );
    },
    TIMEOUT,
  );

  it(
    "waits for another update, and then goes",
    async () => {
      const s = await setUp({ times: { tries: 500 } });
      s.put("refuses", "v3studio-update: another update is at work; its log is the newest\n");
      s.says(...DONE(SECOND));
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const runId = yield* s.propose(workflows);
            yield* s.answer(workflows, runId, "Update");
            // Its command ended, so that one read whole what refused it.
            yield* s.until(() => s.calls().length > 0 && s.asked() > 0);
            s.remove("refuses");
            expect((yield* s.ended(workflows, runId)).status).toBe("completed");
            expect(s.calls().length).toBeGreaterThan(1);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "goes again when the other update it waits for restarts the server",
    async () => {
      const s = await setUp();
      s.put("refuses", "v3studio-update: another update is at work; its log is the newest\n");
      s.put("state", "active\n");
      s.says(...DONE(SECOND));
      await s.run(
        Effect.gen(function* () {
          const runId = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const id = yield* s.propose(workflows);
              yield* s.answer(workflows, id, "Update");
              // Its command ended, and it waits for the other one.
              yield* s.until(() => s.asked() > 1);
              return id;
            }),
          );
          s.remove("refuses");
          s.put("state", "inactive\n");
          yield* s.serve((workflows) =>
            Effect.gen(function* () {
              expect((yield* s.ended(workflows, runId)).status).toBe("completed");
              expect(s.calls()).toHaveLength(2);
            }),
          );
        }),
      );
    },
    TIMEOUT,
  );

  it(
    "takes a Not now to the card it replaces for a no, so an Update to this one would count",
    async () => {
      const s = await setUp();
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            for (const [choice, reason] of [
              ["Not now", "The owner had already said no to the card it was to replace"],
              ["Update", "The owner had already answered the card it was to replace"],
            ] as const) {
              s.says("v3studio-update: the build failed; nothing changed");
              const old = yield* s.propose(workflows);
              yield* s.answer(workflows, old, choice);
              yield* s.ended(workflows, old);
              const runId = yield* s.propose(workflows, {
                replaces: { run: old, question: "update" },
              });
              yield* s.ended(workflows, runId);
              // Why its card went decides whether a Yes that was quicker counts: `dispatcherCards.ts`.
              const { steps } = yield* workflows.get(runId);
              expect(steps.find(({ name }) => name === "update")?.result).toEqual({
                withdrawn: { by: `run ${runId}`, reason },
              });
            }
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "puts in what the card showed, also when main moved on, and takes one Yes once",
    async () => {
      const s = await setUp();
      s.says(...DONE(SECOND));
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const runId = yield* s.propose(workflows);
            s.github.mainline = mainUpTo(THIRD);
            const second = yield* s.propose(workflows);
            expect((yield* workflows.get(second)).run.detail).toContain("already");
            const { name, asking } = (yield* workflows.get(runId)).questions[0]!;
            const yes = workflows.answer(
              runId,
              name,
              { choice: "Update", asking: asking! },
              { label: "phone", sessionId: "phone" },
            );
            yield* yes;
            yield* Effect.exit(yes);
            yield* s.ended(workflows, runId);
            yield* Effect.exit(yes);
            // Its own card, too, is used up by then: a new proposal asks anew.
            const third = yield* s.propose(workflows);
            expect((yield* workflows.get(third)).run.status).toBe("waiting");
            expect(s.calls()).toEqual([expect.stringContaining(SECOND)]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "ends, and doesn't keep the next one from starting, when GitHub doesn't say what is new",
    async () => {
      const s = await setUp({ times: { ask: 10 } });
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            s.github.moved = true;
            const { run } = yield* workflows.get(yield* s.propose(workflows));
            expect([run.status, run.detail]).toEqual([
              "stopped",
              expect.stringContaining("GitHub didn't say what is new"),
            ]);
            s.github.moved = false;
            const next = yield* s.propose(workflows);
            expect((yield* workflows.get(next)).questions).toHaveLength(1);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "takes the newest version whose every check is green",
    async () => {
      const s = await setUp();
      s.github.checks.set(SECOND, [{ name: "Test", status: "in_progress", conclusion: null }]);
      s.says(...DONE(FIRST));
      const { calls } = await whole("Update", DONE(FIRST), s);
      expect(calls).toEqual([expect.stringContaining(FIRST)]);
    },
    TIMEOUT,
  );

  it(
    "takes it also when many newer ones aren't green",
    async () => {
      const s = await setUp();
      const red = Array.from({ length: 25 }, (_, nth) => ({
        sha: sha(`red ${nth}`),
        at: "2027-01-02T07:00:00Z",
        title: "fix: one whose checks failed",
      }));
      s.github.mainline = [...red, ...mainUpTo(SECOND)];
      for (const one of red) {
        s.github.checks.set(one.sha, [
          { name: "Test", status: "completed", conclusion: "failure" },
        ]);
      }
      const { calls } = await whole("Update", DONE(SECOND), s);
      expect(calls).toEqual([expect.stringContaining(SECOND)]);
    },
    TIMEOUT,
  );

  it(
    "says what to run in place of a Yes when it needs the password",
    async () => {
      const s = await setUp();
      s.github.files.set("loop/warden/loop-warden.service", "[Unit]\nAfter=x\n");
      s.says(...DONE(SECOND));
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const runId = yield* s.propose(workflows);
            const [question] = (yield* workflows.get(runId)).questions;
            const request = question!.request as unknown as {
              choices: Array<string>;
              data: { body: string };
            };
            expect(request.choices).toEqual(["OK"]);
            const folder = `~/v3studio-${SECOND.slice(0, 7)}`;
            expect(request.data.body).toContain(
              [
                "```",
                `git clone --filter=blob:none https://github.com/${REPO}.git ${folder}`,
                `git -C ${folder} checkout --detach ${SECOND}`,
                `${folder}/loop/update/setup-version.sh ${SECOND}`,
                "```",
              ].join("\n"),
            );
            expect(request.data.body).toContain("loop/warden/loop-warden.service");
            expect(request.data.body).toMatch(new RegExp(`\\n\\nVersion ${SECOND.slice(0, 7)}$`));
            yield* s.answer(workflows, runId, "OK");
            expect((yield* s.ended(workflows, runId)).status).toBe("stopped");
            expect(s.calls()).toEqual([]);
            // Once those lines have run, it is an update like any other.
            s.setUpWith("[Unit]\nAfter=x\n");
            const next = yield* s.propose(workflows);
            yield* s.answer(workflows, next, "Update");
            expect((yield* s.ended(workflows, next)).status).toBe("completed");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "ends a password card as any other when it is taken back or replaced",
    async () => {
      const s = await setUp();
      s.github.files.set("loop/warden/loop-warden.service", "[Unit]\nAfter=x\n");
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const first = yield* s.propose(workflows);
            const second = yield* s.propose(workflows, {
              replaces: { run: first, question: "update" },
            });
            expect((yield* s.ended(workflows, first)).detail).toBe(
              "The dispatcher put up a newer card in its place before the owner answered",
            );
            yield* workflows.withdraw(second, "update", { by: "the project's dispatcher" });
            expect((yield* s.ended(workflows, second)).detail).toBe(
              "The dispatcher took it back before the owner answered",
            );
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "is refused to a project that isn't the one the updater's own config names",
    async () => {
      const s = await setUp({ repo: "someone/else" });
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const runId = yield* s.propose(workflows);
            const { run } = yield* workflows.get(runId);
            expect(run.status).toBe("stopped");
            expect(run.detail).toContain("Only the dispatcher of the project that is V3 Studio");
            expect(s.calls()).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "holds the update back while another run uses an answer of the owner's",
    async () => {
      // Long enough for a busy machine to see the hold before it goes.
      const s = await setUp({ times: { settle: 5000 } });
      s.says("Waiting for:");
      s.put("going", "");
      s.put("state", "active\n");
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const ticket = yield* s.ticket("twice", "GEN-9 A made-up ticket");
            const runId = yield* s.propose(workflows);
            yield* s.answer(workflows, runId, "Update");
            yield* s.until(s.begun);
            expect(yield* s.kept).not.toContain("at-work/answer/");
            const held = s.kept.pipe(
              Effect.map((kept) => kept.includes(`at-work/answer/${runId}`)),
            );
            yield* s.answer(workflows, ticket.runId, "Go on");
            yield* s.once(held);
            // It asks again, so that answer is used up.
            yield* s.once(Effect.map(held, (now) => !now));
            s.logs(...DONE(SECOND));
            s.put("state", "inactive\n");
            s.remove("going");
            expect((yield* s.ended(workflows, runId)).status).toBe("completed");
            expect(yield* s.kept).not.toContain("at-work/answer/");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "holds it back for an answer given just before its own Yes, too",
    async () => {
      const s = await setUp({ times: { settle: 25_000 } });
      s.says(...DONE(SECOND));
      s.put("going", "");
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const ticket = yield* s.ticket("twice", "GEN-9 A made-up ticket");
            yield* s.answer(workflows, ticket.runId, "Go on");
            const runId = yield* s.propose(workflows);
            yield* s.answer(workflows, runId, "Update");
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
    "goes on holding it back for that answer after a restart",
    async () => {
      const s = await setUp({ times: { settle: 25_000 } });
      s.says("Waiting for:");
      s.put("going", "");
      s.put("state", "active\n");
      await s.run(
        Effect.gen(function* () {
          const held = (runId: string) =>
            s.once(Effect.map(s.kept, (kept) => kept.includes(`at-work/answer/${runId}`)));
          const runId = yield* s.serve((workflows) =>
            Effect.gen(function* () {
              const ticket = yield* s.ticket("twice", "GEN-9 A made-up ticket");
              const id = yield* s.propose(workflows);
              yield* s.answer(workflows, id, "Update");
              yield* s.until(s.begun);
              yield* s.answer(workflows, ticket.runId, "Go on");
              yield* held(id);
              return id;
            }),
          );
          yield* s.serve((workflows) =>
            Effect.gen(function* () {
              // It looked anew, so what it holds by now isn't left from before.
              const looked = s.asked();
              yield* s.until(() => s.asked() > looked + 1);
              yield* held(runId);
              s.logs(...DONE(SECOND));
              s.put("state", "inactive\n");
              expect((yield* s.ended(workflows, runId)).status).toBe("completed");
              expect(yield* s.kept).not.toContain("at-work/answer/");
            }),
          );
          s.remove("going");
        }),
      );
    },
    TIMEOUT,
  );

  it(
    "holds it back, too, for an answer given while it rests between two tries",
    async () => {
      const s = await setUp({ times: { settle: 5000, busy: 5000 } });
      s.put("refuses", "v3studio-update: another update is at work; its log is the newest\n");
      s.says(...DONE(SECOND));
      await s.run(
        s.serve((workflows) =>
          Effect.gen(function* () {
            const ticket = yield* s.ticket("twice", "GEN-9 A made-up ticket");
            const runId = yield* s.propose(workflows);
            yield* s.answer(workflows, runId, "Update");
            // The first try ended, and it rests.
            yield* s.until(() => s.calls().length > 0 && s.asked() > 0);
            s.remove("refuses");
            yield* s.answer(workflows, ticket.runId, "Go on");
            yield* s.once(Effect.map(s.kept, (kept) => kept.includes(`at-work/answer/${runId}`)));
            expect((yield* s.ended(workflows, runId)).status).toBe("completed");
            expect(s.calls()).toHaveLength(2);
            expect(yield* s.kept).not.toContain("at-work/answer/");
          }),
        ),
      );
    },
    TIMEOUT,
  );
});
