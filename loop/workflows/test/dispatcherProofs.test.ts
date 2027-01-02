// What a project's dispatcher reads of its proofs, from what its runs kept and the fake Aristotle:
// no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as aristotle from "../lib/aristotle.ts";
import * as keys from "../lib/keys.ts";
import type { ProofRecord } from "../lib/schemas.ts";
import { world } from "./dispatcher-harness.ts";
import { ARISTOTLE_KEY, type FakeTask, installAristotle } from "./harness.ts";

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-proofs-"));
afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
let made = 0;

const HEAD = "3f2a9c1".padEnd(40, "0");
const record = (over: Partial<ProofRecord>): ProofRecord => ({
  purpose: "proof",
  ticket: "GEN-1901",
  head: HEAD,
  files: ["src/ring.c"],
  state: "started",
  at: "2026-12-20T10:00:00.000Z",
  sent: { step: "proof/1/start", at: over.at ?? "2026-12-20T10:00:00.000Z" },
  ...over,
});
/** One of a proof sent before runs kept when they send. */
const older = (over: Partial<ProofRecord>): ProofRecord => {
  const { sent: _, ...rest } = record(over);
  return rest;
};

const RESULT = {
  status: "COMPLETE",
  summary: "Assumes head starts below 8.",
  properties: [
    { name: "push_in_bounds", outcome: "proved", states: "push never writes past data." },
    {
      name: "pop_in_bounds",
      outcome: "refuted",
      states: "pop never reads past data.",
      evidence_message: "tail = 8 reads data[8]",
    },
  ],
};

type Options = Omit<Parameters<typeof installAristotle>[1], "script">;

/**
 * What looks at the project's proofs give, one for each of `asked`. Each task of `script` is sent
 * to the fake first and watched once, and `kept` makes the runs' records of where they are.
 */
const look = async (
  kept: (
    on: ReadonlyArray<NonNullable<ProofRecord["on"]>>,
    /** Each one's properties as they read after its watch. */
    marks: ReadonlyArray<ReadonlyArray<{ readonly id: string; readonly mark: string }>>,
  ) => Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, ProofRecord>>>>>>,
  asked: ReadonlyArray<{ readonly projectId?: string; readonly runId?: string }>,
  script: ReadonlyArray<FakeTask> = [],
  /** With `continues`, every task after the first goes into the first one's project. */
  { continues = false, ...options }: Options & { readonly continues?: boolean } = {},
) => {
  const own = NodePath.join(folder, `${++made}`);
  const upload = NodePath.join(own, "upload");
  NodeFS.mkdirSync(NodePath.join(upload, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(upload, "src", "ring.c"), "int a;\n");
  const fake = installAristotle(own, { script, ...options });
  const w = world({ runs: 2, wakes: 6 }, { aristotle: fake.config });
  const read = await w.run(
    Effect.gen(function* () {
      const on: Array<NonNullable<ProofRecord["on"]>> = [];
      const marks: Array<ReadonlyArray<{ readonly id: string; readonly mark: string }>> = [];
      for (const [at] of script.entries()) {
        const what = { folder: upload, prompt: "Prove it.", count: 1, name: `loop run-${at}` };
        const sent =
          continues && at > 0
            ? yield* aristotle.continueProject(fake.config, on[0]!.project, what)
            : yield* aristotle.submit(fake.config, what);
        if (sent.state !== "started") return yield* Effect.die("The fake didn't start");
        yield* aristotle.watch(fake.config, sent.project, sent.task, 300);
        on.push({ project: sent.project, task: sent.task, url: sent.url });
        marks.push((yield* aristotle.propertiesOf(fake.config, sent.project)) ?? []);
      }
      const before = fake.read()!.calls.length;
      yield* w.migrate;
      const runs = yield* w.serve(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          for (const [project, byRun] of Object.entries(kept(on, marks))) {
            for (const [runId, records] of Object.entries(byRun)) {
              yield* workflows.storeSet(keys.proofRecordsOf(project, runId), records as never);
            }
          }
          yield* w.watch;
          yield* w.restsAt("events/2");
          return yield* Effect.forEach(asked, (payload, at) =>
            Effect.gen(function* () {
              const { runId } = yield* workflows.start(
                "loop-dispatcher-proofs",
                { projectId: "project-1", ...payload },
                { idempotencyKey: `look/${at}/` },
              );
              yield* workflows
                .waitFor(runId, (run) => run.endedAt !== null || run.status === "paused")
                .pipe(Effect.timeout("30 seconds"));
              return (yield* workflows.get(runId)).run;
            }),
          );
        }),
      );
      return { runs, calls: fake.read()!.calls.slice(before) };
    }),
  );
  // It starts, continues, answers and cancels nothing, and keeps the key to itself.
  for (const call of read.calls) {
    expect(["show", "properties", "questions", "balance"]).toContain(call[0]);
    expect(call).not.toContain("--answer");
  }
  expect(JSON.stringify(read.runs)).not.toContain(ARISTOTLE_KEY);
  return read.runs;
};

const given = (run: { readonly result: unknown } | undefined) =>
  run!.result as {
    readonly text: string;
    readonly credits: string;
    readonly proofs: ReadonlyArray<Record<string, unknown>>;
    readonly note?: string;
  };

describe("a dispatcher's look at its project's proofs", () => {
  it("says how each stands now, by its record and by Aristotle, the last changed first", async () => {
    const [run] = await look(
      ([going, out, budget, done]) => ({
        "project-1": {
          "run-1": {
            spec: record({
              purpose: "spec",
              on: going!,
              cost: { credits: 9_810_000, of: "run", at: "2026-12-20T10:30:00.000Z" },
            }),
            "proof/1": record({ on: out!, at: "2026-12-20T09:00:00.000Z" }),
            "proof/2": record({ on: budget!, at: "2026-12-20T08:00:00.000Z" }),
            "proof/3": record({ on: done!, at: "2026-12-20T07:00:00.000Z" }),
          },
          "run-2": {
            "proof/1": record({
              state: "never",
              why: "Aristotle had no credits left",
              at: "2026-12-20T06:00:00.000Z",
            }),
            "proof/2": record({
              state: "sending",
              sent: { step: "proof/2/start", at: "2026-12-20T05:00:00.000Z" },
              at: "2026-12-20T05:00:00.000Z",
            }),
          },
        },
      }),
      [{}],
      [
        { hold: true, result: RESULT },
        { result: { ...RESULT, status: "PAUSED", scope: "organization" } },
        { result: { ...RESULT, status: "PAUSED", scope: "member" } },
        { result: RESULT },
      ],
      { credits: [0] },
    );
    expect(run!.status).toBe("completed");
    const { text, credits, proofs, note } = given(run);
    expect(text).toBe("6 proofs. On Aristotle, no credits are left.");
    expect(credits).toBe("no");
    expect(proofs.map(({ runId, of, state, why }) => [runId, of, state, why])).toEqual([
      ["run-1", "base branch", "going", undefined],
      ["run-1", "pull request", "paused", "Aristotle ran out of credits"],
      [
        "run-1",
        "pull request",
        "paused",
        "the loop's Aristotle login used up its monthly credit budget",
      ],
      ["run-1", "pull request", "ended", undefined],
      ["run-2", "pull request", "never started", "Aristotle had no credits left"],
      [
        "run-2",
        "pull request",
        "not known",
        "it was sent, but Aristotle hasn't shown whether it started",
      ],
    ]);
    expect(proofs[3]).toMatchObject({ ended: "COMPLETE", found: "1 refuted, 1 proved" });
    // How long the one going has run, and Aristotle's last sign of life.
    expect(note).toMatch(/don't by themselves mean that it is stuck/);
    expect(proofs[0]).toMatchObject({
      sent: "2026-12-20T10:00:00.000Z",
      updated: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    // What it had cost when its run last read that; nothing of one whose cost was never read.
    expect(proofs.map(({ cost }) => cost)).toEqual([
      "As of 2026-12-20T10:30:00.000Z: Aristotle's run has cost 981 credits so far.",
      ...Array.from({ length: 5 }, () => undefined),
    ]);
    expect(proofs[4]).not.toHaveProperty("sent");
    // In brief: the properties are for a look at one run.
    expect(proofs[3]).not.toHaveProperty("properties");
  });

  it("gives one run's proofs whole, and another project's to nobody", async () => {
    const mine = { on: undefined as ProofRecord["on"] };
    const [own, other, elsewhere] = await look(
      ([asks, done]) => {
        mine.on = done!;
        return {
          "project-1": { "run-1": { "proof/1": record({ on: done! }) } },
          "project-2": { "run-9": { "proof/1": record({ on: asks! }) } },
        };
      },
      [{ runId: "run-1" }, { runId: "run-9" }, { projectId: "project-2" }],
      [{ questions: [{ id: "q-1", content: "May head start at 8?" }] }, { result: RESULT }],
    );
    expect(given(own)).toEqual({
      text: "1 proof. On Aristotle, credits are left.",
      credits: "yes",
      proofs: [
        {
          runId: "run-1",
          ticket: "GEN-1901",
          of: "pull request",
          head: HEAD,
          files: ["src/ring.c"],
          state: "ended",
          sent: "2026-12-20T10:00:00.000Z",
          updated: expect.any(String),
          ended: "COMPLETE",
          page: mine.on!.url,
          found: "1 refuted, 1 proved",
          summary: RESULT.summary,
          properties: [
            { name: "push_in_bounds", result: "proved", states: "push never writes past data." },
            {
              name: "pop_in_bounds",
              result: "refuted",
              states: "pop never reads past data.",
              why: "tail = 8 reads data[8]",
            },
          ],
          questions: [],
        },
      ],
    });
    expect(given(other)).toMatchObject({ proofs: [], text: expect.stringMatching(/^No proof/) });
    // No dispatcher is on for that project, whoever starts the look.
    expect(elsewhere).toMatchObject({ status: "stopped", result: null });
  });

  it("counts an earlier proof's property its run never sent back, as the run does", async () => {
    const [run] = await look(
      ([first, second], [before]) => ({
        "project-1": {
          "run-1": {
            "proof/1": record({
              on: {
                ...first!,
                task: second!.task,
                before: { properties: before!, questions: [], carried: [before![1]!.id] },
              },
            }),
          },
        },
      }),
      [{ runId: "run-1" }],
      [{ result: RESULT }, { result: RESULT }],
      { continues: true },
    );
    expect(given(run).proofs).toMatchObject([
      { state: "ended", found: "1 refuted", properties: [{ name: "pop_in_bounds" }] },
    ]);
  });

  it("leaves an earlier proof's properties out, and goes by what the run took as its result", async () => {
    const counted = {
      status: "COMPLETE",
      updated: null,
      summary: "",
      url: null,
      left: [],
      uncounted: "it holds another version of src/ring.h",
    };
    const [run] = await look(
      ([first, second], [before, marks]) => ({
        "project-1": {
          "run-1": {
            "proof/1": record({
              on: { ...second!, before: { properties: before!, questions: [] } },
            }),
            "proof/2": record({
              state: "ended",
              on: first!,
              // The second reads otherwise on Aristotle by now, so its words may be another's.
              result: {
                ...counted,
                properties: [
                  { ...marks![0]!, name: "push_in_bounds", outcome: "proved", why: "" },
                  { id: marks![1]!.id, mark: "old", name: "pop", outcome: "proved", why: "" },
                ],
              },
              at: "2026-12-20T09:00:00.000Z",
            }),
          },
        },
      }),
      [{ runId: "run-1" }],
      [
        { result: { ...RESULT, properties: RESULT.properties.slice(0, 1) } },
        { result: { ...RESULT, properties: RESULT.properties.slice(1) } },
      ],
      { continues: true },
    );
    expect(given(run).proofs).toMatchObject([
      { state: "ended", found: "1 refuted", properties: [{ name: "pop_in_bounds" }] },
      {
        state: "ended",
        why: "it doesn't count for this version: it holds another version of src/ring.h; a later proof went into its Aristotle project since, so what its properties state is as they read now; a property given without its words reads otherwise on Aristotle by now",
        found: "2 proved",
      },
    ]);
    expect(given(run).proofs[1]!["properties"]).toEqual([
      { name: "push_in_bounds", result: "proved", states: "push never writes past data." },
      { name: "pop", result: "proved" },
    ]);
  });

  it("says that a proof doesn't count for this version, also while it is paused or goes on", async () => {
    const uncounted = "it holds another version of src/ring.h";
    const result = { status: "PAUSED", updated: null, summary: "", url: null, properties: [] };
    const [run] = await look(
      ([paused, going]) => ({
        "project-1": {
          "run-1": {
            "proof/1": record({
              state: "ended",
              on: paused!,
              result: { ...result, left: [], uncounted },
            }),
            "proof/2": record({
              state: "ended",
              on: going!,
              result: { ...result, left: [], uncounted },
              at: "2026-12-20T09:00:00.000Z",
            }),
          },
        },
      }),
      [{}],
      [{ result: { ...RESULT, status: "PAUSED", scope: "organization" } }, { hold: true }],
    );
    const why = `it doesn't count for this version: ${uncounted}`;
    expect(given(run).proofs).toMatchObject([
      { state: "paused", why: `Aristotle ran out of credits; ${why}` },
      { state: "going", why },
    ]);
  });

  it("asks again of a proof an answer may have set going, until a later one has its task", async () => {
    const left = {
      status: "COMPLETE",
      updated: null,
      summary: "",
      url: null,
      properties: [],
      left: ["May head start at 8?"],
    };
    const script: ReadonlyArray<FakeTask> = [{ hold: true, result: RESULT }];
    const ended = (on: ProofRecord["on"]) => record({ state: "ended", on: on!, result: left });
    const [answered] = await look(
      ([on]) => ({ "project-1": { "run-1": { "proof/1": ended(on) } } }),
      [{ runId: "run-1" }],
      script,
      { conversation: "new" },
    );
    expect(given(answered).proofs).toMatchObject([{ state: "going", questions: [] }]);
    // Also one whose task its run never learned, as the CLI couldn't list it yet.
    const [unlisted] = await look(
      ([on]) => ({ "project-1": { "run-1": { "proof/1": ended({ ...on!, task: null }) } } }),
      [{ runId: "run-1" }],
      script,
      { conversation: "new" },
    );
    expect(given(unlisted).proofs).toMatchObject([{ state: "going", questions: [] }]);
    // Also one whose run couldn't tell whether it left a question.
    const { left: _, ...untold } = left;
    const [untoldNow] = await look(
      ([on]) => ({
        "project-1": {
          "run-1": { "proof/1": record({ state: "ended", on: on!, result: untold }) },
        },
      }),
      [{ runId: "run-1" }],
      script,
      { conversation: "new" },
    );
    expect(given(untoldNow).proofs).toMatchObject([{ state: "going", questions: [] }]);
    const [both] = await look(
      ([on]) => ({
        "project-1": {
          "run-1": { "proof/1": ended(on), "proof/2": record({ on: on! }) },
          "run-2": { "proof/1": record({ on: on!, at: "2026-12-20T11:00:00.000Z" }) },
        },
      }),
      [{ runId: "run-1" }],
      script,
      { conversation: "new" },
    );
    expect(given(both).proofs).toMatchObject([
      { state: "ended", questions: ["May head start at 8?"] },
      { state: "not known", why: "a later proof went into its Aristotle project since" },
    ]);
    // Nor is one that was paused said to have ended.
    const [paused] = await look(
      ([on], [marks]) => ({
        "project-1": {
          "run-1": {
            "proof/1": record({
              state: "ended",
              on: on!,
              result: {
                ...left,
                status: "PAUSED",
                left: [],
                properties: [{ ...marks![0]!, name: "push_in_bounds", outcome: "proved", why: "" }],
              },
            }),
          },
          "run-2": { "proof/1": record({ on: on!, at: "2026-12-20T11:00:00.000Z" }) },
        },
      }),
      [{ runId: "run-1" }],
      [{ result: RESULT }],
      { conversation: "new" },
    );
    expect(given(paused).proofs).toMatchObject([
      {
        state: "not known",
        why: "it was paused, and a later proof went into its Aristotle project since; what its properties state is as they read now",
      },
    ]);
    expect(given(paused).proofs[0]).not.toHaveProperty("ended");
  });

  it("gives no properties of a project another proof went into since, whosever it is", async () => {
    const sent = { step: "proof/1/start", at: "2026-12-20T11:00:00.000Z" };
    for (const other of [
      (on: ProofRecord["on"]) => record({ on: on!, sent }),
      // Nothing shows yet whether it started there.
      (on: ProofRecord["on"]) => record({ state: "sending", sent: { ...sent, into: on!.project } }),
      // Its reply was lost, and it was sent again as a new project.
      (on: ProofRecord["on"]) => record({ lost: { into: on!.project, at: sent.at } }),
    ]) {
      const [run] = await look(
        ([first, second]) => ({
          "project-1": { "run-1": { "proof/1": record({ on: first! }) } },
          "project-2": { "run-9": { "proof/1": other(second) } },
        }),
        [{ runId: "run-1" }],
        [{ result: RESULT }, { result: RESULT }],
        { continues: true },
      );
      // How its own task stands is still its own.
      expect(given(run).proofs).toMatchObject([
        {
          state: "ended",
          why: "a later proof went into its Aristotle project since, so its own properties can't be told",
        },
      ]);
      expect(given(run).proofs[0]).not.toHaveProperty("properties");
      expect(given(run).proofs[0]).not.toHaveProperty("found");
    }
  });

  it("takes a proof sent before runs kept when for the earlier one, however late it changed", async () => {
    const script: ReadonlyArray<FakeTask> = [{ result: RESULT }, { result: RESULT }];
    const overtaken = "a later proof went into its Aristotle project since";
    for (const [state, why] of [
      ["lost", overtaken],
      ["started", `${overtaken}, so its own properties can't be told`],
    ] as const) {
      const [run] = await look(
        ([first, second]) => ({
          "project-1": {
            "run-1": {
              "proof/1": older({
                state,
                on: first!,
                at: "2026-12-20T11:00:00.000Z",
                ...(state === "lost" ? { why } : {}),
              }),
              "proof/2": record({ on: second! }),
            },
          },
        }),
        [{ runId: "run-1" }],
        script,
        { continues: true },
      );
      const [first, second] = given(run).proofs;
      expect(first).toMatchObject({ why });
      expect(first).not.toHaveProperty("properties");
      expect(second).toMatchObject({ state: "ended", properties: [{}, {}] });
      expect(second).not.toHaveProperty("why");
    }
  });

  it("says that an ended proof's properties may have been restated by a later one", async () => {
    const after =
      "a later proof went into its Aristotle project since, so what its properties state";
    const proved = { name: "push_in_bounds", result: "proved" };
    for (const [project, why, property] of [
      [
        "project-1",
        `${after} is as they read now`,
        { ...proved, states: "push never writes past data." },
      ],
      // Those words may be another V3 Studio project's, so they aren't given.
      ["project-2", `${after} can't be told`, proved],
    ] as const) {
      const [run] = await look(
        ([first, second], [marks]) => {
          const ended = record({
            state: "ended",
            on: first!,
            result: {
              status: "COMPLETE",
              updated: null,
              summary: "",
              url: null,
              left: [],
              properties: [{ ...marks![0]!, name: "push_in_bounds", outcome: "proved", why: "" }],
            },
          });
          const later = record({ on: second!, at: "2026-12-20T11:00:00.000Z" });
          return project === "project-1"
            ? { "project-1": { "run-1": { "proof/1": ended }, "run-2": { "proof/1": later } } }
            : {
                "project-1": { "run-1": { "proof/1": ended } },
                "project-2": { "run-2": { "proof/1": later } },
              };
        },
        [{ runId: "run-1" }],
        [{ result: RESULT }, { result: RESULT }],
        { continues: true },
      );
      expect(given(run).proofs).toMatchObject([{ state: "ended", why, found: "1 proved" }]);
      expect(given(run).proofs[0]!["properties"]).toEqual([property]);
    }
  });

  it("says what it couldn't read again of an ended proof", async () => {
    const ended = (on: ProofRecord["on"], marks: ReadonlyArray<{ id: string; mark: string }>) =>
      record({
        state: "ended",
        on: on!,
        result: {
          status: "COMPLETE",
          updated: null,
          summary: "",
          url: null,
          properties: [{ ...marks[0]!, name: "push_in_bounds", outcome: "proved", why: "" }],
          left: ["May head start at 8?"],
        },
      });
    const unsaid =
      "an answer may have set it going again since, and Aristotle didn't say how it stands just now";
    const unworded = "Aristotle didn't say just now what its properties state";
    for (const [options, why] of [
      [{ conversation: "new", looks: "limited" }, unsaid],
      [
        { conversation: "new", looks: "limited", propertiesLimitedFrom: 2 },
        `${unsaid}; ${unworded}`,
      ],
      // In a project of tasks no answer sets one going again.
      [{ propertiesLimitedFrom: 2 }, unworded],
    ] as const) {
      const [run] = await look(
        ([on], [marks]) => ({ "project-1": { "run-1": { "proof/1": ended(on, marks!) } } }),
        [{ runId: "run-1" }],
        [{ result: RESULT }],
        options,
      );
      expect(given(run).proofs).toMatchObject([
        { state: "ended", why, questions: ["May head start at 8?"] },
      ]);
    }
    // No later proof is on record, yet the property changed, as by hand.
    const [changed] = await look(
      ([on], [marks]) => ({
        "project-1": { "run-1": { "proof/1": ended(on, [{ id: marks![0]!.id, mark: "old" }]) } },
      }),
      [{ runId: "run-1" }],
      [{ result: RESULT }],
    );
    expect(given(changed).proofs).toMatchObject([
      { why: "a property given without its words reads otherwise on Aristotle by now" },
    ]);
    expect(given(changed).proofs[0]!["properties"]).toEqual([
      { name: "push_in_bounds", result: "proved" },
    ]);
  });

  it("tells a proof of another version from one whose files couldn't be read back", async () => {
    const other = (why: string) => ({ "proof/1": record({ state: "other", why }) });
    const [older, unread] = await look(
      () => ({
        "project-1": {
          "run-1": other("Aristotle's project has no src/ring.c"),
          "run-2": other(aristotle.UNREAD),
        },
      }),
      [{ runId: "run-1" }, { runId: "run-2" }],
    );
    expect(given(older).proofs).toMatchObject([
      {
        state: "not known",
        why: "it isn't a proof of this version: Aristotle's project has no src/ring.c",
      },
    ]);
    expect(given(unread).proofs).toMatchObject([
      {
        state: "not known",
        why: "whether it is a proof of this version can't be told, as Aristotle's CLI couldn't read its files back",
      },
    ]);
  });

  it("says when Aristotle last changed one it can't place, but no earlier proof's time", async () => {
    const script: ReadonlyArray<FakeTask> = [
      {
        result: RESULT,
        questions: [{ id: "q-1", content: "May head start at 8?" }],
        endsAsking: 0,
      },
    ];
    const before = { properties: [], questions: [] };
    for (const [earlier, time] of [
      [undefined, expect.any(String)],
      ["2026-12-19T10:00:00.000Z", expect.any(String)],
      // Its task last changed before this proof was sent.
      ["2099-01-01T00:00:00.000Z", undefined],
    ] as const) {
      const [run] = await look(
        ([on]) => ({
          "project-1": {
            "run-1": {
              "proof/1": record({
                on: {
                  ...on!,
                  ...(earlier === undefined ? {} : { before: { ...before, updated: earlier } }),
                },
              }),
            },
          },
        }),
        [{ runId: "run-1" }],
        script,
        { conversation: "new", looks: "unread" },
      );
      const [proof] = given(run).proofs;
      expect(proof).toMatchObject({ state: "not known" });
      expect(proof!["updated"]).toEqual(time);
    }
  });

  it("gives the latest ten in brief, and all of one run's", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, round) => [`proof/${round + 1}`, record({ state: "never" })]),
    );
    const [brief, whole] = await look(
      () => ({ "project-1": { "run-1": many } }),
      [{}, { runId: "run-1" }],
    );
    expect(given(brief).proofs).toHaveLength(10);
    expect(given(brief).text).toContain("10 proofs, the latest of 12.");
    expect(given(whole).proofs).toHaveLength(12);
  });

  it("doesn't say that nothing is asked or found when that can't be told", async () => {
    const script: ReadonlyArray<FakeTask> = [
      { questions: [{ id: "q-1", content: "May head start at 8?" }] },
    ];
    const why = "its open questions can't be told";
    const [unlisted] = await look(
      ([on]) => ({ "project-1": { "run-1": { "proof/1": record({ on: on! }) } } }),
      [{ runId: "run-1" }],
      script,
      { looks: "unasked" },
    );
    // Nor whose a question is, where what an earlier proof had open isn't known.
    const [mixed] = await look(
      ([on]) => ({
        "project-1": {
          "run-1": {
            "proof/1": record({ on: { ...on!, before: { properties: [], questions: null } } }),
          },
        },
      }),
      [{ runId: "run-1" }],
      script,
      { conversation: "new" },
    );
    // One that ended and then can't be asked about what it left says so too.
    const [done] = await look(
      ([on]) => ({ "project-1": { "run-1": { "proof/1": record({ on: on! }) } } }),
      [{ runId: "run-1" }],
      [{ result: RESULT }],
      { looks: "unasked" },
    );
    expect(given(done).proofs).toMatchObject([{ state: "ended", why }]);
    expect(given(done).proofs[0]).not.toHaveProperty("questions");
    const [bare] = await look(
      ([on]) => ({ "project-1": { "run-1": { "proof/1": record({ on: on! }) } } }),
      [{ runId: "run-1" }],
      [{ result: RESULT }],
      { looks: "unread" },
    );
    expect(given(bare).proofs).toMatchObject([
      { state: "ended", why: "Aristotle didn't give its properties just now", questions: [] },
    ]);
    expect(given(bare).proofs[0]).not.toHaveProperty("properties");
    // A run that took its result without them doesn't say either.
    const taken = { status: "COMPLETE", updated: null, summary: "", url: null, properties: [] };
    const on = { project: "project-a", task: "task-a", url: null };
    const [silent, none] = await look(
      () => ({
        "project-1": {
          "run-1": { "proof/1": record({ state: "ended", on, result: taken }) },
          "run-2": { "proof/1": record({ state: "ended", on, result: { ...taken, left: [] } }) },
        },
      }),
      [{ runId: "run-1" }, { runId: "run-2" }],
    );
    expect(given(silent).proofs).toMatchObject([{ state: "ended", why }]);
    expect(given(silent).proofs[0]).not.toHaveProperty("questions");
    expect(given(none).proofs).toMatchObject([{ state: "ended", questions: [] }]);
    expect(given(none).proofs[0]).not.toHaveProperty("why");
    // No proof is going.
    expect(given(none)).not.toHaveProperty("note");
    for (const run of [unlisted, mixed]) {
      expect(given(run).proofs).toMatchObject([{ state: "going", why }]);
      expect(given(run).proofs[0]).not.toHaveProperty("questions");
    }
  });

  it("gives the open questions, and says so when Aristotle doesn't answer", async () => {
    const script: ReadonlyArray<FakeTask> = [
      { questions: [{ id: "q-1", content: "May head start at 8?" }] },
    ];
    const kept = ([asks]: ReadonlyArray<NonNullable<ProofRecord["on"]>>) => ({
      "project-1": { "run-1": { "proof/1": record({ on: asks! }) } },
    });
    const [open] = await look(kept, [{ runId: "run-1" }], script);
    expect(given(open).proofs).toMatchObject([
      { state: "going", questions: ["May head start at 8?"] },
    ]);
    const [unread] = await look(kept, [{ runId: "run-1" }], script, {
      looks: "limited",
      credits: ["unread"],
    });
    expect(given(unread)).toMatchObject({
      credits: "unknown",
      proofs: [{ state: "not known", why: "Aristotle didn't say how it stands just now" }],
    });
  });
});
