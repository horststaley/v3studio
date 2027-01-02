// The Studio chat's workflows end to end, on the test V3 Studio of `dispatcher-harness.ts`.
import "./globals.ts";

import { STUDIO_PROJECT_FIELDS } from "@t3tools/contracts/studio";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import type { WorkflowProjects } from "../../../apps/server/src/workflows/WorkflowProjects.ts";
import { world } from "./dispatcher-harness.ts";

const { LOOP } = await import("../lib/projects.ts");
const { ON_YES, changeBody } = await import("../lib/studioCard.ts");

type Service = Workflows.Workflows["Service"];
type Change = { field: string; before: Schema.Json; after: Schema.Json };
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused", "failed"];
const YES = "Yes, change them";
const ROUNDS = { field: "rounds", before: 3, after: 5 };
/** What V3 Studio has of the example's project: all a card needs is what the app calls it. */
const projects = {
  read: () => Effect.succeed({ title: "Example Toys" }),
} as unknown as WorkflowProjects["Service"];
const OPUS = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
let runs = 0;

const settled = (workflows: Service, runId: string) =>
  workflows
    .waitFor(
      runId,
      (run) => ENDED.includes(run.status) || (run.status === "waiting" && run.detail === "change"),
    )
    .pipe(Effect.timeout("30 seconds"));

/** Asks as the server's `t3_studio` does, and waits until the card is up or the run ended. */
const ask = (workflows: Service, changes: ReadonlyArray<Change>, project = "example") =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(
      "loop-studio-change",
      { project, changes, chat: "thread-1" },
      { idempotencyKey: `studio/change/${++runs}/` },
    );
    return yield* settled(workflows, runId);
  });

const answer = (workflows: Service, runId: string, choice: string, signed = true) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      "change",
      { choice, asking: questions[0]?.asking ?? "" },
      signed ? { label: "test", sessionId: "owner-session" } : undefined,
    );
    return yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
  });

const open = (workflows: Service) =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(
      "loop-studio",
      { project: "scratch", model: OPUS },
      { idempotencyKey: "studio/0" },
    );
    return yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
  });

/** The chat is open and one card is up; `meanwhile` is saved, and then the owner says yes. */
const asked = async (change: ReadonlyArray<Change>, meanwhile?: Record<string, Schema.Json>) => {
  const w = world(undefined, { saves: true, projects });
  let request: unknown;
  let ended: Effect.Success<ReturnType<typeof answer>> | undefined;
  const versions = await w.run(
    Effect.gen(function* () {
      yield* w.migrate;
      let runId = "";
      const yes = Effect.gen(function* () {
        ended = yield* answer(yield* Workflows.Workflows, runId, YES);
      });
      yield* w.serve(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* open(workflows);
          runId = (yield* ask(workflows, change)).runId;
          request = (yield* workflows.get(runId)).questions[0]?.request;
          if (meanwhile === undefined) yield* yes;
        }),
      );
      if (meanwhile !== undefined) {
        yield* w.change(meanwhile);
        yield* w.serve(yes);
      }
      return yield* w.settings;
    }),
  );
  return { request, ended: ended!, versions, turns: w.turns };
};
const valuesOf = (versions: Awaited<ReturnType<typeof asked>>["versions"]) =>
  versions[0]?.values.entries["example"]?.values;

describe("what the chat may ask for", () => {
  it("is the contract's list, each a setting of a project that the app lets change", () => {
    const yes = Object.entries(STUDIO_PROJECT_FIELDS)
      .filter(([, way]) => way === "yes")
      .map(([key]) => key);
    expect([...ON_YES].toSorted()).toEqual(yes.toSorted());
    const fields: Record<string, object> = LOOP.fields;
    for (const key of Object.keys(STUDIO_PROJECT_FIELDS)) {
      expect(fields[key], key).toBeDefined();
      expect(fields[key], key).not.toMatchObject({ confirm: true });
    }
  });

  it("leaves out everything about spending, sites, merges, labels and what agents are told", () => {
    expect(
      Object.keys(LOOP.fields)
        .filter((key) => !Object.hasOwn(STUDIO_PROJECT_FIELDS, key))
        .toSorted(),
    ).toMatchInlineSnapshot(`
      [
        "base",
        "brief_builder",
        "brief_dispatch",
        "brief_dispatcher",
        "brief_reviewer",
        "brief_weekly",
        "dispatcher",
        "dispatcher_all_sites",
        "dispatcher_runs",
        "dispatcher_sites",
        "dispatcher_sites_refused",
        "dispatcher_thread",
        "dispatcher_wakes",
        "done",
        "labels",
        "late_round",
        "merge_method",
        "project",
        "prove",
        "prove_folders",
        "repo",
        "started",
      ]
    `);
  });
});

describe("the Studio chat", () => {
  it("is a thread held to its own role, in no project's folder", async () => {
    const w = world(undefined, { saves: true, projects });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            expect((yield* open(yield* Workflows.Workflows)).status).toBe("completed");
          }),
        );
      }),
    );
    expect(w.turns).toMatchObject([{ step: "chat", role: "studio", thread: undefined }]);
  });

  it("is one thread, and kept, when its first turn dies", async () => {
    const failed = new Map([["chat", "The provider is overloaded"]]);
    const w = world(undefined, { saves: true, projects, failed });
    const kept = await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        let thread: unknown;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            expect((yield* open(workflows)).status).toBe("completed");
            thread = (yield* workflows.stored("engine/studio/thread"))[0]?.value;
          }),
        );
        return thread;
      }),
    );
    expect(w.starts).toEqual(["chat"]);
    expect(kept).toBe("thread-1");
  });
});

describe("a card for a project's settings", () => {
  it("shows each one before and after, and changes them on the owner's Yes", async () => {
    const { request, ended, versions, turns } = await asked([
      ROUNDS,
      { field: "timeout_review", before: "1 hour", after: "2 hours" },
    ]);
    expect(request).toMatchObject({
      title: "Change the workflow settings of Example Toys?",
      kind: "settings",
      choices: [YES, "No"],
      data: {
        body: "Review rounds\n\n- Before: 3\n- After: 5\n\nTime to review\n\n- Before: 1 hour\n- After: 2 hours",
      },
    });
    expect(ended).toMatchObject({
      status: "completed",
      detail: "Changed: Review rounds, Time to review",
    });
    expect(valuesOf(versions)).toMatchObject({ rounds: 5, timeout_review: "2 hours" });
    expect(versions[0]).toMatchObject({
      savedBy: "test",
      note: "Asked for in the Studio chat",
    });
    expect(turns.at(-1)).toMatchObject({
      role: "studio",
      thread: "thread-1",
      headline: "Changed: Review rounds, Time to review",
    });
  });

  it("changes nothing, and says so, when one was changed before the Yes", async () => {
    const { ended, versions, turns } = await asked(
      [ROUNDS, { field: "timeout_review", before: "1 hour", after: "2 hours" }],
      { rounds: 7 },
    );
    expect(ended.detail).toBe(
      "Nothing was changed: Review rounds changed after this card was made. Ask the Studio chat again",
    );
    expect(ended.title).toContain("Nothing was changed");
    expect(valuesOf(versions)).toMatchObject({ rounds: 7, timeout_review: "1 hour" });
    expect(turns.at(-1)?.prompt).toContain("Review rounds changed after this card was made");
  });

  it("changes nothing once the settings it names are another project's", async () => {
    const { ended, versions } = await asked([ROUNDS], { project: "attic-id" });
    expect(ended.detail).toBe(
      "Nothing was changed: Project changed after this card was made. Ask the Studio chat again",
    );
    expect(valuesOf(versions)).toMatchObject({ project: "attic-id", rounds: 3 });
  });

  it("doesn't take another's change for its own, also when it is the same", async () => {
    const { ended, versions } = await asked([ROUNDS], { rounds: ROUNDS.after });
    expect(ended.detail).toBe(
      "Nothing was changed: Review rounds changed after this card was made. Ask the Studio chat again",
    );
    expect(versions[0]?.note).not.toBe("Asked for in the Studio chat");
  });

  it("tells the chat that asked, also before its first turn is over and it is kept", async () => {
    const w = world(undefined, { saves: true, projects });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const { runId } = yield* ask(workflows, [ROUNDS]);
            expect((yield* answer(workflows, runId, YES)).status).toBe("completed");
          }),
        );
      }),
    );
    expect(w.turns).toMatchObject([{ role: "studio", thread: "thread-1" }]);
  });

  it("keeps what was changed meanwhile beside it", async () => {
    const { versions } = await asked([ROUNDS], { ci_polls: 9 });
    expect(valuesOf(versions)).toMatchObject({ rounds: 5, ci_polls: 9 });
  });

  it("changes nothing without the owner's Yes, or for what it can't ask, whoever starts it", async () => {
    const w = world(undefined, { saves: true, projects });
    const versions = await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* Effect.flip(
              ask(workflows, [{ field: "merge_method", before: "squash", after: "merge" }]),
            );
            const why = (changes: ReadonlyArray<Change>, project?: string) =>
              Effect.map(ask(workflows, changes, project), ({ status, detail }) => [
                status,
                detail,
              ]);
            const ends = (change: Change, choice: string, signed?: boolean) =>
              Effect.gen(function* () {
                const { runId } = yield* ask(workflows, [change]);
                return (yield* answer(workflows, runId, choice, signed)).detail;
              });
            expect(yield* ends(ROUNDS, "No")).toBe("Nothing was changed: the owner said no");
            expect(yield* ends(ROUNDS, YES, false)).toBe(
              "Nothing was changed: the answer came from no app the owner signed in to",
            );
            // The settings' own checks hold for a card too.
            expect(yield* ends({ ...ROUNDS, after: 50 }, YES)).toContain("Nothing was changed: ");
            expect(yield* why([{ ...ROUNDS, before: 4 }])).toEqual([
              "stopped",
              "Changed meanwhile: Review rounds",
            ]);
            expect(yield* why([ROUNDS, ROUNDS])).toEqual(["stopped", "A setting is there twice"]);
            expect(yield* why([ROUNDS], "gone")).toEqual([
              "stopped",
              "There is no such project in the workflow settings",
            ]);
          }),
        );
        return yield* w.settings;
      }),
    );
    expect(valuesOf(versions)).toMatchObject({ rounds: 3 });
  });

  it("waits for a chat at work to tell it", async () => {
    const w = world(undefined, { saves: true, projects, busy: new Set(["tell/0"]) });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* open(workflows);
            const { runId } = yield* ask(workflows, [ROUNDS]);
            const { questions } = yield* workflows.get(runId);
            yield* workflows.answer(
              runId,
              "change",
              { choice: "No", asking: questions[0]?.asking ?? "" },
              { label: "test", sessionId: "owner-session" },
            );
            const waits = yield* workflows
              .waitFor(runId, (run) => run.detail === "sleep tell/0/busy")
              .pipe(Effect.timeout("30 seconds"));
            // The card is over before the chat is free to hear of it.
            expect(waits.title).toContain("the owner said no");
            yield* w.minuteKept;
          }),
        );
        yield* w.wakeSleepers;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const [run] = yield* workflows.list({ limit: 1 });
            yield* workflows
              .waitFor(run!.runId, (now) => now.status === "completed")
              .pipe(Effect.timeout("30 seconds"));
          }),
        );
      }),
    );
    expect(w.turns.at(-1)).toMatchObject({ step: "tell/1", role: "studio", thread: "thread-1" });
  });

  it("says models and reviewers whole, from the values themselves", () => {
    const model = { ...OPUS, options: [{ id: "effort", value: "high" }] };
    expect(
      changeBody([
        { field: "dispatcher_model", before: null, after: model },
        {
          field: "reviewers",
          before: [{ name: "a", model: OPUS, images: true }],
          after: [
            { name: "a", model, images: false },
            { name: "b", model: { instanceId: "other", model: "`x`\n- After: `y`" } },
          ],
        },
        { field: "review_order", before: "turns", after: "together" },
      ]),
    ).toMatchInlineSnapshot(`
      "Dispatcher's model

      - Before: Claude Opus 5.6
      - After: claude-opus-5-6 on claudeAgent, effort high

      Reviewers

      - Before: 1. claude-opus-5-6 on claudeAgent, looks at pictures
      - After: 1. claude-opus-5-6 on claudeAgent, effort high; 2. \\<U+0060\\>x\\<U+0060\\>\\<U+000A\\>- After: \\<U+0060\\>y\\<U+0060\\> on other

      Order of the reviewers

      - Before: One after another
      - After: All at once"
    `);
  });
});
