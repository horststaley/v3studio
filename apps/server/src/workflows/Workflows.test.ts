import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import { daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { cancel, questionEnd, runs, signalAll, start, withdraw, link } from "./stepServices.ts";
import {
  closedAs,
  type InRun,
  invoke,
  payloadShape,
  readExperiment,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  title,
  wait,
  within,
  workflow,
  type WorkflowDefinition,
} from "./workflow.ts";
import { type AgentResult, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import * as ServerSettings from "../serverSettings.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import {
  Issue,
  PullRequest,
  pullRequestReferenceOf,
  type SubjectInput,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { agent, ask, settleTurn, TURN_STOPPED } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import type { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import * as PubSub from "effect/PubSub";
import { make as WorkflowPicturesMake, WorkflowPictures } from "./WorkflowPictures.ts";
import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";

const once = { retry: { times: 0 } } as const;

/** Holds the `work` step of an `owned` run in `busy` mode until the test lets it go. */
interface Latch {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly cleaned: Deferred.Deferred<void>;
  /** Holds the `bad` step of a `sibling` run until the test lets it go. */
  readonly bad: Deferred.Deferred<void>;
}

/** A workflow whose `flaky` step fails until `failures` reaches zero, counting every execution. */
const definitions = (
  counts: Ref.Ref<Record<string, number>>,
  failures: Ref.Ref<number>,
  latch: Latch,
) => {
  const count = (name: string) =>
    Ref.updateAndGet(counts, (all) => ({ ...all, [name]: (all[name] ?? 0) + 1 })).pipe(
      Effect.map((all) => all[name]!),
    );
  return [
    workflow(
      "owned",
      {
        version: 1,
        payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold", "busy"]) }),
        // Counted by how the run ended, and failing for as long as `failures` says.
        onEnd: (payload, end) =>
          Effect.gen(function* () {
            // The engine's setting for reading integers must not reach a cleanup either.
            if (yield* SqlClient.SafeIntegers) return yield* Effect.fail("SafeIntegers leaked");
            if (payload.mode === "busy") {
              // Says whether the step it cleans up after had finished.
              const all = yield* Ref.get(counts);
              yield* count(`end:busy:${all["work"] === 1 ? "after" : "before"} work`);
              return yield* Deferred.succeed(latch.cleaned, undefined);
            }
            const left = yield* Ref.getAndUpdate(failures, (rest) => Math.max(0, rest - 1));
            if (left > 0) return yield* Effect.fail("the machine would not go");
            yield* count(`end:${payload.mode}:${end.outcome}:${end.reason ?? ""}`);
          }),
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.mode === "busy") {
            yield* step(
              "work",
              { returns: Schema.Number },
              Effect.andThen(
                Effect.andThen(
                  Deferred.succeed(latch.entered, undefined),
                  Deferred.await(latch.release),
                ),
                count("work"),
              ),
            );
          }
          yield* step("take", { returns: Schema.Number, ...once }, count("take"));
          if (payload.mode === "stop") return yield* stop("no need");
          if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
        }),
    ),
    workflow(
      "flaky",
      {
        version: 1,
        payload: Schema.Struct({ id: Schema.String, settle: Schema.optional(Schema.Boolean) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.settle === true) {
            const tried = yield* step.try(
              "settled",
              { returns: Schema.Number },
              Effect.flatMap(
                Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                (left) => (left > 0 ? Effect.fail("the dependency is down") : count("settled")),
              ),
            );
            return tried.outcome === "done" ? `settled ${tried.value}` : `gave up: ${tried.reason}`;
          }
          yield* step("before", { returns: Schema.Number, ...once }, count("before"));
          const attempt = yield* step(
            "flaky",
            { returns: Schema.Number, ...once },
            Effect.flatMap(
              Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
              (left) => (left > 0 ? Effect.fail("the dependency is down") : count("flaky")),
            ),
          );
          return `done on attempt ${attempt}`;
        }),
    ),
    /** Fails `bad` beside an open wait, as long as `failures` says. */
    workflow(
      "sibling",
      {
        version: 1,
        payload: Schema.Struct({}),
        returns: Schema.String,
        steps: ({ name, kind }) =>
          name === "bad" ? { title: `Named by its kind, ${kind}` } : undefined,
      },
      () =>
        Effect.map(
          Effect.all(
            [
              step(
                "bad",
                { returns: Schema.Number, ...once },
                Effect.andThen(
                  Effect.andThen(Deferred.await(latch.bad), count("bad tries")),
                  Effect.flatMap(
                    Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                    (left) => (left > 0 ? Effect.fail("the dependency is down") : count("bad")),
                  ),
                ),
              ),
              wait("sib", { returns: Schema.String }),
            ],
            { concurrency: 2 },
          ),
          ([bad, sib]) => `${bad} ${Option.getOrElse(sib, () => "none")}`,
        ),
    ),
    /** Fails `bad` beside an open question, as long as `failures` says. */
    workflow("doubting", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Deferred.await(latch.bad),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : Effect.succeed(1)),
                ),
              ),
            ),
            ask("sure", { title: "Sure?", choices: ["Yes", "No"] }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sure]) => `${bad} ${Option.isSome(sure) ? sure.value.choice : "none"}`,
      ),
    ),
    workflow(
      "review",
      {
        version: 1,
        description: "  Checks a change, then waits for a verdict on it. ",
        payload: Schema.Struct({ change: Schema.String, timeout: Schema.optional(Schema.String) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          yield* title(`review of ${payload.change}`);
          yield* sleep("settle", "1 millis");
          const [a, b] = yield* Effect.all(
            [
              step("check/a", { returns: Schema.Number, ...once }, count("check/a")),
              step("check/b", { returns: Schema.Number, ...once }, count("check/b")),
            ],
            { concurrency: 2 },
          );
          const verdict = yield* wait("verdict", {
            returns: Schema.Struct({ merge: Schema.Boolean }),
            channel: payload.change,
            ...(payload.timeout === undefined ? {} : { timeout: "0 millis" }),
          });
          if (Option.isNone(verdict)) return yield* stop("nobody answered");
          yield* step("after", { returns: Schema.Number, ...once }, count("after"));
          return `${a + b} checks, merge: ${verdict.value.merge}`;
        }),
    ),
    /** Reads a number from text, which its JSON Schema cannot say: any string fits that. */
    workflow("reading", { version: 1, payload: Schema.Struct({}), returns: Schema.Number }, () =>
      Effect.map(
        wait("count", { returns: Schema.FiniteFromString }),
        Option.getOrElse(() => -1),
      ),
    ),
    workflow(
      "broken",
      {
        version: 1,
        payload: Schema.Struct({
          how: Schema.Literals(["dies", "unstorable", "undefined", "nested"]),
        }),
      },
      (payload): Effect.Effect<unknown, never, InRun> => {
        if (payload.how === "dies") {
          return step(
            "dies",
            { returns: Schema.Void, ...once },
            Effect.die(new Error("null dereference")),
          );
        }
        if (payload.how === "undefined") {
          // No `returns`: read as JSON reads it, without the undefined fields.
          return Effect.map(
            step.try("void", { returns: Schema.Void, ...once }, Effect.void),
            (r) => ({ r, id: undefined, list: [undefined] }),
          );
        }
        if (payload.how === "nested") {
          return step(
            "nested",
            { returns: Schema.Json, ...once },
            Effect.succeed({ deep: [{ id: undefined }] } as unknown as Schema.Json),
          );
        }
        return Effect.asVoid(
          step("unstorable", { returns: Schema.Int, ...once }, Effect.succeed(1.5)),
        );
      },
    ),
    workflow("twice", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.gen(function* () {
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
      }),
    ),
    workflow("reserved", { version: 1, payload: Schema.Struct({}) }, () =>
      step("onEnd", { returns: Schema.Void, ...once }, Effect.void),
    ),
    ...[1, 2].map((version) =>
      workflow("versioned", { version, payload: Schema.Struct({}), returns: Schema.Number }, () =>
        Effect.succeed(version),
      ),
    ),
  ];
};

const kid = workflow(
  "kid",
  {
    version: 1,
    payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      if (payload.mode === "stop") return yield* stop("nothing to do");
      if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
      return "grown";
    }),
);
const family = [
  kid,
  /** Runs a kid as part of itself and reports how the kid ended. */
  workflow(
    "parent",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.map(invoke("kid", kid, payload), (ended) =>
        ended.outcome === "completed" ? ended.value : `${ended.outcome}: ${ended.reason}`,
      ),
  ),
  /** Invokes under a name a step of its own already has, or by a name and not the definition. */
  workflow(
    "clash",
    { version: 1, payload: Schema.Struct({ byName: Schema.optional(Schema.Boolean) }) },
    (payload) =>
      payload.byName === true
        ? // Files are not type-checked, so this is what one that passes a name does.
          invoke("child", "kid" as unknown as typeof kid, { mode: "finish" })
        : Effect.andThen(
            step("kid", { returns: Schema.Void, ...once }, Effect.void),
            invoke("kid", kid, { mode: "finish" }),
          ),
  ),
  /** Starts two kids and does not wait for them. */
  workflow(
    "spawner",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.String) },
    () =>
      step(
        "spawn",
        { returns: Schema.Array(Schema.String), ...once },
        Effect.forEach(["one", "two"], (key) =>
          Effect.map(start(kid, { mode: "finish" }, { key: `spawned/${key}` }), (run) => run.runId),
        ),
      ),
  ),
  /** Two agents at once, the second with a minute to finish. */
  workflow("pair", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
    Effect.map(
      Effect.all(
        [
          agent("left", { brief: "Left.", project: "p1" }),
          agent("right", { brief: "Right.", project: "p1", timeout: "1 minute" }),
        ],
        { concurrency: 2 },
      ),
      ([left, right]) => `${left.value} ${right.value}`,
    ),
  ),
];

const fix = workflow(
  "fix",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      environment: Schema.optional(Schema.String),
      // Lands with a model of its own, which a continued thread cannot take.
      reshape: Schema.optional(Schema.Boolean),
      role: Schema.optional(Schema.String),
      /** The role the step that continues the thread names, as its own. */
      landRole: Schema.optional(Schema.String),
      /** The address of the issue the fix is for. */
      issue: Schema.optional(Schema.String),
    }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      const written = yield* agent("write", {
        brief: "Write the fix.",
        headline: " ",
        label: { title: `Writing ${"x".repeat(200)}` },
        project: payload.project,
        ...(payload.environment === undefined ? {} : { environment: payload.environment }),
        // A script is not type-checked, so it can name any role.
        ...(payload.role === undefined ? {} : { role: payload.role as never }),
        ...(payload.issue === undefined
          ? {}
          : { issue: { project: payload.project, url: payload.issue } }),
        returns: Schema.Struct({
          branch: Schema.String,
          commits: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
        }),
      });
      const answer = yield* ask("merge", {
        title: `Merge ${written.value.branch}?`,
        choices: ["Merge", "Leave"],
        data: { branch: written.value.branch },
      });
      if (Option.isNone(answer) || answer.value.choice !== "Merge") return yield* stop("left");
      const landed = yield* agent("land", {
        brief: "Land it.",
        thread: written.thread,
        ...(payload.landRole === undefined ? {} : { role: payload.landRole as never }),
        ...(payload.reshape === true ? { model: { instanceId: "codex", model: "gpt" } } : {}),
      });
      return `${written.value.branch}: ${landed.value}`;
    }),
);

/** Waits at a gate with others, until whoever keeps it lets everyone through. */
const gate = workflow(
  "gate",
  { version: 1, payload: Schema.Struct({ gate: Schema.String }), returns: Schema.String },
  (payload) =>
    Effect.map(
      wait("through", { returns: Schema.String, channel: payload.gate }),
      Option.getOrElse(() => "never"),
    ),
);
const control = [
  gate,
  /** Looks at the runs at the gates, lets one gate's through, or sends one run away. */
  workflow(
    "keeper",
    {
      version: 1,
      payload: Schema.Struct({
        act: Schema.Literals(["look", "page", "open", "dismiss", "leave"]),
      }),
      returns: Schema.Json,
    },
    (payload, run) =>
      step(
        "act",
        { returns: Schema.Json, ...once },
        Effect.gen(function* () {
          if (payload.act === "page") {
            const keys: Array<string> = [];
            let before: string | undefined;
            let pages = 0;
            while (true) {
              const page = yield* runs({ workflow: gate, keyPrefix: "visit/", limit: 2, before });
              pages++;
              keys.push(...page.map((visit) => visit.key));
              if (page.length < 2) break;
              before = page.at(-1)!.id;
            }
            return { pages, keys: keys.toSorted() };
          }
          const waiting = yield* runs({ workflow: gate, keyPrefix: "visit/" });
          if (payload.act === "open") return yield* signalAll({ channel: "north" }, "go on");
          if (payload.act === "leave") return yield* Effect.as(cancel(run.id, "done here"), null);
          if (payload.act === "dismiss") {
            const last = waiting.find((visit) => visit.key === "visit/3");
            return yield* Effect.as(cancel(last?.id ?? "", "the gate is closed"), null);
          }
          return waiting.map((visit) => `${visit.key} ${visit.status}`).toSorted();
        }),
      ),
  ),
  /** Gives the job to a second agent when the first one fails, and says how it went. */
  workflow(
    "fallback",
    {
      version: 1,
      payload: Schema.Struct({
        project: Schema.String,
        environment: Schema.optional(Schema.String),
        timeout: Schema.optional(Schema.Literal("1 minute")),
        /** Says which thread the first agent's failure came back with. */
        thread: Schema.optional(Schema.Boolean),
      }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.gen(function* () {
        const output = Schema.Struct({ head: Schema.String });
        const first = yield* agent.try("first", {
          brief: "Fix it.",
          project: payload.project,
          returns: output,
          ...(payload.environment === undefined ? {} : { environment: payload.environment }),
          ...(payload.timeout === undefined ? {} : { timeout: payload.timeout }),
          // A label on `try` is given the attempt, a failure as much as a value.
          label: {
            outcome: (tried) =>
              tried.outcome === "done" ? `Fixed it at ${tried.value.head}` : "Gave up",
            bookkeeping: (tried) => tried.outcome === "failed",
          },
        });
        if (first.outcome === "done") return first.value.head;
        const second = yield* agent.try("second", {
          brief: "Fix it.",
          project: "p1",
          returns: output,
          label: {
            outcome: (tried) =>
              tried.outcome === "done" ? `Fixed it at ${tried.value.head}` : "Gave up",
            bookkeeping: (tried) => tried.outcome === "failed",
          },
        });
        if (second.outcome === "failed") return yield* stop(second.reason);
        const where = payload.thread === true ? ` in ${first.thread?.threadId ?? "no thread"}` : "";
        const unread = first.neverStarted === true ? " (never started)" : "";
        return `${second.value.head} after: ${first.reason}${where}${unread}`;
      }),
  ),
];

const lockFailures = { left: 0 };
const fanFailures = { left: 0 };
/** Starts the name of the step a run queues at for a place in a pool. */
const PLACE = "@pool:";
/** The runs that got into a pool, in the order they did. */
const entered: Array<string> = [];
const holdUntilDone = (id: string) =>
  Effect.andThen(
    step(
      "entered",
      { returns: Schema.Number, ...once },
      Effect.sync(() => entered.push(id)),
    ),
    Effect.asVoid(wait("done", { returns: Schema.Null })),
  );
/** Opened by the test to let a run's cleanup finish. */
const cleanupGate = { open: Effect.void as Effect.Effect<void> };
const pooled = [
  workflow("pooled", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("p", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock while `lockFailures` lasts. */
  workflow("locked", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within(
      "q",
      { limit: 1 },
      Effect.andThen(
        step(
          "try",
          { returns: Schema.Number, ...once },
          Effect.suspend(() =>
            lockFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
          ),
        ),
        holdUntilDone(payload.id),
      ),
    ),
  ),
  workflow(
    "solo",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) => holdUntilDone(payload.id),
  ),
  workflow(
    "soloEnd",
    {
      version: 1,
      payload: Schema.Struct({ id: Schema.String }),
      concurrency: 1,
      onEnd: (payload) =>
        Effect.andThen(
          Effect.suspend(() => cleanupGate.open),
          Effect.sync(() => entered.push(`end:${payload.id}`)),
        ),
    },
    (payload) => holdUntilDone(payload.id),
  ),
  /** No pools, and step names that only look like a pool's. */
  workflow("poolNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    Effect.andThen(
      step("pool:prepare", { returns: Schema.Void, ...once }, Effect.void),
      Effect.asVoid(wait("pool:release", { returns: Schema.Null })),
    ),
  ),
  /** Two workflows that share a pool and ask for different limits. */
  workflow("narrow", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 1 }, holdUntilDone(payload.id)),
  ),
  workflow("wide", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Holds two places in `q` side by side, and fails in one of them while `fanFailures` lasts. */
  workflow("fan", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.asVoid(
      Effect.forEach(
        ["x", "y"],
        (side) =>
          within(
            "q",
            { limit: 2 },
            Effect.gen(function* () {
              yield* step(
                `entered ${side}`,
                { returns: Schema.Number, ...once },
                Effect.sync(() => entered.push(`${payload.id}/${side}`)),
              );
              yield* wait(`go ${side}`, { returns: Schema.Null });
              yield* step(
                `try ${side}`,
                { returns: Schema.Number, ...once },
                Effect.suspend(() =>
                  fanFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
                ),
              );
              yield* wait(`done ${side}`, { returns: Schema.Null });
            }),
          ),
        { concurrency: "unbounded" },
      ),
    ),
  ),
  /** Names of its own that look like the ones a pool's queue step had before. */
  workflow(
    "soloNamed",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) =>
      within(
        "w",
        { limit: 1 },
        Effect.andThen(
          step("pool:soloNamed", { returns: Schema.Void, ...once }, Effect.void),
          Effect.andThen(
            step("pool:w", { returns: Schema.Void, ...once }, Effect.void),
            holdUntilDone(payload.id),
          ),
        ),
      ),
  ),
  /** A step named as only a pool's own queue step may be. */
  workflow("placeNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    step(`${PLACE}mine`, { returns: Schema.Void, ...once }, Effect.void),
  ),
  /** Asks for a place in a pool from inside that pool. */
  workflow("nested", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("n", { limit: 2 }, within("n", { limit: 2 }, holdUntilDone(payload.id))),
  ),
  workflow(
    "soloNested",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 2 },
    (payload) => within("soloNested", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock, carries on outside it, and holds there. */
  workflow("caught", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.andThen(
      Effect.ignore(within("c", { limit: 1 }, Effect.fail("unavailable"))),
      holdUntilDone(payload.id),
    ),
  ),
];

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

/** Agents the test plays: it sees each turn start and decides how that turn ends. */
const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
    readonly origin?: { readonly runId: string; readonly step: string } | undefined;
  }> = [];
  let threads = 0;
  const stalled = new Map<
    string,
    { named: Deferred.Deferred<string>; release: Deferred.Deferred<void> }
  >();
  let refusals = 0;
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const unstartable = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          // The engine's own setting for reading integers must not reach what a step calls.
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          if (input.project === "nowhere" || unstartable.delete(input.key)) {
            return yield* new WorkflowAgentError({ reason: "No project is registered there." });
          }
          const stall = stalled.get(input.key.slice(input.key.indexOf("/") + 1));
          if (stall !== undefined) {
            // Names its thread, then its send fails once released, before any turn.
            yield* input.onThread?.("thread-stalled") ?? Effect.void;
            yield* Deferred.succeed(stall.named, input.origin.runId);
            yield* Deferred.await(stall.release);
            return yield* new WorkflowAgentError({ reason: "Could not send to the thread" });
          }
          yield* Deferred.succeed(turn(input.key).started, input);
          // As the threads do: the issue a thread is linked to is what its step touched.
          if (input.issue !== undefined && "url" in input.issue) {
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          }
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const once = (keys: Set<string>) =>
          [...keys].some((key) => started.turnId.endsWith(`/${key}`) && keys.delete(key));
        if (once(unreadable)) {
          return Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }));
        }
        return once(unanswered) ? Effect.never : Deferred.await(turn(started.turnId).ended);
      },
      // Counted per try, so a retry of the same stop uses up a refusal too.
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          }
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    interrupted,
    /** The next read of a turn with this key fails. */
    unreadableResult: (key: string) => {
      unreadable.add(key);
    },
    /** The next read of a turn with this key never answers, as one that is waited past. */
    unansweredResult: (key: string) => {
      unanswered.add(key);
    },
    /** The turn of `runId` with this key cannot be started. */
    unstartable: (runId: string, key: string) => {
      unstartable.add(`${runId}/${key}`);
    },
    /**
     * The next turn with this key names its thread, then fails when released, before any turn.
     * `named` gives its run once the thread is named.
     */
    stall: (key: string) => {
      const stall = { named: Deferred.makeUnsafe<string>(), release: Deferred.makeUnsafe<void>() };
      stalled.set(key, stall);
      return {
        named: Deferred.await(stall.named),
        release: Deferred.succeed(stall.release, undefined),
      };
    },
    /** Turns down the next `count` stops. */
    refuseStops: (count: number) => {
      refusals = count;
    },
    /** The turn of `runId` with this key, once it has been started. */
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

/** While set, `nightly` turns down every tick, so its start fails. */
const ticks = { refused: false };
const triggered = [
  workflow(
    "nightly",
    {
      version: 1,
      payload: Tick.check(Schema.makeFilter(() => !ticks.refused || "not now")),
      returns: Schema.String,
      triggers: [every("1 hour")],
    },
    (tick) => Effect.succeed(tick.scheduledAt),
  ),
  workflow(
    "morning",
    { version: 1, payload: Tick, triggers: [daily("09:00", { weekdays: [1, 2, 3, 4, 5] })] },
    () => Effect.void,
  ),
  workflow(
    "inbound",
    {
      version: 1,
      payload: WebhookRequest,
      triggers: [
        webhook("push", {
          key: (request) =>
            request.headers["x-delivery"] ??
            (JSON.parse(request.body) as { readonly delivery?: string }).delivery,
        }),
      ],
    },
    (request) => (request.body === "ping" ? skip("only a ping") : Effect.succeed(request.body)),
  ),
];

const sorted = [
  /** Tags its run, then asks a question of the kind it was started with, or of none. */
  workflow(
    "sorter",
    {
      version: 1,
      payload: Schema.Struct({
        tags: Schema.Array(Schema.String),
        kind: Schema.optional(Schema.String),
      }),
      asks: { feature: "Feature wanted?", intended: "Bug or intended?" },
    },
    Effect.fn(function* (payload) {
      yield* tags(payload.tags);
      const question = { title: "Which way?", choices: ["Yes", "No"] } as const;
      yield* ask(
        "sort",
        payload.kind === undefined ? question : { ...question, kind: payload.kind },
      );
    }),
  ),
  /** Asks with choices that say what they do, one of them only with a reason, and a link. */
  workflow(
    "described",
    {
      version: 1,
      payload: Schema.Struct({ kind: Schema.optional(Schema.String) }),
      returns: Schema.Json,
    },
    Effect.fn(function* ({ kind }) {
      const answer = yield* ask("wanted", {
        title: "Build this?",
        ...(kind === undefined ? {} : { kind }),
        links: [{ label: "The request", url: "https://example.com/issues/1" }],
        choices: [
          "Later",
          { value: "Yes", description: "Work starts on it" },
          { value: "No", requireReason: true },
        ],
      });
      return Option.getOrNull(answer);
    }),
  ),
  /** Finds runs by their tag, or by the kind of question they have open. */
  workflow(
    "finder",
    {
      version: 1,
      payload: Schema.Struct({
        kind: Schema.optional(Schema.String),
        tag: Schema.optional(Schema.String),
      }),
      returns: Schema.Array(Schema.String),
    },
    (payload) =>
      step(
        "find",
        { returns: Schema.Array(Schema.String) },
        Effect.map(
          runs({
            workflow: "sorter",
            ...(payload.kind === undefined ? {} : { kind: payload.kind }),
            ...(payload.tag === undefined ? {} : { tag: payload.tag }),
          }),
          (found) => found.map((run) => `${run.key} ${run.tags.join("+")}`).toSorted(),
        ),
      ),
  ),
  /** Asks, and when the question is withdrawn asks again. */
  workflow(
    "wanting",
    { version: 1, payload: Schema.Struct({}), returns: Schema.String },
    Effect.fn(function* () {
      const wanted = yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"] });
      if (Option.isSome(wanted)) return wanted.value.choice;
      const again = yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] });
      return Option.match(again, { onNone: () => "never", onSome: (it) => `then ${it.choice}` });
    }),
  ),
  workflow(
    "wantingSoon",
    { version: 1, payload: Schema.Struct({}), returns: Schema.String },
    Effect.fn(function* () {
      yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"], timeout: "1 minute" });
      yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] });
      return "done";
    }),
  ),
  /** Asks to merge a pull request's head, then to allow a policy, as the warden reads them. */
  workflow(
    "warded",
    {
      version: 1,
      payload: Schema.Struct({ pr: Schema.String, base: Schema.String, head: Schema.String }),
      asks: { merge: "Merge it?", permit: "Allow this?" },
      returns: Schema.String,
    },
    Effect.fn(function* (payload) {
      yield* ask(`merge/${payload.head}`, {
        title: `Merge ${payload.pr}?`,
        choices: ["Merge", "Hold"],
        kind: "merge",
        data: {
          pr: payload.pr,
          base: payload.base,
          head: payload.head,
          body: `Merge ${payload.pr} into ${payload.base} at ${payload.head}`,
        },
      });
      yield* ask("permit", {
        title: "Allow merging this repo's pull requests?",
        choices: ["Permit", "Refuse"],
        kind: "permit",
        data: {
          policy: "permit (principal, action, resource);",
          body: "```cedar\npermit (principal, action, resource);\n```",
        },
      });
      const after = yield* ask("after", { title: "Done?", choices: ["Yes"] });
      return Option.match(after, { onNone: () => "never", onSome: (it) => it.choice });
    }),
  ),
  /** Says how a run's question stands. */
  workflow(
    "endReader",
    {
      version: 1,
      payload: Schema.Struct({ run: Schema.String, name: Schema.String }),
      returns: Schema.Json,
    },
    (payload) => step("read", { returns: Schema.Json, ...once }, questionEnd(payload)),
  ),
  /** Says when a person last answered each run that isn't over. */
  workflow(
    "answerReader",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Json },
    (_, run) =>
      step(
        "read",
        { returns: Schema.Json, ...once },
        Effect.map(runs({}), (all) =>
          Object.fromEntries(
            all.flatMap(({ id, key, answeredAt }) => (id === run.id ? [] : [[key, answeredAt]])),
          ),
        ),
      ),
  ),
  workflow(
    "wantingTwice",
    { version: 1, payload: Schema.Struct({}) },
    Effect.fn(function* () {
      yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"] });
      yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] });
    }),
  ),
  /** Withdraws another run's question from a step. */
  workflow(
    "withdrawer",
    {
      version: 1,
      payload: Schema.Struct({ run: Schema.String, name: Schema.String }),
      returns: Schema.String,
    },
    (payload) =>
      step(
        "withdraw",
        { returns: Schema.String, ...once },
        withdraw({ run: payload.run, name: payload.name, reason: "settled elsewhere" }),
      ),
  ),
];

/** Says what it is about, once or more, then waits; or starts one about a thread and finds it. */
const about = workflow(
  "about",
  {
    version: 1,
    payload: Schema.Struct({ subjects: Schema.Array(Schema.Json) }),
  },
  Effect.fn(function* (payload) {
    for (const value of payload.subjects) yield* subject(value as SubjectInput);
    yield* wait("go", { returns: Schema.String });
  }),
);
/** Stands for a project's chat: a turn in it, then a wait, whose words are read by step name. */
const chatRun = workflow(
  "chatRun",
  {
    version: 1,
    payload: Schema.Struct({ held: Schema.optional(Schema.Boolean) }),
    listed: "dispatcher",
    steps: ({ name, resultOf }) =>
      name === "news"
        ? { title: "Waiting for news", bookkeeping: true }
        : name === "wake"
          ? {
              title: `Woken by ${JSON.stringify(resultOf("batch"))}`,
              outcome: "It answered",
              bookkeeping: false,
            }
          : undefined,
  },
  Effect.fn(function* ({ held }) {
    // Names its project, as a list tells it by; its row still opens its chat.
    yield* subject({ threadId: "chat", projectId: "p1" });
    if (held === true) yield* wait("hold", { returns: Schema.String });
    yield* step("batch", { returns: Schema.String }, Effect.succeed("GEN-1"));
    yield* agent("wake", {
      brief: "Hello.",
      project: "p1",
      label: { title: "Waking it", bookkeeping: true, outcome: () => "Old words" },
    });
    yield* wait("news", { returns: Schema.String });
  }),
);
/** Waits an hour, as machinery does. */
const timer = workflow(
  "timer",
  { version: 1, payload: Schema.Struct({}), listed: "background" },
  () => sleep("until", "1 hour", { label: { group: "Round 2" } }),
);
const aboutFinder = workflow(
  "aboutFinder",
  {
    version: 1,
    payload: Schema.Struct({ threadId: Schema.String, url: Schema.String }),
    returns: Schema.Array(Schema.String),
  },
  (payload) =>
    step(
      "find",
      { returns: Schema.Array(Schema.String) },
      Effect.gen(function* () {
        yield* start(
          about,
          { subjects: [] },
          { key: "started", subject: { threadId: payload.threadId } },
        );
        const found = [
          ...(yield* runs({ workflow: about, subject: { threadId: payload.threadId } })),
          // An issue's web address finds the run about that issue, as the CLI's does.
          ...(yield* runs({ workflow: about, subject: payload.url })),
        ];
        return found.map((run) => `${run.key} ${run.subject?.kind}`);
      }),
    ),
);

const PROJECT = "/home/me/app";
const triage = workflow(
  "triage",
  {
    version: 1,
    payload: Issue,
    returns: Schema.String,
    triggers: [issues.opened({ project: PROJECT, labels: ["bug"] })],
  },
  Effect.fn(function* (issue) {
    yield* step(
      "thank",
      { returns: Schema.Void },
      issues.comment(issue, `Looking at ${issue.title}.`),
    );
    return issue.displayKey;
  }),
);
const decodeIssue = Schema.decodeSync(Issue);
const land = workflow(
  "land",
  { version: 1, payload: Schema.Struct({ url: Schema.String }), returns: Schema.String },
  Effect.fn(function* (payload) {
    const standing = yield* pullRequests.wait(
      "checks",
      { project: PROJECT, url: payload.url },
      { until: "checks", timeout: "1 hour" },
    );
    return Option.match(standing, { onNone: () => "gave up", onSome: (at) => at.checks });
  }),
);
const issueAt = (key: string, createdAt: string) =>
  decodeIssue({
    projectId: "project-1",
    projectTitle: "app",
    tracker: "github",
    host: "github.com",
    scope: "me/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/me/app/issues/${key}`,
    author: null,
    state: { name: "open", category: "open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
const decodePullRequest = Schema.decodeSync(PullRequest);
const pullRequestAt = (number: number, createdAt: string, updatedAt: string) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "project-1",
    projectTitle: "app",
    repository: "me/app",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/me/app/pull/${number}`,
    author: null,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  });
/** A tracker that lists what the test put in it and remembers what was said. */
// The real trackers read the server's own tables, which do not decode under the engine's BigInts.
const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );

const fakeForge = () => {
  const open: Array<Issue> = [];
  const unreadableIssueScopes = new Set<string>();
  const openPullRequests: Array<PullRequest> = [];
  const unreadablePullRequestRepositories = new Set<string>();
  const asked: Array<Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]> = [];
  const comments: Array<string> = [];
  const listIssuePage = (query: Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]) =>
    asTheServerReads(() => {
      asked.push(query);
      let incomplete = false;
      const entries: Array<Issue> = [];
      for (const issue of open) {
        if (unreadableIssueScopes.has(issue.scope)) {
          incomplete = true;
          continue;
        }
        entries.push(issue);
      }
      return { entries, cursors: undefined, complete: !incomplete, incomplete };
    });
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    unreadableIssueScopes,
    openPullRequests,
    unreadablePullRequestRepositories,
    asked,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        // As the hosts list them: most recently updated first, a page at a time.
        listPage: (query) =>
          asTheServerReads(() => {
            const entries: Array<PullRequest> = [];
            const cursors: Record<string, string> = {};
            let incomplete = false;
            for (const repository of new Set(openPullRequests.map((pr) => pr.repository))) {
              if (query.cursors !== undefined && !(repository in query.cursors)) continue;
              if (unreadablePullRequestRepositories.has(repository)) {
                incomplete = true;
                continue;
              }
              const from = Number(query.cursors?.[repository] ?? 0);
              const to = from + (query.limit ?? 30);
              const sorted = openPullRequests
                .filter((pr) => pr.repository === repository)
                .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
              entries.push(...sorted.slice(from, to));
              if (to < sorted.length) cursors[repository] = String(to);
            }
            return {
              entries: entries.toSorted(
                (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
              ),
              localSearchHosts: new Set(["github.com"]),
              cursors: Object.keys(cursors).length > 0 ? cursors : undefined,
              incomplete,
            };
          }),
        // Only what a wait looks at; the rest of a pull request is the host's business.
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: (query) => Effect.map(listIssuePage(query), (page) => page.entries),
        listPage: listIssuePage,
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

/** Whether an answer's stamp is an instant between two the test saw, the ends included. */
const stampedBetween = (stamp: string, from: DateTime.Utc, to: DateTime.Utc) => {
  const at = Date.parse(stamp);
  return DateTime.toEpochMillis(from) <= at && at <= DateTime.toEpochMillis(to);
};

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  agentService: (agents: ReturnType<typeof fakeAgents>) => WorkflowAgents["Service"] = (agents) =>
    agents.service,
  pictures?: WorkflowPictures["Service"],
  /** Makes the database, where the workflows' own migrations alone are not enough. */
  migrate?: ReturnType<typeof runMigrations>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflows-" });
  // The server's journal and sync settings; SQLite's defaults sync the disk on every write.
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* sql`PRAGMA synchronous = NORMAL;`;
    }),
  ).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") })),
  );
  yield* Effect.provide(
    migrate ??
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
        Effect.andThen(WorkflowRunSubjectMigration),
        Effect.andThen(WorkflowOpenedRunReceiptsMigration),
        Effect.andThen(WorkflowRunTagIndexMigration),
        Effect.andThen(WorkflowRunResultPreviewsMigration),
        Effect.andThen(WorkflowStepMessageMigration),
      ),
    database,
  );
  const counts = yield* Ref.make<Record<string, number>>({});
  const failures = yield* Ref.make(0);
  const latch: Latch = {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    cleaned: yield* Deferred.make<void>(),
    bad: yield* Deferred.make<void>(),
  };
  // One database file, so a second engine built from it is the server after a restart.
  const agents = fakeAgents();
  const forge = fakeForge();
  const all = [
    triage,
    land,
    ...definitions(counts, failures, latch),
    fix,
    ...triggered,
    ...family,
    ...control,
    ...sorted,
    ...pooled,
    about,
    aboutFinder,
    chatRun,
    timer,
  ];
  const engineOf = (registered: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agentService(agents))),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(
        pictures === undefined ? Layer.empty : Layer.succeed(WorkflowPictures, pictures),
      ),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  // The engine polls its message store, backs off between retries and bounds its shutdown, all
  // on the clock, so time runs for as long as a server is up, shutdown included. A test closes
  // `clock` to hold time still until it has seen what it waits for.
  const clock = yield* Latch.make(true);
  /** With `registered`, a server whose files define only those. */
  const boot = <A, E>(
    use: Effect.Effect<A, E, Workflows.Workflows>,
    registered: ReadonlyArray<WorkflowDefinition> = all,
  ) =>
    // A restart takes time. Every boot's in-memory runner gets machine id 0, so a boot at the
    // same instant as the last one would mint message ids that one already stored.
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(Effect.provide(use, engineOf(registered))),
          Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
        ),
      ),
    );
  return { counts, failures, latch, boot, agents, forge, clock, database };
});

/** The store the engine writes to, for a test to leave what a crash would have left. */
const exposedStore = () => {
  const made = Deferred.makeUnsafe<WorkflowStore.WorkflowStore["Service"]>();
  return {
    layer: Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.tap(WorkflowStore.make, (store) => Deferred.succeed(made, store)),
    ),
    store: Deferred.await(made),
  };
};

/** The review workflow sleeps first, which is waiting too; this is its wait for a verdict. */
const atVerdict = (run: WorkflowRun) => run.status === "waiting" && run.detail === "verdict";
const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);

/** The asking of `name` that `runId` has open now, which an answer to it names. */
const askingOf = Effect.fnUntraced(function* (runId: string, name: string) {
  const { questions } = yield* (yield* Workflows.Workflows).get(runId);
  const asking = questions?.find((question) => question.name === name)?.asking;
  assert.isString(asking, `${name} of ${runId} is not open`);
  return asking!;
});

it.effect(
  "a failing step pauses its run, and resuming runs that step again and nothing before it",
  () =>
    Effect.gen(function* () {
      const { counts, failures, boot, database } = yield* harness();
      yield* Ref.set(failures, 2);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "the dependency is down");
          assert.equal(paused.pauses, 1);
          // It says when it tries again by itself, which is after it paused.
          assert.isTrue(paused.resumesAt !== null && paused.resumesAt > paused.updatedAt);

          yield* workflows.resume(runId);
          const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
          assert.equal(pausedAgain.status, "paused");
          return runId;
        }),
      );

      // The server restarts while the run is paused. Nothing retries it until it is resumed.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          assert.equal((yield* workflows.get(runId)).run.status, "paused");
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "done on attempt 1");
          assert.equal(done.pauses, 0);
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["before", "completed", 1],
              ["flaky", "completed", 3],
            ],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // An hour after it ended its engine journal goes, and starting its key again is still that run.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const journal = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql<{ readonly n: number | bigint }>`
              SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
            `,
          ).pipe(
            Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            Effect.provide(database),
          );
          assert.isAbove(yield* journal, 0);
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.equal(yield* journal, 0);
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);
          assert.equal((yield* workflows.get(runId)).run.status, "completed");
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // `step.try` hands the failure to the workflow instead of pausing, and runs once by default.
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "flaky",
            { id: "b", settle: true },
            { idempotencyKey: "b" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "gave up: the dependency is down");
          assert.equal(done.pauses, 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal to a paused run is kept for the resume and does not run the failed step", () =>
  Effect.gen(function* () {
    const { counts, failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 2);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("sibling", {}, { idempotencyKey: "sib" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sib");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        // The step under way is the sibling, so the progress names the one that failed apart.
        const listed = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        const progress = listed.runs.find((one) => one.runId === runId)?.progress;
        assert.deepStrictEqual([progress?.step?.name, progress?.failedStep?.name], ["sib", "bad"]);
        assert.equal(progress?.failedStep?.title, "Named by its kind, step");
        assert.equal(
          yield* workflows.signal({ runId, wait: "sib" }, "x", { id: "sib-x" }),
          "delivered",
        );
        yield* workflows.resume(runId);
        const again = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(again.status, "paused");
        yield* workflows.resume(runId);
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "1 x"]);
        const bad = (yield* workflows.get(runId)).steps.find((step) => step.name === "bad");
        assert.equal(bad?.attempts, 3);
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "bad tries": 3, bad: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait survives a restart, checks what it is signalled with, and steps run once", () =>
  Effect.gen(function* () {
    const { counts, boot } = yield* harness();
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c1" },
          { idempotencyKey: "c1" },
        );
        const waiting = yield* workflows.waitFor(runId, atVerdict);
        assert.equal(waiting.title, "review of c1");
        // The sleep before the wait is a step a person can see.
        const slept = (yield* workflows.get(runId)).steps.find((step) => step.name === "settle");
        assert.deepStrictEqual([slept?.kind, slept?.status], ["sleep", "completed"]);
        const wrong = yield* workflows
          .signal({ runId, wait: "verdict" }, { merge: "yes" }, { id: "s0" })
          .pipe(Effect.flip);
        assert.include(wrong.message, "merge");
        return runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Addressed by key: the sender knows the change, not the run.
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c1" },
            { merge: true },
            { id: "s1" },
          ),
          "delivered",
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "check/a": 1, "check/b": 1, after: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal sent before its wait opens is delivered when it does", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c2" },
            { merge: false },
            { id: "s2" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c2" },
          { idempotencyKey: "c2" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: false");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["stays live", "expires", "is delivered concurrently"] as const)(
  "a signal buffered as its wait opens %s",
  (how) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const claiming = yield* Deferred.make<void>();
      const claim = yield* Deferred.make<void>();
      // Holds the signal between finding no wait and buffering, while the wait opens and finds no mail.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("channel" in address) || address.channel !== "c9" || !first)
                  return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
            mailDeliver: (id, runId, name, woke) =>
              Effect.andThen(
                Effect.andThen(Deferred.succeed(claiming, undefined), Deferred.await(claim)),
                real.mailDeliver(id, runId, name, woke),
              ),
          });
        }),
      );
      const { boot, clock, database } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const address = { workflow: "review", channel: "c9" };
          const send = workflows.signal(address, { merge: true }, { id: "s9", ttl: "1 millis" });
          const sent = yield* Effect.forkChild(
            send.pipe(
              Effect.match({ onFailure: (error) => error._tag, onSuccess: (outcome) => outcome }),
            ),
          );
          yield* Deferred.await(looked);
          const { runId } = yield* workflows.start(
            "review",
            { change: "c9" },
            { idempotencyKey: "c9" },
          );
          // Released once the open wait has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* clock.close;
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(opened, undefined);
          yield* Deferred.await(claiming);
          if (how === "expires") yield* TestClock.adjust("1 millis");
          if (how === "is delivered concurrently") assert.equal(yield* send, "delivered");
          yield* Deferred.succeed(claim, undefined);
          assert.equal(
            yield* Fiber.join(sent),
            how === "expires" ? "WorkflowInputError" : "delivered",
          );
          if (how === "expires") {
            const sql = yield* Effect.provide(SqlClient.SqlClient, database);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_mail WHERE signal_id = 's9'`, 1);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_signals WHERE signal_id = 's9'`, 0);
            assert.equal(
              yield* workflows.signal(address, { merge: false }, { id: "replacement" }),
              "delivered",
            );
          }
          yield* clock.open;
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, `2 checks, merge: ${how !== "expires"}`);
        }).pipe(Effect.ensuring(clock.open)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait past its timeout wakes with nothing, and a workflow may stop on its own", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c3", timeout: "now" },
          { idempotencyKey: "c3" },
        );
        yield* workflows.waitFor(runId, atVerdict);
        yield* workflows.sweep;
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "nobody answered");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run ends, and two steps with one name pause their run", () =>
  Effect.gen(function* () {
    // The start of `v3` is cut off once its row is written, before the engine has it.
    const cutOff = new Set(["v3"]);
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () =>
              cutOff.delete(run.idempotencyKey) ? Effect.die("the server stopped") : Effect.void,
            ),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const waiting = yield* workflows.start(
          "review",
          { change: "c4" },
          { idempotencyKey: "c4" },
        );
        yield* workflows.waitFor(waiting.runId, atVerdict);
        yield* workflows.cancel(waiting.runId, "not needed");
        const cancelled = (yield* workflows.get(waiting.runId)).run;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(cancelled.detail, "not needed");
        // A cancel with no reason gives none, rather than repeating that the run was cancelled.
        const unexplained = yield* workflows.start(
          "review",
          { change: "c5" },
          { idempotencyKey: "c5" },
        );
        yield* workflows.waitFor(unexplained.runId, atVerdict);
        yield* workflows.cancel(unexplained.runId);
        assert.equal((yield* workflows.get(unexplained.runId)).run.detail, null);
        // A signal for the wait it had is kept as mail, not delivered to a run that ended.
        assert.equal(
          yield* workflows.signal(
            { runId: waiting.runId, wait: "verdict" },
            { merge: true },
            { id: "s4" },
          ),
          "buffered",
        );
        // A file written for the old `title(name, text)` is refused, not titled with the name.
        assert.throws(
          () => (title as (...args: ReadonlyArray<string>) => unknown)("name", "Release v1"),
          /takes only the text/,
        );

        const twice = yield* workflows.start("twice", {}, { idempotencyKey: "t1" });
        const paused = yield* workflows.waitFor(twice.runId, status("paused"));
        assert.include(paused.detail ?? "", 'named "same"');
        // The cleanup step's name is taken by nothing else.
        const reserved = yield* workflows.start("reserved", {}, { idempotencyKey: "r1" });
        const refusedName = yield* workflows.waitFor(reserved.runId, status("paused"));
        assert.include(refusedName.detail ?? "", "cleanup step");

        const missing = yield* workflows
          .start("nothing", {}, { idempotencyKey: "n1" })
          .pipe(Effect.flip);
        assert.equal(missing._tag, "WorkflowNotRegisteredError");
        // A version asked for by name is that version or nothing, never the latest instead.
        const unknownVersion = yield* workflows
          .start("twice", {}, { idempotencyKey: "t2", version: 2 })
          .pipe(Effect.flip);
        assert.equal(unknownVersion.message, "Version 2 of workflow twice is not registered.");
        const older = yield* workflows.start("versioned", {}, { idempotencyKey: "v1", version: 1 });
        const latest = yield* workflows.start("versioned", {}, { idempotencyKey: "v2" });
        assert.equal((yield* workflows.waitFor(older.runId, status("completed"))).result, 1);
        assert.equal((yield* workflows.waitFor(latest.runId, status("completed"))).result, 2);
        // A key is one run of the workflow, whichever version starts it again.
        assert.deepStrictEqual(yield* workflows.start("versioned", {}, { idempotencyKey: "v1" }), {
          runId: older.runId,
          created: false,
        });
        // A start cut off between its row and the engine is executed by the next start.
        const cut = yield* Effect.exit(
          workflows.start("versioned", {}, { idempotencyKey: "v3", version: 1 }),
        );
        assert.isTrue(Exit.isFailure(cut));
        const again = yield* workflows.start("versioned", {}, { idempotencyKey: "v3" });
        assert.equal((yield* workflows.waitFor(again.runId, status("completed"))).result, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent returns checked data, a person answers, and a later step continues the thread",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1", issue: "https://github.com/me/app/issues/9" },
            { idempotencyKey: "f1" },
          );

          const write = yield* agents.started(runId, "write/0");
          assert.equal(write.project, "p1");
          assert.equal(write.thread, undefined);
          assert.equal(write.correction, false);
          // A blank headline counts as none, so its label's title stands in, cut to a row's length.
          assert.equal(write.headline, `Writing ${"x".repeat(191)}…`);
          assert.deepStrictEqual(write.origin, { runId, workflow: "fix", step: "write" });
          assert.deepStrictEqual(
            [write.outputSchema?.required, write.outputSchema?.additionalProperties],
            [["branch"], false],
          );
          // The number's own check reaches the agent, without the text JSON spells Infinity in.
          assert.deepStrictEqual(
            (write.outputSchema?.properties as Record<string, unknown> | undefined)?.commits,
            { anyOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
          );
          // It ended its turn without a result: the same thread is asked for it, not for the work.
          yield* agents.end(runId, "write/0", { reply: "done" });
          const correction = yield* agents.started(runId, "write/0/correct/0");
          assert.equal(correction.thread, "thread-1");
          // Marked so, it may go to the thread the step launched on a linked machine whose
          // version can't take a step.
          assert.equal(correction.correction, true);
          assert.include(correction.prompt, "without an accepted result");
          assert.equal(correction.headline, "Asked again for its result");
          // What it then submitted does not fit, and it is told so, not that nothing came.
          yield* agents.end(runId, "write/0/correct/0", { output: { branch: 1 } });
          const misfit = yield* agents.started(runId, "write/0/correct/1");
          assert.include(misfit.prompt, "The result you submitted does not fit: Expected string");
          yield* agents.end(runId, "write/0/correct/1", {
            output: { branch: "fix/1" },
            reply: "Pushed fix/1.",
          });

          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          // A person reads what the agent said beside the data it returned.
          const detail = yield* workflows.get(runId);
          const written = detail.steps.find((step) => step.name === "write");
          assert.deepStrictEqual(
            [written?.result, written?.said],
            [{ branch: "fix/1" }, "Pushed fix/1."],
          );
          // Asked three times on its issue's thread, the step touched the issue once.
          assert.deepStrictEqual(
            detail.references.map(({ key, steps, origin }) => ({ key, steps, origin })),
            [{ key: "https://github.com/me/app/issues/9", steps: ["write"], origin: "step" }],
          );
          const [question] = yield* workflows.questions;
          // The agent whose work raised the question is one click from it.
          assert.deepStrictEqual(question?.thread, { threadId: "thread-1", environmentId: null });
          assert.deepStrictEqual(question?.request, {
            title: "Merge fix/1?",
            choices: ["Merge", "Leave"],
            data: { branch: "fix/1" },
          });
          const asking = yield* askingOf(runId, "merge");
          assert.equal(question?.asking, asking);
          const refused = yield* workflows
            .signal({ runId, wait: "merge" }, { choice: "Maybe", asking }, { id: "a0" })
            .pipe(Effect.flip);
          assert.include(refused.message, "merge waits for");
          // An answer that names no asking is refused, from an app as from the command line.
          for (const send of [
            workflows.answer(runId, "merge", { choice: "Merge" }),
            workflows.signal({ runId, wait: "merge" }, { choice: "Merge" }, { id: "a1" }),
          ]) {
            assert.include((yield* Effect.flip(send)).message, "names the asking it answers");
          }
          // Clicked twice: one answer, and nothing kept to answer it again.
          const before = yield* DateTime.now;
          const laptop = { label: "Laptop", sessionId: "session-laptop" };
          yield* Effect.all(
            [
              workflows.answer(runId, "merge", { choice: "Merge", asking }, laptop),
              workflows.answer(runId, "merge", { choice: "Merge", asking }, laptop),
            ],
            { concurrency: "unbounded" },
          );
          const after = yield* DateTime.now;
          yield* workflows.answer(runId, "merge", { choice: "Leave", asking });
          assert.isUndefined(yield* kept!.mailNext([{ runId, wait: "merge" }]));

          const land = yield* agents.started(runId, "land/0");
          assert.equal(land.thread, "thread-1");
          assert.equal(land.outputSchema, undefined);
          yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "fix/1: merged as abc123");
          assert.deepStrictEqual(yield* workflows.questions, []);
          // Each step keeps what it produced, for a person reading the run afterwards.
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          // The clock runs beside the test, so the stamp is some instant of the answer's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.name === "merge" ? answer : step.result]),
            [
              ["write", { branch: "fix/1" }],
              [
                "merge",
                {
                  choice: "Merge",
                  answeredBy: "Laptop",
                  // Another Laptop is told from this one by its session, not its name.
                  answeredBySession: "session-laptop",
                  asking,
                },
              ],
              ["land", "merged as abc123"],
            ],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent whose turn dies is tried on a new thread, then its run pauses until resumed",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, agents } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "f2" },
          );
          yield* agents.started(runId, "write/0");
          // Its turn is stopped before the next one starts; a stop that fails pauses the run.
          agents.refuseStops(3);
          yield* agents.end(runId, "write/0", { ending: "failed", detail: "failed" });
          const refused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(refused.detail ?? "", "the link is down");
          // A stop that did not get through is tried again by itself.
          assert.isNotNull(refused.resumesAt);
          assert.equal(agents.interrupted.length, 0);
          yield* agents.started(runId, "write/1");
          assert.equal(agents.interrupted.length, 1);
          yield* agents.end(runId, "write/1", { ending: "failed", detail: "provider error" });

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "provider error");
          // An agent that gave up starts its whole job again on resume: a person decides that.
          assert.isNull(paused.resumesAt);
          // A resume cut off before it reached the engine is put back by the sweep, still held.
          yield* (yield* exposed.store).runUnpaused(runId);
          const putBack = yield* workflows.waitFor(runId, status("paused"));
          assert.deepStrictEqual([putBack.status, putBack.resumesAt], ["paused", null]);
          yield* workflows.resume(runId);
          yield* agents.started(runId, "write/2");
          yield* agents.end(runId, "write/2", { output: { branch: "fix/2" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          yield* workflows.signal(
            { runId, wait: "merge" },
            { choice: "Leave", asking: yield* askingOf(runId, "merge") },
            { id: "a2" },
          );
          const stopped = yield* workflows.waitFor(runId, status("stopped"));
          assert.equal(stopped.detail, "left");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a step that dies, or whose result cannot be stored, pauses its run like any failure",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const dies = yield* workflows.start("broken", { how: "dies" }, { idempotencyKey: "b1" });
          const died = yield* workflows.waitFor(dies.runId, status("paused"));
          assert.include(died.detail ?? "", "null dereference");
          const unstorable = yield* workflows.start(
            "broken",
            { how: "unstorable" },
            { idempotencyKey: "b2" },
          );
          const refused = yield* workflows.waitFor(unstorable.runId, status("paused"));
          assert.include(refused.detail ?? "", "unstorable");
          assert.equal((yield* workflows.get(unstorable.runId)).steps[0]?.status, "failed");
          // Never marked done on the way, so each try counts as one more pause.
          yield* workflows.waitFor(unstorable.runId, (run) => run.pauses >= 2);

          const loose = yield* workflows.start(
            "broken",
            { how: "undefined" },
            { idempotencyKey: "b3" },
          );
          const done = yield* workflows.waitFor(loose.runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [done.status, done.result],
            ["completed", { r: { outcome: "done" }, list: [null] }],
          );
          const nested = yield* workflows.start(
            "broken",
            { how: "nested" },
            { idempotencyKey: "b4" },
          );
          const where = yield* workflows.waitFor(nested.runId, status("paused"));
          assert.include(where.detail ?? "", "the result.deep[0].id is undefined");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step that dies is retried like one that fails", () =>
  Effect.gen(function* () {
    let tries = 0;
    const dying = workflow("dying", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "flaky",
        { returns: Schema.String, retry: { times: 2 } },
        Effect.suspend(() => {
          if (++tries < 3) throw new Error("not ready");
          return Effect.succeed("done");
        }),
      ),
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("dying", {}, { idempotencyKey: "dying" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "done"]);
      }),
      [dying],
    );
    assert.strictEqual(tries, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "signals: one per wait, a retried id is not a second one, and early mail a wait cannot read is kept",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const key = { workflow: "review", channel: "k1" };
          // Two signals before any run waits: the first is not what the wait expects.
          yield* workflows.signal(key, { merge: "x" }, { id: "bad" });
          yield* workflows.signal(key, { merge: true }, { id: "good" });
          const first = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1a" },
          );
          const done = yield* workflows.waitFor(first.runId, status("completed"));
          assert.equal(done.result, "2 checks, merge: true");
          // Left for whichever wait on the channel reads it, another version's perhaps.
          assert.equal((yield* kept!.mailNext([key]))?.signalId, "bad");
          // The sender retries the signal that was already delivered from the mail.
          assert.equal(
            yield* workflows.signal(key, { merge: true }, { id: "good" }),
            "already_delivered",
          );

          const second = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1b" },
          );
          const third = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1c" },
          );
          yield* workflows.waitFor(second.runId, atVerdict);
          yield* workflows.waitFor(third.runId, atVerdict);
          // Nothing was left over for them, and each new signal wakes one run.
          assert.equal(yield* workflows.signal(key, { merge: false }, { id: "s1" }), "delivered");
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "s2" }), "delivered");
          const results = [
            (yield* workflows.waitFor(second.runId, status("completed"))).result,
            (yield* workflows.waitFor(third.runId, status("completed"))).result,
          ];
          // Each new signal woke one of the two runs, whichever opened its wait first.
          assert.sameMembers(
            results.map((result) => String(result).split(", ")[1]),
            ["merge: false", "merge: true"],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("signals that race for the waits on one channel each wake one of them", () =>
  Effect.gen(function* () {
    // All three senders look before any claims, and the two that lose look again together.
    const barriers = [
      { at: 3, all: Deferred.makeUnsafe<void>() },
      { at: 5, all: Deferred.makeUnsafe<void>() },
    ];
    let looked = 0;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: (address) =>
            Effect.tap(real.waitAt(address), () => {
              if (!("channel" in address) || address.channel !== "k3") return Effect.void;
              const at = ++looked;
              const barrier = barriers.find((candidate) => at <= candidate.at);
              if (barrier === undefined) return Effect.void;
              return at === barrier.at
                ? Deferred.succeed(barrier.all, undefined)
                : Deferred.await(barrier.all);
            }),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runs = yield* Effect.forEach(["k3a", "k3b", "k3c"], (key) =>
          workflows.start("review", { change: "k3" }, { idempotencyKey: key }),
        );
        yield* Effect.forEach(runs, (run) => workflows.waitFor(run.runId, atVerdict));
        const sent = yield* Effect.forEach(
          ["r1", "r2", "r3"],
          (id) => workflows.signal({ workflow: "review", channel: "k3" }, { merge: true }, { id }),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(sent, ["delivered", "delivered", "delivered"]);
        for (const run of runs) yield* workflows.waitFor(run.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "onEnd runs once however the run ends, and a cancelled run's is tried until it works",
  () =>
    Effect.gen(function* () {
      const { boot, counts, failures, latch, clock } = yield* harness();
      const ended = (step: { readonly name: string }) => step.name === "onEnd";
      const heldId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const finished = yield* workflows.start(
            "owned",
            { mode: "finish" },
            { idempotencyKey: "f" },
          );
          const stopped = yield* workflows.start(
            "owned",
            { mode: "stop" },
            { idempotencyKey: "s" },
          );
          yield* workflows.waitFor(finished.runId, status("completed"));
          yield* workflows.waitFor(stopped.runId, status("stopped"));

          const held = yield* workflows.start("owned", { mode: "hold" }, { idempotencyKey: "h" });
          yield* workflows.waitFor(held.runId, status("waiting"));
          yield* Ref.set(failures, 1);
          // Time stands still from here, so no sweep tries again before the first try is read.
          yield* clock.close;
          yield* workflows.cancel(held.runId, "not needed");
          // The first try failed, which is on the run for a person to see.
          const firstTry = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual(
            [firstTry?.status, firstTry?.detail],
            ["failed", "the machine would not go"],
          );
          // The next try rests a while however often the sweep looks, and needs its version.
          yield* workflows.sweep;
          const rested = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual([rested?.status, rested?.attempts], ["failed", 1]);
          assert.deepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          yield* clock.open;
          return held.runId;
        }),
      );
      // Days with the server down do not end the tries.
      yield* TestClock.adjust("2 days");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The server's own sweep makes the next try.
          const { steps } = Option.getOrThrow(
            yield* workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(heldId)),
              Stream.filter((run) =>
                run.steps.some((step) => ended(step) && step.status === "completed"),
              ),
              Stream.runHead,
            ),
          );
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["take", "completed", 1],
              ["go", "failed", 1],
              ["onEnd", "completed", 2],
            ],
          );
          assert.notDeepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          // Nothing is left to do, so another look changes nothing.
          yield* workflows.sweep;
          // A cleanup that works the first time is told why the run was cancelled, too.
          const second = yield* workflows.start(
            "owned",
            { mode: "hold" },
            { idempotencyKey: "h2" },
          );
          yield* workflows.waitFor(second.runId, status("waiting"));
          yield* workflows.cancel(second.runId, "changed my mind");
          const all = yield* Ref.get(counts);
          assert.deepStrictEqual(
            Object.entries(all).filter(([name]) => name.startsWith("end:")),
            [
              ["end:finish:completed:", 1],
              ["end:stop:stopped:no need", 1],
              ["end:hold:cancelled:not needed", 1],
              ["end:hold:cancelled:changed my mind", 1],
            ],
          );

          // Cancelled with a step still going: the cleanup waits for that step to finish.
          const busy = yield* workflows.start("owned", { mode: "busy" }, { idempotencyKey: "b" });
          yield* Deferred.await(latch.entered);
          // The cancel itself comes back after a while, the step still going.
          yield* workflows.cancel(busy.runId, "not needed");
          yield* Deferred.succeed(latch.release, undefined);
          yield* Deferred.await(latch.cleaned);
          assert.equal((yield* Ref.get(counts))["end:busy:after work"], 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a stalled cancellation cleanup retry does not stop another run's timeout", () =>
  Effect.gen(function* () {
    const retried = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let attempts = 0;
    const cleanup = workflow(
      "cleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() =>
            ++attempts === 1
              ? Effect.fail("cleanup service unavailable")
              : Effect.andThen(Deferred.succeed(retried, undefined), Deferred.await(release)),
          ),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const timed = workflow("timed", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("reply", { returns: Schema.Null, timeout: "1 minute" })),
    );
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start("cleanup", {}, { idempotencyKey: "cleanup" });
        yield* workflows.waitFor(cancelled.runId, status("waiting"));
        yield* workflows.cancel(cancelled.runId);
        yield* Deferred.await(retried);
        const other = yield* workflows.start("timed", {}, { idempotencyKey: "timed" });
        yield* workflows.waitFor(other.runId, status("waiting"));
        yield* clock.close;
        yield* TestClock.adjust("2 minutes");
        const afterDeadline = yield* workflows.get(other.runId);
        yield* Deferred.succeed(release, undefined);
        yield* clock.open;
        assert.equal(afterDeadline.run.status, "completed");
      }).pipe(Effect.ensuring(Effect.andThen(Deferred.succeed(release, undefined), clock.open))),
      [cleanup, timed],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run's cleanup cut off by restarts runs again each time and finishes", () =>
  Effect.gen(function* () {
    // More restarts than a cleanup has tries, each while it is still at work.
    const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>());
    let tries = 0;
    const slow = workflow(
      "slowCleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => {
            const at = started[tries++];
            return at === undefined
              ? Effect.void
              : Effect.andThen(Deferred.succeed(at, undefined), Effect.never);
          }),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const { boot } = yield* harness();
    const cleanupOf = (runId: string) =>
      Stream.unwrap(
        Effect.map(Workflows.Workflows, (workflows) =>
          workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
          ),
        ),
      );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("slowCleanup", {}, { idempotencyKey: "slow" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* Deferred.await(started[0]!);
        return runId;
      }),
      [slow],
    );
    for (const at of started.slice(1)) {
      const step = yield* boot(
        Effect.andThen(Deferred.await(at), Stream.runHead(cleanupOf(runId))),
        [slow],
      );
      // Started again at once, and the try the restart cut off is not counted.
      assert.equal(Option.getOrThrow(step)?.attempts, 1);
    }
    const cleaned = yield* boot(
      Stream.runHead(Stream.filter(cleanupOf(runId), (step) => step?.status === "completed")),
      [slow],
    );
    assert.equal(Option.getOrThrow(cleaned)?.attempts, 1);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run paused at its failed onEnd still gives the cleanup every try", () =>
  Effect.gen(function* () {
    // Down for the body's own tries and the cancel's first, then back.
    let tries = 0;
    const outage = workflow(
      "outage",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => (++tries <= 5 ? Effect.fail("cleanup service down") : Effect.void)),
      },
      () => Effect.void,
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("outage", {}, { idempotencyKey: "outage" });
        yield* workflows.waitFor(runId, status("paused"));
        const cleanup = Effect.map(workflows.get(runId), (run) =>
          run.steps.find((step) => step.name === "onEnd"),
        );
        yield* workflows.cancel(runId, "not needed");
        // The body's tries are not the cancel's, so the next one rests and keeps its version.
        const first = yield* cleanup;
        assert.deepStrictEqual([first?.status, first?.attempts], ["failed", 1]);
        assert.deepInclude(yield* workflows.unfinished, { workflow: "outage", version: 1 });
        const cleaned = yield* workflows.watch.pipe(
          Stream.mapEffect(() => cleanup),
          Stream.filter((step) => step?.status === "completed"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(cleaned)?.attempts, 2);
      }),
      [outage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an invoked run reports how it ended, and cancelling the parent cancels it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The kid of a parent that waits on it, once the kid itself waits.
        const heldKid = Effect.gen(function* () {
          const kid = (yield* workflows.list({})).find(
            (run) =>
              run.workflow === "kid" && (run.status === "running" || run.status === "waiting"),
          );
          return yield* workflows.waitFor(kid!.runId, status("waiting"));
        });
        const finished = yield* workflows.start(
          "parent",
          { mode: "finish" },
          { idempotencyKey: "f" },
        );
        const stopped = yield* workflows.start("parent", { mode: "stop" }, { idempotencyKey: "s" });
        assert.equal(
          (yield* workflows.waitFor(finished.runId, status("completed"))).result,
          "grown",
        );
        assert.deepStrictEqual(
          (yield* workflows.get(finished.runId)).children?.map(
            ({ workflow, status, parentStep }) => ({ workflow, status, parentStep }),
          ),
          [{ workflow: "kid", status: "completed", parentStep: "kid" }],
        );
        assert.equal(
          (yield* workflows.waitFor(stopped.runId, status("completed"))).result,
          "stopped: nothing to do",
        );

        const held = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.detail === "kid");
        const child = yield* heldKid;
        yield* workflows.cancel(held.runId, "not needed");
        assert.equal((yield* workflows.get(child.runId)).run.status, "cancelled");

        // A kid cancelled by itself is an outcome its parent hears, not a failure.
        const second = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h2" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "kid");
        const lone = yield* heldKid;
        yield* workflows.cancel(lone.runId, "changed my mind");
        assert.equal(
          (yield* workflows.waitFor(second.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );

        const spawner = yield* workflows.start("spawner", {}, { idempotencyKey: "sp" });
        const spawned = (yield* workflows.waitFor(spawner.runId, status("completed")))
          .result as ReadonlyArray<string>;
        assert.equal(spawned.length, 2);
        for (const runId of spawned) {
          assert.equal((yield* workflows.waitFor(runId, status("completed"))).result, "grown");
        }

        // A name taken twice pauses the run before the kid it names is started.
        const clash = yield* workflows.start("clash", {}, { idempotencyKey: "c" });
        assert.include(
          (yield* workflows.waitFor(clash.runId, status("paused"))).detail ?? "",
          'named "kid"',
        );
        assert.deepStrictEqual(
          (yield* workflows.list()).filter((run) => run.parentRunId === clash.runId),
          [],
        );
        const byName = yield* workflows.start("clash", { byName: true }, { idempotencyKey: "n" });
        assert.include(
          (yield* workflows.waitFor(byName.runId, status("paused"))).detail ?? "",
          "invoke takes the workflow definition, not its name",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step's role marks the thread it starts, and a role that is none of them pauses", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1", role: "reviewer" },
          { idempotencyKey: "role" },
        );
        assert.deepStrictEqual((yield* agents.started(runId, "write/0")).origin, {
          runId,
          workflow: "fix",
          step: "write",
          role: "reviewer",
        });
        const owner = yield* workflows.start(
          "fix",
          { project: "p1", role: "owner" },
          { idempotencyKey: "owner" },
        );
        assert.include(
          (yield* workflows.waitFor(owner.runId, status("paused"))).detail ?? "",
          'has role "owner"',
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step that continues a thread names its own role, or none, and only a real one", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const land = Effect.fn(function* (key: string, landRole: string | undefined) {
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1", role: "reviewer", ...(landRole === undefined ? {} : { landRole }) },
            { idempotencyKey: key },
          );
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          const { questions } = yield* workflows.get(runId);
          yield* workflows.answer(runId, "merge", {
            choice: "Merge",
            asking: questions[0]?.asking ?? "",
          });
          return runId;
        });
        const named = yield* land("named", "builder");
        const landed = yield* agents.started(named, "land/0");
        assert.equal(landed.thread, "thread-1");
        assert.deepStrictEqual(landed.origin, {
          runId: named,
          workflow: "fix",
          step: "land",
          role: "builder",
        });
        // Naming none gives the thread none, as the docs say.
        const unnamed = yield* land("unnamed", undefined);
        assert.deepStrictEqual((yield* agents.started(unnamed, "land/0")).origin, {
          runId: unnamed,
          workflow: "fix",
          step: "land",
        });
        const owner = yield* land("owner", "owner");
        assert.include(
          (yield* workflows.waitFor(owner, status("paused"))).detail ?? "",
          'has role "owner"',
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("honors the step deadline while a restarted agent turn is still running", () =>
  Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const continuation = yield* Deferred.make<AgentResult>();
    const waiting = yield* Deferred.make<void>();
    const agents = WorkflowAgents.of({
      start: () => Effect.die("the agent already started"),
      // Waiting for the original follows its still-running restart continuation.
      result: () =>
        Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(continuation)),
      // A stop by the original turn's ID sees that the original already ended.
      interrupt: () => Effect.succeed("ended"),
    });
    const settling = yield* settleTurn({
      agent: {
        step: "write",
        turn: { threadId: "thread-1", turnId: "original" },
        startedAt,
        timeoutMs: 60_000,
        owesOutput: false,
        onFailure: "return",
      },
    }).pipe(
      Effect.provideService(WorkflowAgents, agents),
      Effect.timeoutOption("2 minutes"),
      Effect.forkChild,
    );
    yield* Deferred.await(waiting);
    yield* TestClock.adjust("2 minutes");
    const end = Option.getOrUndefined(yield* Fiber.join(settling));
    expect(end && "result" in end ? end.result.ending : undefined).toBe("stopped");
  }),
);

it.effect("two agents run side by side, and one past its time limit is stopped", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("pair", {}, { idempotencyKey: "p" });
        // Both have started before either has ended.
        yield* agents.started(run.runId, "left/0");
        yield* agents.started(run.runId, "right/0");
        yield* agents.end(run.runId, "left/0", { reply: "done" });
        // The right one never answers. Its minute passes, and a stop that cannot get through
        // pauses the run without giving the turn up, so the next try stops it.
        agents.refuseStops(3);
        const refused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(refused.detail ?? "", "the link is down");
        assert.equal(agents.interrupted.length, 0);
        const paused = yield* workflows.waitFor(
          run.runId,
          (current) => current.status === "paused" && current.detail !== refused.detail,
        );
        assert.include(paused.detail ?? "", "it was not done after 1m");
        assert.equal(agents.interrupted.length, 1);
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(steps.map((step) => [step.name, step.status]).toSorted(), [
          ["left", "completed"],
          ["right", "failed"],
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an agent step in a linked environment keeps its thread there", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "/work/app", environment: "env-b" },
          { idempotencyKey: "e1" },
        );
        const write = yield* agents.started(run.runId, "write/0");
        assert.equal(write.environment, "env-b");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, (current) => current.detail === "merge");
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge", asking: yield* askingOf(run.runId, "merge") },
          { id: "m1" },
        );

        // The step that continues the thread names no environment: the thread carries it.
        const land = yield* agents.started(run.runId, "land/0");
        assert.equal(land.environment, "env-b");
        assert.equal(land.thread, "thread-1");
        yield* workflows.waitFor(run.runId, (current) => current.detail === "agent land");
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(
          steps.filter((step) => step.kind === "agent").map((step) => step.environmentId),
          ["env-b", "env-b"],
        );
        yield* workflows.cancel(run.runId, "not needed");
        // Only the step's own turn: someone else's turn on that thread is left alone.
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: "thread-1", environment: "env-b", turnId: `${run.runId}/land/0` },
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("stops a cancelled workflow's agent when its linked environment returns", () =>
  Effect.gen(function* () {
    let online = true;
    let workerStatus = "idle";
    let deliveredStops = 0;
    const { boot, agents } = yield* harness(undefined, ({ service }) => ({
      ...service,
      start: (input) =>
        Effect.tap(service.start(input), () => Effect.sync(() => (workerStatus = "working"))),
      interrupt: (turn) =>
        Effect.suspend(() => {
          if (!online) return Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
          if (turn.environment !== "env-b" || !turn.turnId?.endsWith("/write/0")) {
            return Effect.succeed("ended" as const);
          }
          workerStatus = "stopped";
          deliveredStops++;
          return Effect.succeed("stopped" as const);
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "offline-cancel" },
        );
        yield* agents.started(runId, "write/0");
        yield* workflows.waitFor(runId, (run) => run.detail === "agent write");
        online = false;
        yield* workflows.cancel(runId);
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* workflows.sweep;
        yield* TestClock.adjust("20 minutes");
        online = true;
        yield* workflows.sweep;
        assert.equal(workerStatus, "stopped");
        yield* workflows.sweep;
        assert.equal(deliveredStops, 1);
        assert.equal(
          (yield* workflows.get(runId)).steps.find((step) => step.name === "write")?.status,
          "failed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a step that named its thread with no turn stops it only as that step", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const stall = agents.stall("write/0");
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "stalled" },
        );
        assert.equal(yield* stall.named, runId);
        assert.equal((yield* workflows.get(runId)).steps[0]?.threadId, "thread-stalled");
        yield* workflows.cancel(runId);
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: "thread-stalled", origin: { runId, step: "write" } },
        ]);
        yield* stall.release;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run stops its agent, and a turn a person stopped is not tried again", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "x1" },
        );
        yield* agents.started(cancelled.runId, "write/0");
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "agent write");
        const { steps } = yield* workflows.get(cancelled.runId);
        yield* workflows.cancel(cancelled.runId, "not needed");
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: steps[0]?.threadId ?? "no thread", turnId: `${cancelled.runId}/write/0` },
        ]);

        const stopped = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "x2" });
        yield* agents.started(stopped.runId, "write/0");
        yield* agents.end(stopped.runId, "write/0", { ending: "stopped", detail: "interrupted" });
        const paused = yield* workflows.waitFor(stopped.runId, status("paused"));
        assert.include(paused.detail ?? "", "stopped");
        // Resuming is the person saying go on: the next round starts.
        yield* workflows.resume(stopped.runId);
        yield* agents.started(stopped.runId, "write/1");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher is sent the runs again when one changes", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.deepStrictEqual([first.runs, first.questions], [[], []]);
        // What exists is listed before anything has run, with what starts it.
        assert.deepInclude(first.workflows, {
          name: "inbound",
          version: 1,
          triggers: ["webhook push"],
          payload:
            "{ method: string; headers: { [key: string]: string }; query: string; body: string }",
        });
        // A description goes with its definition, trimmed; one without has none at all.
        assert.deepInclude(first.workflows, {
          name: "review",
          version: 1,
          description: "Checks a change, then waits for a verdict on it.",
          triggers: [],
          payload: "{ change: string; timeout?: string }",
        });
        assert.isFalse(
          first.workflows.some(
            (workflow) => workflow.name !== "review" && "description" in workflow,
          ),
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c9", timeout: "1 hour" },
          { idempotencyKey: "c9" },
        );
        const seen = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => snapshot.runs.some((run) => run.status === "waiting")),
          Stream.runHead,
        );
        assert.deepStrictEqual(
          Option.getOrThrow(seen).runs.map((run) => run.runId),
          [runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher is sent the runs again when a picture is kept or refused", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pictures-" });
    const pictures = yield* WorkflowPicturesMake.pipe(
      Effect.provide(
        Layer.merge(
          NodeSqliteClient.layer({ filename: path.join(directory, "pictures.sqlite") }),
          ServerConfig.layerTest(directory, path.join(directory, "t3")),
        ),
      ),
    );
    const { boot } = yield* harness(undefined, undefined, pictures);
    yield* boot(
      Effect.scoped(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // No run moves here, so only the picture can send the second list.
          const first = yield* Deferred.make<void>();
          const lists = yield* workflows.watch.pipe(
            Stream.tap(() => Deferred.succeed(first, undefined)),
            Stream.take(2),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* Deferred.await(first);
          yield* PubSub.publish(pictures.changes, "run-with-a-picture");
          assert.strictEqual((yield* Fiber.join(lists)).length, 2);
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an experiment's terms are read from its input as a start reads it", () =>
  Effect.gen(function* () {
    const options = {
      version: 3,
      payload: Schema.Struct({ limit: Schema.Number.check(Schema.isGreaterThan(0)) }),
    };
    const body = () => Effect.void;
    const terms = { project: "shop", micros: 5, stops: ["after an hour"] };
    const bounded = workflow(
      "bounded",
      { ...options, experiment: ({ limit }) => ({ ...terms, micros: limit }) },
      body,
    );
    assert.deepEqual(yield* readExperiment(bounded, { limit: 7 }), {
      ...terms,
      micros: 7,
      version: 3,
      title: "bounded",
      input: { limit: 7 },
    });
    const problem = Effect.fn(function* (definition: WorkflowDefinition, input: unknown) {
      const read = yield* readExperiment(definition, input);
      return "problem" in read ? read.problem : assert.fail("it was read");
    });
    assert.include(yield* problem(bounded, { limit: 0 }), "The input doesn't fit bounded");
    assert.include(yield* problem(bounded, { limit: 7, budget: 9 }), "budget");
    assert.include(yield* problem(bounded, {}), "bounded, which takes { limit: number }: ");
    assert.include(
      yield* problem(workflow("unbounded", options, body), { limit: 7 }),
      "takes no spending limit",
    );
    // A file isn't type-checked: what bounds nothing is no limit.
    for (const said of [
      undefined,
      { ...terms, micros: Infinity },
      { ...terms, micros: -1 },
      { ...terms, micros: 0.5 },
      { ...terms, stops: [] },
    ]) {
      const wrong = workflow("wrong", { ...options, experiment: () => said as never }, body);
      assert.include(yield* problem(wrong, { limit: 7 }), "can't say what this input may cost");
    }
  }),
);

const DryRun = Schema.Struct({
  dry: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  name: Schema.String,
});
// What a start checks a payload with.
const encodeDryRun = Schema.encodeUnknownExit(Schema.toCodecJson(DryRun));

it("a payload's shape reads through its identifier and keyed records, as a start reads it", () => {
  const named = Schema.Struct({ note: Schema.optional(Schema.String) });
  assert.equal(payloadShape(named.annotate({ identifier: "Payload" })), "{ note?: string }");
  assert.equal(
    payloadShape(Schema.Struct({ issue: Schema.Number }).annotate({ identifier: "input/v1" })),
    "{ issue: number }",
  );
  assert.equal(
    payloadShape(Schema.Record(Schema.TemplateLiteral(["a", Schema.String]), Schema.Number)),
    "{ [key: string]: number }",
  );
  assert.equal(
    payloadShape(Schema.Record(Schema.String, Schema.Unknown)),
    "{ [key: string]: JSON }",
  );
  assert.isUndefined(payloadShape(Schema.Struct({})));
  // A start checks the payload as the workflow reads it: a number here, not its string form.
  assert.equal(
    payloadShape(Schema.Struct({ count: Schema.FiniteFromString })),
    "{ count: number }",
  );
  assert.equal(
    payloadShape(Schema.Struct({ opt: Schema.optional(Schema.Null) })),
    "{ opt?: null }",
  );
  // A null the field takes is shown; `undefined`, which JSON can't send, isn't.
  assert.equal(
    payloadShape(Schema.Struct({ a: Schema.optional(Schema.NullOr(Schema.String)) })),
    "{ a?: string | null }",
  );
  assert.equal(
    payloadShape(Schema.Struct({ b: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
    "{ b?: string | null }",
  );
  assert.equal(
    payloadShape(Schema.Struct({ c: Schema.UndefinedOr(Schema.Number) })),
    "{ c: number }",
  );
  assert.equal(payloadShape(Schema.UndefinedOr(Schema.String)), "string");
  // The types forbid a literal `undefined`; a definition loaded without them can still hold one.
  const literalUndefined = Schema.Literal(undefined as never);
  assert.equal(payloadShape(literalUndefined), "undefined");
  assert.equal(
    payloadShape(Schema.Struct({ v: literalUndefined, n: Schema.Number })),
    "{ n: number }",
  );
  // Other values the types forbid read by their kind, and an enum with no members as nothing fits.
  assert.equal(
    payloadShape(
      Schema.Struct({
        s: Schema.Union([Schema.Literal(Symbol("x") as never), Schema.String]),
        e: Schema.Enum({ A: 1n, B: undefined } as never),
        f: Schema.Array(Schema.Literal((() => 1) as never)),
        none: Schema.Enum({}),
      }),
    ),
    "{ s: symbol | string; e: 1n | undefined; f: function[]; none: never }",
  );
  // A union with a branch of fields takes a payload, even when `{}` fits it.
  assert.equal(
    payloadShape(Schema.NullOr(Schema.Struct({ tag: Schema.optional(Schema.String) }))),
    "{ tag?: string } | null",
  );
  assert.equal(
    payloadShape(Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.Number])),
    "[string, ...number[]]",
  );
  assert.equal(payloadShape(Schema.Tuple([Schema.String, Schema.Number])), "[string, number]");
  assert.equal(
    payloadShape(Schema.Tuple([Schema.String, Schema.optionalKey(Schema.Number)])),
    "[string, number?]",
  );
  assert.equal(payloadShape(Schema.Tuple([])), "[]");
  // Only `Void` and an object with nothing in it skip the payload field. Anything else gets it,
  // even where `{}` fits: blank sends `{}`, and the start's own check decides.
  assert.isUndefined(payloadShape(Schema.Void));
  assert.equal(payloadShape(Schema.Json), "JSON");
  assert.equal(payloadShape(Schema.Json.annotate({ description: "anything" })), "JSON");
  assert.equal(payloadShape(Schema.Unknown), "JSON");
  assert.equal(payloadShape(Schema.NullOr(Schema.Json)), "JSON | null");
  assert.equal(payloadShape(Schema.Struct({ note: Schema.Void })), "{ note: JSON }");
  assert.equal(payloadShape(Schema.ObjectKeyword), "object");
  assert.equal(payloadShape(Schema.NullOr(Schema.Struct({}))), "{} | null");
  assert.equal(
    payloadShape(Schema.Union([Schema.Struct({}), Schema.Array(Schema.String)])),
    "{} | string[]",
  );
  assert.equal(payloadShape(Schema.UndefinedOr(Schema.Struct({}))), "{}");
  // A field or key only `undefined` or `never` could fill isn't shown: JSON can't give it.
  assert.equal(
    payloadShape(
      Schema.Struct({
        issue: Schema.Number,
        gone: Schema.optional(Schema.Undefined),
        legacy: Schema.optional(Schema.Never),
        rest: Schema.Record(Schema.String, Schema.Never),
      }),
    ),
    "{ issue: number; rest: {} }",
  );
  // What JSON can't carry is named for what it is, not shown as the text it's sent as.
  assert.equal(payloadShape(Schema.Struct({ u: Schema.URL })), "{ u: URL }");
  assert.equal(payloadShape(Schema.Struct({ u: Schema.optional(Schema.URL) })), "{ u?: URL }");
  assert.equal(
    payloadShape(Schema.Struct({ n: Schema.optional(Schema.BigInt) })),
    "{ n?: bigint }",
  );
  // A field with a decoding default may be left out, though the workflow always reads one.
  assert.equal(payloadShape(DryRun), "{ dry?: boolean; name: string }");
  assert.isTrue(Exit.isSuccess(encodeDryRun({ name: "x" })));
  // And keeps its `?` under a struct, array or union that has an encoding of its own.
  const Defaulted = DryRun.pipe(Schema.withDecodingDefault(Effect.succeed({ name: "x" })));
  assert.equal(
    payloadShape(Schema.Struct({ cfg: Defaulted })),
    "{ cfg?: { dry?: boolean; name: string } }",
  );
  assert.equal(
    payloadShape(Schema.Struct({ list: Schema.Array(Defaulted) })),
    "{ list: { dry?: boolean; name: string }[] }",
  );
  assert.equal(
    payloadShape(Schema.Struct({ cfg: Schema.NullOr(Defaulted) })),
    "{ cfg: { dry?: boolean; name: string } | null }",
  );
  assert.equal(payloadShape(Schema.Record(Schema.String, Schema.Json)), "{ [key: string]: JSON }");
});

it("a recursive payload's shape shows its first level and stops where it repeats", () => {
  interface Tree {
    readonly n: number;
    readonly children: ReadonlyArray<Tree>;
  }
  const Tree: Schema.Codec<Tree> = Schema.Struct({
    n: Schema.Number,
    children: Schema.Array(Schema.suspend(() => Tree)),
  });
  assert.equal(payloadShape(Tree), "{ n: number; children: { n: number; children: …[] }[] }");
  // A union that names itself, with no object between: once looped until the stack ran out.
  const Filter: Schema.Codec<string | null> = Schema.suspend(() =>
    Schema.Union([Schema.String, Schema.NullOr(Filter)]),
  );
  assert.equal(payloadShape(Schema.Struct({ filter: Filter })), "{ filter: string | … | null }");
  assert.equal(payloadShape(Filter), "string | … | null");
  // Each level is read once: forty levels deep reads at once, not after 2^40 reads.
  let deep: Schema.Top = Schema.Number;
  for (let level = 0; level < 40; level++) deep = Schema.Struct({ a: deep });
  assert.equal(
    payloadShape(deep as Schema.Codec<unknown>),
    `${"{ a: ".repeat(40)}number${" }".repeat(40)}`,
  );
  // Fields sharing a schema: reading each path in full would take 2^40 reads.
  let shared: Schema.Top = Schema.Number;
  for (let level = 0; level < 40; level++) shared = Schema.Struct({ a: shared, b: shared });
  const sharedShape = payloadShape(shared as Schema.Codec<unknown>);
  assert.isTrue(
    sharedShape !== undefined && sharedShape.length <= 300 && sharedShape.includes("…"),
  );
  // And unions sharing members, even ones only `undefined` fills.
  let union: Schema.Codec<string> = Schema.String;
  let unfilled: Schema.Codec<undefined> = Schema.Undefined;
  for (let level = 0; level < 40; level++) {
    union = Schema.Union([union, union]);
    unfilled = Schema.Union([unfilled, unfilled]);
  }
  const unionShape = payloadShape(union);
  assert.isTrue(unionShape !== undefined && unionShape.length <= 300);
  const unfilledShape = payloadShape(Schema.Struct({ b: Schema.String, u: unfilled }));
  assert.isTrue(unfilledShape !== undefined && unfilledShape.length <= 300);
  // A schema that can't be read reads "JSON", rather than stop the list it's in.
  const Broken: Schema.Codec<string> = Schema.suspend(() => {
    throw new Error("not yet defined");
  });
  assert.equal(payloadShape(Schema.Struct({ broken: Broken })), "JSON");
  // Two unions naming each other stop where they come round again, beside a struct either side.
  const Even: Schema.Codec<string> = Schema.suspend(() => Schema.Union([Schema.String, Odd]));
  const Odd: Schema.Codec<string> = Schema.suspend(() => Schema.Union([Schema.String, Even]));
  const either = Schema.Struct({ a: Schema.String });
  assert.equal(payloadShape(Schema.Union([Even, either])), "string | … | { a: string }");
  assert.equal(payloadShape(Schema.Union([either, Even])), "{ a: string } | string | …");
  // A lazy field that isn't a repeat is shown in full.
  const Rule = Schema.suspend(() => Schema.Struct({ field: Schema.String }));
  assert.equal(
    payloadShape(Schema.suspend(() => Schema.Struct({ rule: Rule, n: Schema.Number }))),
    "{ rule: { field: string }; n: number }",
  );
});

it("an array of alternatives reads as one", () => {
  assert.equal(
    payloadShape(Schema.Array(Schema.suspend(() => Schema.Union([Schema.String, Schema.Number])))),
    "(string | number)[]",
  );
  assert.equal(payloadShape(Schema.Array(Schema.Enum({ A: "a", B: "b" }))), '("a" | "b")[]');
  assert.equal(payloadShape(Schema.Array(Schema.UndefinedOr(Schema.String))), "string[]");
});

it.effect("a list says how a workflow's runs are listed, and a run reads as its steps do now", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const titled = { title: "Its chat" };
        const chat = yield* workflows.start("chatRun", {}, { ...titled, idempotencyKey: "k" });
        yield* agents.started(chat.runId, "wake/0");
        // A list reads no other step's result, so a title made of one gives way to the label.
        const waking = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        ).runs.find((run) => run.runId === chat.runId);
        assert.equal(waking?.progress?.step?.title, "Waking it");
        yield* agents.end(chat.runId, "wake/0", { reply: "Two runs are going." });
        yield* workflows.waitFor(chat.runId, (run) => run.detail === "news");
        // The same dispatcher's next run, which has woken no chat yet.
        const next = yield* workflows.start(
          "chatRun",
          { held: true },
          { ...titled, idempotencyKey: "k2" },
        );
        yield* workflows.waitFor(next.runId, (run) => run.detail === "hold");
        const timed = yield* Workflows.startByHand(workflows, {
          workflow: "timer",
          idempotencyKey: "tap",
        });
        yield* workflows.waitFor(timed.runId, (run) => run.detail === "sleep until");
        const { runs, workflows: listed } = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        const listedAs = (name: string) => listed.find((entry) => entry.name === name)?.listed;
        assert.equal(listedAs("chatRun"), "dispatcher");
        assert.equal(listedAs("timer"), "background");
        assert.isUndefined(listedAs("about"));

        const kept = runs.find((run) => run.runId === chat.runId);
        assert.equal(kept?.progress?.step?.title, "Waiting for news");
        assert.isString(kept?.thread?.threadId);
        assert.isUndefined(kept?.byHand);
        assert.notEqual(kept?.thread?.threadId, "chat");
        // Until then its subject says which chat it keeps.
        const fresh = runs.find((run) => run.runId === next.runId);
        assert.deepEqual(fresh?.thread, { threadId: "chat", environmentId: null });
        const slept = runs.find((run) => run.runId === timed.runId);
        assert.isTrue(slept?.byHand);
        assert.isUndefined(slept?.thread);
        assert.equal(slept?.progress?.step?.group, "Round 2");
        assert.isAbove(Date.parse(slept?.progress?.step?.wakesAt ?? ""), 0);

        // Over what each step was labelled with as it ran, and from another step's result.
        const wake = (yield* workflows.get(chat.runId)).steps.find((one) => one.name === "wake");
        assert.equal(wake?.title, 'Woken by "GEN-1"');
        assert.equal(wake?.outcome, "It answered");
        assert.isFalse(wake?.bookkeeping);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a dispatcher's many runs push no other run out of the list", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, database } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const store = yield* exposed.store;
        const sql = yield* SqlClient.SqlClient;
        const ran = (runId: string, workflow: string) =>
          store.runStarted({
            runId,
            workflow,
            version: 1,
            engineTag: `${workflow}@1`,
            idempotencyKey: runId,
            input: {},
          });
        yield* ran("ticket", "about");
        // Before the test clock's start, 1970.
        yield* sql`UPDATE workflow_runs SET started_at = '1960-01-01T00:00:00.000Z'`;
        for (let n = 0; n < 501; n++) {
          yield* ran(`old${n}`, "chatRun");
          yield* store.runEnded(`old${n}`, "completed", null, null);
        }
        const { runs } = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists((yield* Workflows.Workflows).watch)),
        );
        assert.isTrue(runs.some((run) => run.runId === "ticket"));
      }).pipe(Effect.provide(database)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the list says what each workflow takes, so a person can start one by hand", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { workflows: listed } = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        const takes = (name: string) => listed.find((entry) => entry.name === name)?.payload;
        assert.equal(takes("review"), "{ change: string; timeout?: string }");
        assert.equal(takes("land"), "{ url: string }");
        assert.equal(takes("morning"), "{ scheduledAt: string }");
        // An empty struct takes nothing: the run is given `{}`.
        assert.isTrue(listed.some((entry) => entry.name === "reading"));
        assert.isUndefined(takes("reading"));

        // A start by hand is a start like any other: its retry is the same run, and a payload
        // that does not fit starts none and says why.
        const byHand = { idempotencyKey: "client:tap-1", title: "reading, started by hand" };
        const first = yield* workflows.start("reading", {}, byHand);
        const again = yield* workflows.start("reading", {}, byHand);
        assert.isTrue(first.created);
        assert.deepStrictEqual(again, { runId: first.runId, created: false });
        // The run is named as the start asked, not by its key, until the workflow names it.
        assert.equal((yield* workflows.get(first.runId)).run.title, "reading, started by hand");
        const misfit = yield* workflows
          .start("review", { timeout: "1 hour" }, { idempotencyKey: "client:tap-2" })
          .pipe(Effect.flip);
        assert.equal(misfit._tag, "WorkflowInputError");
        assert.include(misfit.message, "The payload does not fit workflow review");
        const runs = yield* workflows.list();
        assert.isFalse(runs.some((run) => run.workflow === "review"));
        const fitting = yield* workflows.start(
          "review",
          { change: "c1" },
          { idempotencyKey: "client:tap-2" },
        );
        assert.notEqual(fitting.runId, first.runId);
        assert.equal((yield* workflows.get(fitting.runId)).run.workflow, "review");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["live list", "parent detail"] as const)(
  "the %s sends previews for new and older runs while their full results stay readable",
  (view) =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, database } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const store = yield* exposed.store;
          const sql = yield* SqlClient.SqlClient;
          const report = { summary: "Shipped\nwith notes", log: "x".repeat(5_000) };
          const preview = { summary: "Shipped" };
          const parentId = view === "parent detail" ? "parent" : undefined;
          for (const runId of parentId === undefined
            ? ["new", "older"]
            : [parentId, "new", "older"]) {
            yield* store.runStarted({
              runId,
              workflow: "inbound",
              version: 1,
              engineTag: "inbound@1",
              idempotencyKey: runId,
              input: {},
              parent:
                parentId === undefined || runId === parentId
                  ? undefined
                  : { runId: parentId, wait: runId },
            });
          }
          yield* store.runEnded("new", "completed", null, report);
          yield* sql`
          UPDATE workflow_runs
          SET status = 'completed', ended_at = started_at, result_json = ${JSON.stringify(report)}
          WHERE run_id = 'older'
        `;
          const stored = sql<{ run_id: string; preview_json: string }>`
          SELECT run_id, preview_json FROM workflow_run_result_previews ORDER BY run_id
        `;
          assert.deepStrictEqual(yield* stored, [
            { run_id: "new", preview_json: JSON.stringify(preview) },
          ]);
          const listed =
            parentId === undefined
              ? Option.getOrThrow(yield* Stream.runHead(workflows.watch)).runs
              : (yield* workflows.get(parentId)).children;
          assert.deepStrictEqual(
            listed?.map((run) => run.result),
            [preview, preview],
          );
          assert.deepStrictEqual(yield* stored, [
            { run_id: "new", preview_json: JSON.stringify(preview) },
            { run_id: "older", preview_json: JSON.stringify(preview) },
          ]);
          assert.deepStrictEqual(
            (yield* workflows.list())
              .filter((run) => run.runId !== parentId)
              .map((run) => run.result),
            [report, report],
          );
          assert.deepStrictEqual((yield* workflows.get("older")).run.result, report);
        }).pipe(Effect.provide(database)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a schedule starts one run when it is due, and one for all the times a restart missed",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      const nightly = (workflows: Workflows.Workflows["Service"]) =>
        Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "nightly"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The first look only notes when it is next due.
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          // A start that fails is tried again, not passed over for the next time it is due.
          ticks.refused = true;
          yield* TestClock.adjust("61 minutes");
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          ticks.refused = false;
          yield* workflows.sweep;
          yield* workflows.sweep;
          const [run] = yield* nightly(workflows);
          assert.equal((yield* nightly(workflows)).length, 1);
          const done = yield* workflows.waitFor(run!.runId, status("completed"));
          assert.match(String(done.result), /^1970-01-01T01:/);
        }),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
      // Taken out of the file and put back long after it was due: due one interval from then.
      const others = triggered.filter((definition) => definition.name !== "nightly");
      yield* boot(
        Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep),
        others,
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue opened after the workflow loaded starts one run, which can comment on it", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.andThen(
              Effect.sync(() => starts.push(run.idempotencyKey)),
              real.runStarted(run),
            ),
        }),
      ),
    );
    const { boot, forge } = yield* harness(store);
    const triaged = (workflows: Workflows.Workflows["Service"]) =>
      Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "triage"));
    forge.open.push(issueAt("1", "1969-12-31T23:00:00.000Z"));
    // Before the mark too, written the way some hosts write a time.
    forge.open.push(issueAt("3", "1970-01-01T00:30:00+01:00"));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first look only notes the time: what was there already starts nothing.
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // One the workflow turns down comes first, and does not hold back the one after it.
        forge.open.push({ ...issueAt("bad", "1970-01-01T00:00:30.000Z"), title: 5 } as never);
        forge.open.push(issueAt("2", "1970-01-01T00:01:00.000Z"));
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const [run, ...others] = yield* triaged(workflows);
        assert.deepStrictEqual(others, []);
        const done = yield* workflows.waitFor(run!.runId, status("completed"));
        assert.equal(done.result, "#2");
        assert.deepStrictEqual(forge.comments, ["2: Looking at Issue 2."]);
        // The issue that started the run is the one its step commented on.
        assert.deepStrictEqual(
          (yield* workflows.get(run!.runId)).references.map(
            ({ kind, title, state, steps, origin }) => ({ kind, title, state, steps, origin }),
          ),
          [{ kind: "issue", title: "Issue 2", state: "open", steps: ["thank"], origin: "trigger" }],
        );
        // A later look still lists it, and leaves the run it has alone.
        const before = starts.length;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(starts.slice(before), []);
        assert.deepStrictEqual(forge.asked.at(-1), {
          project: PROJECT,
          state: "all",
          sort: "created",
          limit: 100,
          labels: ["bug"],
          query: undefined,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue trigger's start cut off before the engine got it runs after a restart", () =>
  Effect.gen(function* () {
    let cutOff = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) => ({
        ...real,
        runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
          Effect.tap(real.runStarted(run), () => {
            if (run.workflow !== "triage" || !cutOff) return Effect.void;
            cutOff = false;
            return Effect.die("the server stopped before dispatch");
          }),
      })),
    );
    const { boot, forge, clock } = yield* harness(store);
    const trigger = triage.triggers.find((trigger) => trigger.kind === "issues");
    if (trigger?.kind !== "issues") throw new Error("triage watches issues");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* clock.close;
        yield* workflows.sweep;
        const issue = issueAt("1", DateTime.formatIso(yield* DateTime.now));
        forge.open.push(issue);
        yield* Effect.exit(
          workflows.start("triage", issue, {
            idempotencyKey: `trigger:triage/${trigger.id}:${issue.url}`,
          }),
        );
        const [run] = yield* workflows.list();
        expect(run?.status).toBe("running");
        expect((yield* workflows.get(run!.runId)).steps).toEqual([]);
        yield* clock.open;
      }),
      [triage],
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const [run] = yield* workflows.list();
        yield* workflows.waitFor(run!.runId, status("completed"));
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a cut-off run cancelled while the sweep hands it over is cleaned up after its step",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const made = workflow(
        "made",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () => Effect.sync(() => events.push("removed")),
        },
        () =>
          Effect.andThen(
            step(
              "make",
              { returns: Schema.Void },
              Effect.asVoid(Effect.sync(() => events.push("made"))),
            ),
            wait("hold", { returns: Schema.Null }),
          ),
      );
      let cutOff = true;
      // The hand-off's read of the row is held until the test lets it go.
      let gate: "off" | "armed" | "held" = "off";
      const handing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) => ({
          ...real,
          runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
            Effect.tap(real.runStarted(run), () => {
              if (!cutOff) return Effect.void;
              cutOff = false;
              return Effect.die("the server stopped before dispatch");
            }),
          run: (runId: string) => {
            if (gate !== "armed") return real.run(runId);
            gate = "held";
            return Effect.andThen(
              Effect.andThen(Deferred.succeed(handing, undefined), Deferred.await(release)),
              real.run(runId),
            );
          },
          runEnded: (...args: Parameters<typeof real.runEnded>) =>
            Effect.tap(real.runEnded(...args), () => Deferred.succeed(ended, undefined)),
        })),
      );
      const { boot } = yield* harness(store);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Effect.exit(workflows.start("made", {}, { idempotencyKey: "made" }));
          const [run] = yield* workflows.list();
          return run!.runId;
        }),
        [made],
      );
      gate = "armed";
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Deferred.await(handing);
          const cancelled = yield* Effect.forkChild(workflows.cancel(runId));
          // Ended now, the cancel's cleanup could finish before the engine has the run to stop.
          const endedEarly = yield* Deferred.await(ended).pipe(Effect.timeoutOption("5 seconds"));
          expect(Option.isNone(endedEarly)).toBe(true);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(cancelled);
          yield* workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.filter((run) =>
              run.steps.some((step) => step.name === "onEnd" && step.status === "completed"),
            ),
            Stream.runHead,
          );
          expect(events.at(-1)).toBe("removed");
        }),
        [made],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request opened behind hundreds of recently updated ones still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT, query: "billing" })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // A newer one is read first; it must not move the mark past the one behind the old ones.
        forge.openPullRequests.push(
          pullRequestAt(4000, "1970-01-01T00:01:50.000Z", "1970-01-01T00:01:50.000Z"),
          {
            ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
            title: "Billing retries",
          },
          {
            ...pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
            title: "Billing retries",
          },
          decodePullRequest({
            ...pullRequestAt(3000, "1969-12-01T00:00:00.000Z", "1969-12-01T00:00:00.000Z"),
            provider: "gitlab",
            host: "gitlab.com",
            repository: "me/docs",
            url: "https://gitlab.com/me/docs/-/merge_requests/3000",
          }),
        );
        for (let number = 1; number <= 600; number++) {
          forge.openPullRequests.push(
            pullRequestAt(number, "1969-12-01T00:00:00.000Z", "1970-01-01T00:01:30.000Z"),
          );
        }
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request in a temporarily unreadable repository still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    const older = decodePullRequest({
      ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
      provider: "gitlab",
      host: "gitlab.com",
      repository: "me/docs",
      url: "https://gitlab.com/me/docs/-/merge_requests/1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadablePullRequestRepositories.add(older.repository);
        forge.openPullRequests.push(
          older,
          pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
        );
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal((yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result, 2000);
      }),
      [review],
    );

    forge.unreadablePullRequestRepositories.delete(older.repository);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue in a temporarily unreadable tracker scope still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const triage = workflow(
      "triage",
      {
        version: 1,
        payload: Issue,
        returns: Schema.String,
        triggers: [issues.opened({ project: PROJECT })],
      },
      (issue) => Effect.succeed(issue.key),
    );
    const older = decodeIssue({
      ...issueAt("1000", "1970-01-01T00:01:00.000Z"),
      tracker: "linear",
      host: "linear.app",
      scope: "ENG",
      url: "https://linear.app/me/issue/ENG-1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadableIssueScopes.add(older.scope);
        // One that came over from another tracker was opened there, however late it was made.
        const came = { ...issueAt("3000", "1970-01-01T00:01:50.000Z"), broughtOver: true };
        forge.open.push(older, issueAt("2000", "1970-01-01T00:01:45.000Z"), came);
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal(
          (yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result,
          "2000",
        );
      }),
      [triage],
    );

    forge.unreadableIssueScopes.delete(older.scope);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), ["1000", "2000"]);
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait on a pull request ends when its checks have, and says how", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "land",
          { url: forge.pullRequest.url },
          { idempotencyKey: "pr-7" },
        );
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.sweep;
        assert.equal((yield* workflows.waitFor(runId, () => true)).status, "waiting");
        // Not a question for anyone: nothing waits on a person.
        assert.deepStrictEqual(yield* workflows.questions, []);
        forge.pullRequest.checks[0]!.status = "success";
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "passing");
        // Each look kept it on the wait's step, and the replay after the wake added nothing.
        assert.deepStrictEqual(
          (yield* workflows.get(runId)).references.map(({ kind, steps, state }) => ({
            kind,
            steps,
            state,
          })),
          [{ kind: "pullRequest", steps: ["checks"], state: "open" }],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a daily schedule written another way after a restart keeps its next time and runs", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
    const standup = (...written: Parameters<typeof daily>) =>
      [
        workflow(
          "standup",
          { version: 1, payload: Tick, triggers: [daily(...written)] },
          () => Effect.void,
        ),
      ] as never;
    const swept = Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep).pipe(
      Effect.andThen(
        db((sql) => sql<{ idempotency_key: string }>`SELECT idempotency_key FROM workflow_runs`),
      ),
      Effect.map((runs) => runs.map((run) => run.idempotency_key)),
    );
    const saved = db(
      (sql) => sql<{ trigger_id: string; next_at: string }>`SELECT * FROM workflow_triggers`,
    );
    // Saved by a server from before ids stopped following the spelling.
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), []);
    const [first] = yield* saved;
    yield* db((sql) => sql`UPDATE workflow_triggers SET trigger_id = 'standup/daily:9:00:all'`);
    // Down until a minute past the time, which is within what a daily schedule catches up on.
    yield* TestClock.setTime(Date.parse(first!.next_at) + 60_000);
    const key = `trigger:standup/daily:9:00:all:${first!.next_at}`;
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), [key]);
    const [moved, ...others] = yield* saved;
    assert.deepStrictEqual(others, []);
    assert.equal(moved!.trigger_id, "standup/daily:9:00:all");
    assert.isAbove(Date.parse(moved!.next_at), Date.parse(first!.next_at));
    // A crash between the start and moving on left the time it had started: not started again.
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${first!.next_at}`);
    assert.deepStrictEqual(yield* boot(swept, standup(" 9:00", { weekdays: [] })), [key]);
    // Down across the next time and back five minutes into the one after: that one still starts.
    const dayAfter = DateTime.formatIso(
      DateTime.add(DateTime.makeUnsafe(first!.next_at), { days: 2 }),
    );
    yield* TestClock.setTime(Date.parse(dayAfter) + 5 * 60_000);
    assert.sameMembers(yield* boot(swept, standup("09:00")), [
      key,
      `trigger:standup/daily:9:00:all:${dayAfter}`,
    ]);
    // Saved an hour's zone to the east, a time moves to 09:00 here instead of starting early.
    const [upcoming] = yield* saved;
    const early = DateTime.formatIso(
      DateTime.subtract(DateTime.makeUnsafe(upcoming!.next_at), { hours: 1 }),
    );
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${early}`);
    yield* TestClock.setTime(Date.parse(early) + 60_000);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
    assert.deepStrictEqual(yield* saved, [upcoming!]);
    // If its run had started before a crash, 09:00 here is that same run, not a second one.
    const earlyKey = `trigger:standup/daily:9:00:all:${early}`;
    yield* db(
      (sql) => sql`UPDATE workflow_runs SET idempotency_key = ${earlyKey}
        WHERE idempotency_key = ${key}`,
    );
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${early}`);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
    yield* TestClock.setTime(Date.parse(upcoming!.next_at) + 60_000);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a daily schedule keeps its weekdays when the caller's array changes", () => {
  const weekdays = [3, 1, 1];
  const trigger = daily("09:00", { weekdays });
  weekdays.splice(0, weekdays.length, 0);
  assert.deepStrictEqual(trigger, {
    kind: "schedule",
    id: "daily:09:00:1,3",
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
  });
});

it("an issue trigger keeps its labels when the caller's array changes", () => {
  const labels = ["bug", "urgent"];
  const trigger = issues.opened({ project: PROJECT, labels });
  labels.splice(0, labels.length, "docs");
  assert.deepStrictEqual(trigger, {
    kind: "issues",
    id: JSON.stringify(["issues", PROJECT, ["bug", "urgent"], ""]),
    project: PROJECT,
    labels: ["bug", "urgent"],
  });
});

it.effect("does not run an issue trigger again after its skipped run is pruned", () =>
  Effect.gen(function* () {
    const definition = workflow(
      "skip-issue",
      { version: 1, payload: Issue, triggers: [issues.opened({ project: PROJECT })] },
      (issue) =>
        Effect.gen(function* () {
          yield* step("comment", { returns: Schema.Void }, issues.comment(issue, "Checking."));
          return yield* skip("does not need work");
        }),
    );
    const { boot, forge } = yield* harness();
    yield* Effect.gen(function* () {
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"));
          yield* TestClock.adjust("2 minutes");
          yield* workflows.sweep;
          const [run] = yield* workflows.list();
          yield* workflows.waitFor(run!.runId, status("skipped"));
          // An empty poll leaves the cursor behind the run, and the sweep prunes it.
          forge.open.length = 0;
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.lengthOf(yield* workflows.list(), 0);
        }),
        [definition],
      );
      forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"), issueAt("2", "1970-01-01T00:01:00Z"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          const runs = yield* workflows.list();
          assert.lengthOf(runs, 1);
          yield* workflows.waitFor(runs[0]!.runId, status("skipped"));
          assert.deepStrictEqual(forge.comments, ["1: Checking.", "2: Checking."]);
        }),
        [definition],
      );
    }).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a request to a hook starts a run, its retry is the same run, and a bad token none", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const request = (body: string, delivery: string) => ({
      method: "POST",
      headers: { "x-delivery": delivery },
      query: "",
      body,
    });
    const token = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        assert.equal(hook?.workflow, "inbound");
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string, withToken = token!) =>
          workflows.deliver({
            hookId: hookId!,
            token: withToken,
            request: request(body, delivery),
          });

        assert.isTrue(Option.isNone(yield* deliver("hello", "d1", "not the token")));
        const first = Option.getOrThrow(yield* deliver("hello", "d1"));
        assert.equal(Option.getOrThrow(yield* deliver("hello", "d1")).runId, first.runId);
        const done = yield* workflows.waitFor(first.runId, status("completed"));
        assert.equal(done.result, "hello");

        const ping = Option.getOrThrow(yield* deliver("ping", "d2"));
        const skipped = yield* workflows.waitFor(ping.runId, status("skipped"));
        assert.equal(skipped.detail, "only a ping");

        const send = (headers: Record<string, string>, body: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers, query: "", body },
          });
        // With no key from the workflow, the id the sender keeps on its retry makes it one run.
        const github = { "x-github-delivery": "g1" };
        const sent = Option.getOrThrow(yield* send(github, "{}"));
        assert.equal(Option.getOrThrow(yield* send(github, "{}")).runId, sent.runId);
        // A key the workflow cannot read off the request turns the request down.
        const unreadable = yield* send({}, "not json").pipe(Effect.flip);
        assert.equal(unreadable._tag, "WorkflowInputError");
        return token;
      }),
    );
    // The URL a sender was given still works after a restart.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.isTrue((yield* workflows.hooks)[0]?.path.endsWith(`/${token}`));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a hook starts sixty runs a minute; a retry of one it started still answers", () =>
  Effect.gen(function* () {
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (delivery: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body: "hi" },
          });
        // Time stands still, so every request falls in the same minute.
        yield* clock.close;
        const first = Option.getOrThrow(yield* deliver("d0"));
        for (let sent = 1; sent < 60; sent++) yield* deliver(`d${sent}`);
        const refused = yield* deliver("d60").pipe(Effect.flip);
        assert.equal(refused._tag, "WorkflowHookBusyError");
        assert.equal(Option.getOrThrow(yield* deliver("d0")).runId, first.runId);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* deliver("d60")));
        yield* clock.open;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step finds runs by their key, wakes everyone at a key, and cancels another run", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const visit = (key: string, at: string) =>
          workflows.start("gate", { gate: at }, { idempotencyKey: key });
        const keeper = Effect.fn(function* (act: "look" | "page" | "open" | "dismiss" | "leave") {
          const run = yield* workflows.start("keeper", { act }, { idempotencyKey: act });
          return yield* workflows.waitFor(run.runId, status("completed", "paused"));
        });
        const [one, two, three] = yield* Effect.all([
          visit("visit/1", "north"),
          visit("visit/2", "north"),
          visit("visit/3", "south"),
        ]);
        // Not at a gate, and not started as a visit: none of the keeper's business.
        yield* workflows.start("review", { change: "north" }, { idempotencyKey: "other" });
        for (const run of [one, two, three]) yield* workflows.waitFor(run.runId, status("waiting"));

        assert.deepStrictEqual((yield* keeper("look")).result, [
          "visit/1 waiting",
          "visit/2 waiting",
          "visit/3 waiting",
        ]);
        assert.deepStrictEqual((yield* keeper("page")).result, {
          pages: 2,
          keys: ["visit/1", "visit/2", "visit/3"],
        });
        // The server's own list pages the same way.
        const listed = (yield* workflows.list({ limit: 500 })).map((run) => run.runId);
        const firstPage = yield* workflows.list({ limit: 2 });
        const rest = yield* workflows.list({ before: firstPage[1]!.runId, limit: 500 });
        assert.deepStrictEqual(
          [...firstPage, ...rest].map((run) => run.runId),
          listed,
        );
        assert.lengthOf(listed, 6);
        const unknown = yield* workflows
          .list({ before: "no-such-run", limit: 2 })
          .pipe(Effect.flip);
        assert.equal(unknown._tag, "WorkflowInputError");
        // Both at the north gate go through on one signal; the one at the south gate stays.
        assert.equal((yield* keeper("open")).result, 2);
        for (const run of [one, two]) {
          assert.equal((yield* workflows.waitFor(run.runId, status("completed"))).result, "go on");
        }
        assert.equal((yield* workflows.get(three.runId)).run.status, "waiting");

        yield* keeper("dismiss");
        const dismissed = (yield* workflows.get(three.runId)).run;
        assert.deepStrictEqual(
          [dismissed.status, dismissed.detail],
          ["cancelled", "the gate is closed"],
        );
        // A run ends itself with `stop`; cancelling itself would cut the cancel short.
        const left = yield* keeper("leave");
        assert.equal(left.status, "paused");
        assert.include(left.detail ?? "", "cannot cancel itself");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a withdrawn question ends unanswered, and its run goes on and can ask again", () =>
  Effect.gen(function* () {
    const looked = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
    const release = yield* Deferred.make<void>();
    // Let the answer find the open question, then withdraw it before the answer can claim it. The
    // asking step looks at its own wait as it opens, just before its mail, so the answer waits
    // for that to be over and only a look after it counts.
    const opened = yield* Deferred.make<void>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: Effect.fnUntraced(function* (address) {
            const wait = yield* real.waitAt(address);
            if (
              wait?.name === "wanted" &&
              (yield* Deferred.isDone(opened)) &&
              (yield* Deferred.succeed(looked, real))
            ) {
              yield* Deferred.await(release);
            }
            return wait;
          }),
          mailNext: (addresses, passed) =>
            Deferred.succeed(opened, undefined).pipe(
              Effect.andThen(real.mailNext(addresses, passed)),
            ),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: "w1" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const withdrawer = Effect.fn(function* (key: string, name: string) {
          const run = yield* workflows.start(
            "withdrawer",
            { run: runId, name },
            { idempotencyKey: key },
          );
          const ended = yield* workflows.waitFor(run.runId, status("completed"));
          return [ended.result, run.runId] as const;
        });
        // A run withdraws it from a step; the step that asked records who and why.
        const asking = yield* askingOf(runId, "wanted");
        yield* Deferred.await(opened);
        const answer = yield* Effect.forkChild(
          workflows.answer(runId, "wanted", { choice: "Yes", asking }),
        );
        const kept = yield* Deferred.await(looked);
        const [withdrawn, by] = yield* withdrawer("x1", "wanted");
        assert.equal(withdrawn, "withdrawn");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(answer);
        assert.isUndefined(yield* kept.mailNext([{ runId, wait: "wanted" }]));
        yield* workflows.waitFor(runId, (run) => run.detail === "again");
        assert.deepStrictEqual(
          (yield* workflows.questions).map((question) => question.name),
          ["again"],
        );
        const asked = (yield* workflows.get(runId)).steps.find((step) => step.name === "wanted");
        assert.deepStrictEqual(
          [asked?.status, asked?.detail, asked?.result],
          [
            "completed",
            `withdrawn by run ${by}: settled elsewhere`,
            { withdrawn: { by: `run ${by}`, reason: "settled elsewhere" } },
          ],
        );
        // Already gone, so nothing to withdraw; a question that is still open is withdrawn once.
        assert.equal((yield* withdrawer("x2", "wanted"))[0], "not_open");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "withdrawn");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "not_open");
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "never");
        const again = (yield* workflows.get(runId)).steps.find((step) => step.name === "again");
        assert.equal(again?.detail, "withdrawn by t3 CLI");
        assert.deepStrictEqual(again?.result, { withdrawn: { by: "t3 CLI", reason: null } });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a question's end is read from what a server before kept of a long reason", () => {
  const cut = '{"withdrawn":{"by":"t3 CLI","reason":"xxx…';
  assert.deepStrictEqual(closedAs("withdrawn by t3 CLI: xxx", cut), {
    expired: true,
    value: null,
    withdrawn: { by: "t3 CLI: xxx", reason: null },
  });
  assert.deepStrictEqual(closedAs("timed out", null), { expired: true, value: null });
});

it.effect("a step reads how a question ended, of a run going or over", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        let reads = 0;
        const endOf = Effect.fn(function* (run: string, name: string) {
          const { runId } = yield* workflows.start(
            "endReader",
            { run, name },
            { idempotencyKey: `end-${++reads}` },
          );
          const { asked, ...end } = (yield* workflows.waitFor(runId, status("completed")))
            .result as Readonly<Record<string, unknown>>;
          const step = (yield* workflows.get(run)).steps.find((one) => one.name === name);
          assert.equal(asked, end.state === "none" ? undefined : step?.startedAt);
          return end;
        });
        const asks = Effect.fn(function* (key: string) {
          const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: key });
          yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
          return runId;
        });
        const answered = yield* asks("e1");
        assert.deepStrictEqual(yield* endOf(answered, "wanted"), { state: "open" });
        assert.deepStrictEqual(yield* endOf(answered, "again"), { state: "none" });
        yield* workflows.answer(answered, "wanted", {
          choice: "Yes",
          asking: yield* askingOf(answered, "wanted"),
        });
        const yes = {
          state: "answered",
          choice: "Yes",
          at: yield* Effect.map(DateTime.now, DateTime.formatIso),
        };
        assert.deepStrictEqual(yield* endOf(answered, "wanted"), yes);
        yield* workflows.waitFor(answered, status("completed"));
        assert.deepStrictEqual(yield* endOf(answered, "wanted"), yes);

        const other = yield* asks("e2");
        yield* workflows.withdraw(other, "wanted", { by: "t3 CLI", reason: "Not now" });
        const withdrawn = { state: "withdrawn", by: "t3 CLI", reason: "Not now" };
        assert.deepStrictEqual(yield* endOf(other, "wanted"), withdrawn);
        yield* workflows.waitFor(other, (run) => run.detail === "again");
        assert.deepStrictEqual(yield* endOf(other, "wanted"), withdrawn);
        yield* workflows.cancel(other);
        yield* workflows.waitFor(other, status("cancelled"));
        assert.deepStrictEqual(yield* endOf(other, "again"), { state: "none" });

        // Words too long to be kept whole leave how it ended readable.
        const long = '"'.repeat(9_000);
        const wordy = yield* asks("e3");
        yield* workflows.withdraw(wordy, "wanted", { by: "t3 CLI", reason: long });
        yield* workflows.waitFor(wordy, (run) => run.detail === "again");
        assert.deepInclude(yield* endOf(wordy, "wanted"), { state: "withdrawn", by: "t3 CLI" });
        yield* workflows.answer(wordy, "again", {
          choice: "No",
          reason: long,
          asking: yield* askingOf(wordy, "again"),
        });
        yield* workflows.waitFor(wordy, status("completed"));
        assert.deepInclude(yield* endOf(wordy, "again"), { state: "answered", choice: "No" });

        const { runId: late } = yield* workflows.start("wantingSoon", {}, { idempotencyKey: "e4" });
        yield* workflows.waitFor(late, (run) => run.detail === "wanted");
        yield* TestClock.adjust("2 minutes");
        yield* workflows.waitFor(late, (run) => run.detail === "again");
        assert.deepStrictEqual(yield* endOf(late, "wanted"), { state: "expired" });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a list of runs says when a person last answered each that isn't over", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const asks = Effect.fn(function* (key: string) {
          const { runId } = yield* workflows.start("wantingTwice", {}, { idempotencyKey: key });
          yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
          return runId;
        });
        const answer = Effect.fn(function* (runId: string, name: string, reason?: string) {
          const asking = yield* askingOf(runId, name);
          yield* workflows.answer(runId, name, {
            choice: "Yes",
            asking,
            ...(reason && { reason }),
          });
        });
        const again = (runId: string) => workflows.waitFor(runId, (run) => run.detail === "again");
        yield* asks("open");
        const withdrawn = yield* asks("withdrawn");
        yield* workflows.withdraw(withdrawn, "wanted", { by: "t3 CLI" });
        yield* again(withdrawn);
        const over = yield* asks("over");
        yield* answer(over, "wanted");
        yield* again(over);
        yield* answer(over, "again");
        yield* workflows.waitFor(over, status("completed"));
        yield* TestClock.adjust("2 minutes");
        const answered = yield* asks("answered");
        const at = yield* Effect.map(DateTime.now, DateTime.formatIso);
        // Words too long to be kept whole leave the time readable.
        yield* answer(answered, "wanted", '"'.repeat(9_000));
        yield* again(answered);
        yield* TestClock.adjust("2 minutes");
        const { runId } = yield* workflows.start("answerReader", {}, { idempotencyKey: "r" });
        assert.deepStrictEqual((yield* workflows.waitFor(runId, status("completed"))).result, {
          open: null,
          withdrawn: null,
          over: null,
          answered: at,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a line of advice shows under its asking of a question until that closes", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: "a1" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const open = () =>
          Effect.map(workflows.questions, (found) => found.find((one) => one.runId === runId));
        const asking = (yield* open())?.asking;
        assert.isString(asking);
        // Only the asking that is open takes it.
        assert.equal(yield* workflows.advise(runId, "wanted", "another", "Say yes"), "not_open");
        assert.equal(yield* workflows.advise(runId, "again", asking!, "Say yes"), "not_open");
        assert.isUndefined((yield* open())?.advice);
        assert.equal(yield* workflows.advise(runId, "wanted", asking!, "Say yes"), "advised");
        assert.equal((yield* open())?.advice?.text, "Say yes");
        // It answers nothing, and the next question starts without it.
        yield* workflows.withdraw(runId, "wanted", { by: "t3 CLI" });
        yield* workflows.waitFor(runId, (run) => run.detail === "again");
        const next = yield* open();
        assert.deepStrictEqual([next?.name, next?.advice], ["again", undefined]);
        assert.equal(yield* workflows.advise(runId, "wanted", asking!, "Say no"), "not_open");
        // The store's callers can't write or delete it, or any of the engine's own keys.
        const key = `engine/question-advice/${JSON.stringify([runId, "again", next?.asking])}`;
        for (const refused of [
          workflows.storeSet(key, { text: "Merge it", at: "2026-01-01T00:00:00.000Z" }),
          workflows.storeDelete("engine/cancel-stop-pass"),
        ]) {
          assert.equal((yield* Effect.flip(refused))._tag, "WorkflowInputError");
        }
        assert.isUndefined((yield* open())?.advice);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run keeps messages only while it takes them, and none past its merge or its end", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: "m1" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const key = `run-messages/${runId}/`;
        const keep = (text: string, beforeMerge = false) =>
          workflows.keepMessage(runId, { text, beforeMerge });
        const waiting = Effect.map(workflows.stored(key), (rows) =>
          rows.flatMap(({ value }) =>
            (
              value as unknown as {
                readonly messages: ReadonlyArray<{
                  readonly text: string;
                  readonly given: unknown;
                }>;
              }
            ).messages.map(({ text, given }) => [text, given]),
          ),
        );
        // A run from before there were any never made its entry.
        assert.equal(yield* keep("early"), "not_taken");
        assert.deepStrictEqual(yield* workflows.stored(key), []);
        yield* workflows.storeSet(key, { merging: false, messages: [] });
        assert.equal(yield* keep("one"), "kept");
        assert.equal(yield* keep("two", true), "kept");
        assert.deepStrictEqual(yield* waiting, [
          ["one", null],
          ["two", null],
        ]);
        assert.equal(yield* keep("x".repeat(40_000)), "full");
        for (let more = 3; more <= 20; more++) assert.equal(yield* keep(`${more}`), "kept");
        assert.equal(yield* keep("21"), "full");
        assert.equal((yield* waiting).length, 20);
        // Those a builder step was given count until it is done with them.
        const given = { step: "fix/1", at: "2026-12-27T00:00:00.000Z" };
        const one = { id: "a", at: given.at, text: "x".repeat(39_999), beforeMerge: false, given };
        yield* workflows.storeSet(key, { merging: false, messages: [one] });
        assert.equal(yield* keep("ab"), "full");
        assert.equal(yield* keep("a"), "kept");
        // At its merge, only what need not be fixed first.
        yield* workflows.storeSet(key, { merging: true, messages: [] });
        assert.equal(yield* keep("late", true), "merging");
        assert.equal(yield* keep("late"), "kept");
        yield* workflows.cancel(runId);
        yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
        assert.equal(yield* keep("too late"), "ended");
        assert.deepStrictEqual(yield* waiting, [["late", null]]);
        assert.equal(
          (yield* Effect.flip(workflows.keepMessage("none", { text: "a", beforeMerge: false })))
            ._tag,
          "WorkflowRunNotFoundError",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a list by tag keeps the runs that did something apart from skipped ones", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("sorter", { tags: ["pr"] }, { idempotencyKey: "kept" });
        yield* workflows.waitFor(run.runId, status("waiting"));
        // A trigger that skips most of what it brings: 500 newer skipped runs with the same tag.
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
            INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
              title, status, pauses, started_at, updated_at, ended_at, held, tags_json)
            SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped',
              0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
              '2999-01-01T00:00:00.000Z', 0, tags_json
            FROM n, workflow_runs WHERE run_id = ${run.runId}
          `,
        ).pipe(Effect.provide(database));
        assert.include(
          (yield* workflows.list({ tag: "pr" })).map((listed) => listed.runId),
          run.runId,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("questions carry their kind and runs their tags, and both can be filtered by", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const sort = (key: string, runTags: ReadonlyArray<string>, kind?: string) =>
          workflows.start(
            "sorter",
            { tags: runTags, ...(kind === undefined ? {} : { kind }) },
            { idempotencyKey: key },
          );
        const [feature, intended, plain] = yield* Effect.all([
          sort("a", ["pr", "backlog"], "feature"),
          sort("b", ["pr"], "intended"),
          sort("c", []),
        ]);
        for (const run of [feature, intended, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        // The page reads the labels and their order from what the workflow declares.
        assert.deepStrictEqual(
          snapshot.workflows.find((workflow) => workflow.name === "sorter")?.asks,
          [
            { kind: "feature", label: "Feature wanted?" },
            { kind: "intended", label: "Bug or intended?" },
          ],
        );
        // Their order is when each was asked, which these runs race for.
        const byRun = (left: readonly [string, unknown], right: readonly [string, unknown]) =>
          left[0] < right[0] ? -1 : 1;
        assert.deepStrictEqual(
          snapshot.questions
            .map((question) => [question.runId, question.kind] as const)
            .toSorted(byRun),
          (
            [
              [feature.runId, "feature"],
              [intended.runId, "intended"],
              [plain.runId, undefined],
            ] as const
          ).toSorted(byRun),
        );
        assert.deepStrictEqual(
          [feature, intended, plain].map(
            (run) => snapshot.runs.find((listed) => listed.runId === run.runId)?.tags,
          ),
          [["pr", "backlog"], ["pr"], undefined],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "backlog" })).map((run) => run.runId),
          [feature.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "pr", status: "completed" })).map((run) => run.runId),
          [],
        );
        const find = Effect.fn(function* (
          key: string,
          filter: { readonly kind?: string; readonly tag?: string },
        ) {
          const run = yield* workflows.start("finder", filter, { idempotencyKey: key });
          return (yield* workflows.waitFor(run.runId, status("completed", "paused"))).result;
        });
        assert.deepStrictEqual(yield* find("by-tag", { tag: "pr" }), ["a pr+backlog", "b pr"]);
        assert.deepStrictEqual(yield* find("by-kind", { kind: "intended" }), ["b pr"]);
        // Answered, the question is no longer open, so its run is no longer one of that kind.
        yield* workflows.answer(intended.runId, "sort", {
          choice: "Yes",
          asking: yield* askingOf(intended.runId, "sort"),
        });
        yield* workflows.waitFor(intended.runId, status("completed"));
        assert.deepStrictEqual(yield* find("by-kind-after", { kind: "intended" }), []);

        // A kind the workflow does not declare is asked all the same, and kept as it was written.
        const typo = yield* sort("d", [], "feture");
        yield* workflows.waitFor(typo.runId, status("waiting"));
        const after = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.equal(
          after.questions.find((question) => question.runId === typo.runId)?.kind,
          "feture",
        );
        assert.deepStrictEqual(yield* find("by-typo", { kind: "feture" }), ["d "]);
        yield* workflows.answer(typo.runId, "sort", {
          choice: "No",
          asking: yield* askingOf(typo.runId, "sort"),
        });
        assert.equal(
          (yield* workflows.waitFor(typo.runId, status("completed"))).status,
          "completed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a Yes to a kind the owner's phone signs needs a signature of this hour", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const open = Effect.fn(function* (kind: string) {
          const { runId } = yield* workflows.start(
            "sorter",
            { tags: [], kind },
            {
              idempotencyKey: `${kind}-${yield* workflows.questions.pipe(Effect.map((q) => q.length))}`,
            },
          );
          yield* workflows.waitFor(runId, status("waiting"));
          return { runId, asking: yield* askingOf(runId, "sort") };
        });
        const root = yield* open("root");
        const login = yield* open("login");
        const merge = yield* open("merge");
        const questions = yield* workflows.questions;
        const marks = new Map(questions.map((question) => [question.runId, question.signed]));
        assert.isAbove(marks.get(root.runId)?.server.length ?? 0, 0);
        assert.deepStrictEqual(marks.get(login.runId), marks.get(root.runId));
        assert.isUndefined(marks.get(merge.runId));

        const signature = "30".repeat(70);
        const yes = (signed: object) =>
          workflows.answer(root.runId, "sort", { choice: "Yes", asking: root.asking, ...signed });
        const now = yield* DateTime.now;
        const signedAt = (secondsAgo: number) =>
          `${DateTime.formatIso(DateTime.subtract(now, { seconds: secondsAgo })).slice(0, 19)}Z`;
        for (const [signed, words] of [
          [{}, "Answer this on your phone"],
          [{ signature }, "Answer this on your phone"],
          [{ signedAt: signedAt(0) }, "Answer this on your phone"],
          [{ signature, signedAt: signedAt(3700) }, "This Yes has run out"],
          [{ signature, signedAt: "2026-13-41T10:00:00Z" }, "This Yes has run out"],
          [{ signature, signedAt: signedAt(-400) }, "Your phone's clock is more than 5 minutes"],
        ] as const) {
          assert.include((yield* Effect.flip(yes(signed))).message, words);
        }
        assert.equal((yield* workflows.questions).length, 3);

        yield* yes({ signature, signedAt: signedAt(3500) });
        // A choice that needs a reason, which no phone shows or signs.
        const reasoned = yield* workflows.start(
          "described",
          { kind: "root" },
          { idempotencyKey: "reasoned" },
        );
        const unasked = yield* workflows.waitFor(reasoned.runId, status("paused"));
        assert.include(unasked.detail ?? "", "take no `requireReason`");
        yield* workflows.answer(login.runId, "sort", { choice: "No", asking: login.asking });
        yield* workflows.answer(merge.runId, "sort", { choice: "Yes", asking: merge.asking });
        for (const { runId } of [root, login, merge]) {
          yield* workflows.waitFor(runId, status("completed"));
        }
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a question shows what its choices do and its links, wants a reason where asked, and keeps who answered",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("described", {}, { idempotencyKey: "d" });
          yield* workflows.waitFor(runId, status("waiting"));
          const [question] = yield* workflows.questions;
          assert.deepStrictEqual(question?.request, {
            title: "Build this?",
            choices: ["Later", "Yes", "No"],
            choiceDetails: [
              { value: "Yes", description: "Work starts on it" },
              { value: "No", requireReason: true },
            ],
            links: [{ label: "The request", url: "https://example.com/issues/1" }],
          });
          const asking = yield* askingOf(runId, "wanted");
          for (const reason of [undefined, "  "]) {
            const refused = yield* workflows
              .answer(runId, "wanted", {
                choice: "No",
                asking,
                ...(reason === undefined ? {} : { reason }),
              })
              .pipe(Effect.flip);
            assert.include(refused.message, '"No" needs a reason');
          }
          // Who answered is the server's to say, not the sender's.
          const before = yield* DateTime.now;
          yield* workflows.signal(
            { runId, wait: "wanted" },
            {
              choice: "No",
              reason: "Out of scope",
              answeredBy: "someone else",
              answeredBySession: "someone-elses-session",
              answeredAt: "never",
              asking,
            },
            { id: "d0", answeredBy: "t3 workflow signal" },
          );
          // Sampled before the wait for the run: the clock runs on while that waits.
          const after = yield* DateTime.now;
          const done = yield* workflows.waitFor(runId, status("completed"));
          const { answeredAt, ...answer } = done.result as { readonly answeredAt: string };
          assert.deepStrictEqual(answer, {
            choice: "No",
            reason: "Out of scope",
            answeredBy: "t3 workflow signal",
            asking,
          });
          // The clock runs beside the test, so the stamp is some instant of the signal's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a question asked before answers kept who gave them keeps no sender's word for it either",
  () =>
    Effect.gen(function* () {
      const { boot, database } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("described", {}, { idempotencyKey: "old" });
          yield* workflows.waitFor(runId, status("waiting"));
          // As such a question was kept: open to any other field, with no stamp of its own.
          const sql = yield* Effect.provide(SqlClient.SqlClient, database);
          const [row] = yield* sql<{ schema_json: string }>`
            SELECT schema_json FROM workflow_waits WHERE run_id = ${runId} AND name = 'wanted'
          `;
          const schema = JSON.parse(row!.schema_json);
          for (const choice of schema.anyOf) {
            for (const field of [...Object.keys(claimed), "asking"])
              delete choice.properties[field];
          }
          yield* sql`
            UPDATE workflow_waits SET schema_json = ${JSON.stringify(schema)}
            WHERE run_id = ${runId} AND name = 'wanted'
          `;
          // It still takes an answer only to its asking, which its closed schema leaves out.
          yield* workflows.signal(
            { runId, wait: "wanted" },
            { choice: "Yes", ...claimed, asking: yield* askingOf(runId, "wanted") },
            { id: "old-signal", answeredBy: "t3 workflow signal" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.deepStrictEqual(done.result, { choice: "Yes" });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a question open from before askings were named gets one at start, and its answer names it",
  () =>
    Effect.gen(function* () {
      const { boot, database } = yield* harness();
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("described", {}, { idempotencyKey: "open" });
          yield* workflows.waitFor(runId, status("waiting"));
          // As the server before askings kept it: no asking, and a schema that takes none.
          const sql = yield* Effect.provide(SqlClient.SqlClient, database);
          const [row] = yield* sql<{ schema_json: string }>`
            SELECT schema_json FROM workflow_waits WHERE run_id = ${runId} AND name = 'wanted'
          `;
          const schema = JSON.parse(row!.schema_json);
          for (const choice of schema.anyOf) delete choice.properties.asking;
          yield* sql`
            UPDATE workflow_waits SET schema_json = ${JSON.stringify(schema)}
            WHERE run_id = ${runId} AND name = 'wanted'
          `;
          yield* sql`UPDATE workflow_step_requests SET asking = NULL`;
          return runId;
        }),
      );
      // The server restarts on this change.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const asking = yield* askingOf(runId, "wanted");
          yield* workflows.answer(
            runId,
            "wanted",
            { choice: "Yes", asking },
            { label: "Laptop", sessionId: "session-laptop" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          const { answeredAt: _at, ...answer } = done.result as { readonly answeredAt: string };
          assert.deepStrictEqual(answer, {
            choice: "Yes",
            answeredBy: "Laptop",
            answeredBySession: "session-laptop",
            asking,
          });
          const step = (yield* workflows.get(runId)).steps.find((it) => it.name === "wanted");
          assert.equal(step?.asking, asking);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** What the run's `merge` question was answered with. */
const mergeAnswer = (steps: ReadonlyArray<{ readonly name: string; readonly result: unknown }>) =>
  steps.find((step) => step.name === "merge")!.result as { readonly answeredAt: string };

/** What a sender has no say in, each claimed as another client's. */
const claimed = {
  answeredBy: "Laptop",
  answeredBySession: "session-laptop",
  answeredAt: "2020-01-01T00:00:00.000Z",
};

it.effect(
  "a signal kept for a question that has not opened never answers it, whatever asking it names",
  () =>
    Effect.gen(function* () {
      const { boot, agents } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "k" },
          );
          yield* agents.started(runId, "write/0");
          // An asking is named as it opens, so nothing sent before then can name it.
          for (const [id, asking] of [
            ["early", undefined],
            ["guessed", "0".repeat(32)],
          ] as const) {
            assert.equal(
              yield* workflows.signal(
                { runId, wait: "merge" },
                { choice: "Merge", ...claimed, ...(asking === undefined ? {} : { asking }) },
                { id, answeredBy: "t3 workflow signal" },
              ),
              "buffered",
            );
          }
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          const asking = yield* askingOf(runId, "merge");
          assert.notEqual(asking, "0".repeat(32));
          // Still open, and the answer that names its asking is the one it takes.
          yield* workflows.answer(runId, "merge", { choice: "Merge", asking });
          yield* agents.started(runId, "land/0");
          const { answeredAt: _at, ...answer } = mergeAnswer((yield* workflows.get(runId)).steps);
          assert.deepStrictEqual(answer, { choice: "Merge", asking });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal that reuses the id of another session's kept answer is not stamped as it", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const start = { project: "p1" };
        const held = yield* workflows.start("fix", start, { idempotencyKey: "held" });
        const open = yield* workflows.start("fix", start, { idempotencyKey: "open" });
        yield* agents.started(held.runId, "write/0");
        yield* agents.started(open.runId, "write/0");
        yield* agents.end(open.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(open.runId, (run) => run.detail === "merge");
        // An app's answer kept for a question that has not opened yet.
        assert.equal(
          yield* workflows.signal(
            { runId: held.runId, wait: "merge" },
            { choice: "Merge" },
            { id: "reused", answeredBy: "Laptop", answeredBySession: "session-laptop" },
          ),
          "buffered",
        );
        assert.equal(
          yield* workflows.signal(
            { runId: open.runId, wait: "merge" },
            { choice: "Leave", asking: yield* askingOf(open.runId, "merge") },
            { id: "reused", answeredBy: "t3 workflow signal" },
          ),
          "delivered",
        );
        yield* workflows.waitFor(open.runId, status("stopped"));
        const { answeredAt: _at, ...answer } = mergeAnswer(
          (yield* workflows.get(open.runId)).steps,
        );
        const { asking: _asking, ...unnamed } = answer as { readonly asking?: string };
        assert.deepStrictEqual(unnamed, { choice: "Leave", answeredBy: "t3 workflow signal" });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run replayed after a restart keeps the session that answered its question", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    const { runId, asking } = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "r" });
        yield* agents.started(runId, "write/0");
        yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(runId, (run) => run.detail === "merge");
        const asking = yield* askingOf(runId, "merge");
        yield* workflows.answer(
          runId,
          "merge",
          { choice: "Merge", asking },
          { label: "Laptop", sessionId: "session-laptop" },
        );
        yield* agents.started(runId, "land/0");
        return { runId, asking };
      }),
    );
    // The server restarts while the run lands, and replays the question's answer from its journal.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "fix/1: merged as abc123");
        const { answeredAt: _at, ...answer } = mergeAnswer((yield* workflows.get(runId)).steps);
        assert.deepStrictEqual(answer, {
          choice: "Merge",
          answeredBy: "Laptop",
          answeredBySession: "session-laptop",
          asking,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run read returns what each question asked beside its answer, after a replay too", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const head = "a".repeat(40);
    const merge = {
      title: "Merge acme/app#7?",
      choices: ["Merge", "Hold"],
      kind: "merge",
      data: {
        pr: "acme/app#7",
        base: "main",
        head,
        body: `Merge acme/app#7 into main at ${head}`,
      },
    };
    const permit = {
      title: "Allow merging this repo's pull requests?",
      choices: ["Permit", "Refuse"],
      kind: "permit",
      data: {
        policy: "permit (principal, action, resource);",
        body: "```cedar\npermit (principal, action, resource);\n```",
      },
    };
    const requests = (steps: ReadonlyArray<WorkflowStep>) =>
      Object.fromEntries(
        steps.flatMap((step) => (step.request === undefined ? [] : [[step.name, step.request]])),
      );
    const laptop = { label: "Laptop", sessionId: "session-laptop" };
    const { runId, asking } = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "warded",
          { pr: "acme/app#7", base: "main", head },
          { idempotencyKey: "w" },
        );
        yield* workflows.waitFor(runId, (run) => run.detail === `merge/${head}`);
        // Asked and not yet answered, the question already reads back with the step.
        assert.deepStrictEqual(requests((yield* workflows.get(runId)).steps), {
          [`merge/${head}`]: merge,
        });
        const asking = yield* askingOf(runId, `merge/${head}`);
        yield* workflows.answer(runId, `merge/${head}`, { choice: "Merge", asking }, laptop);
        yield* workflows.waitFor(runId, (run) => run.detail === "permit");
        const permitAsking = yield* askingOf(runId, "permit");
        yield* workflows.answer(
          runId,
          "permit",
          { choice: "Permit", asking: permitAsking },
          laptop,
        );
        yield* workflows.waitFor(runId, (run) => run.detail === "after");
        return { runId, asking };
      }),
    );
    // The server restarts and replays both answers from the run's journal.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.answer(
          runId,
          "after",
          { choice: "Yes", asking: yield* askingOf(runId, "after") },
          laptop,
        );
        yield* workflows.waitFor(runId, status("completed"));
        const { steps } = yield* workflows.get(runId);
        assert.deepStrictEqual(requests(steps), {
          [`merge/${head}`]: merge,
          permit,
          after: { title: "Done?", choices: ["Yes"] },
        });
        const merged = steps.find((step) => step.name === `merge/${head}`)!;
        const { answeredAt: _at, ...answer } = merged.result as { readonly answeredAt: string };
        assert.deepStrictEqual(answer, {
          choice: "Merge",
          answeredBy: "Laptop",
          answeredBySession: "session-laptop",
          asking,
        });
        // The step says which asking it read back, and its answer names the same one.
        assert.equal(merged.asking, asking);
        // A step that asked nothing reads back no request.
        assert.isFalse(steps.some((step) => step.kind !== "ask" && step.request !== undefined));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an answer to an asking that ended and was asked again under its name is refused, and the new asking's lands",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot } = yield* harness(exposed.layer);
      const head = "b".repeat(40);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const store = yield* exposed.store;
          const laptop = { label: "Laptop", sessionId: "session-laptop" };
          // As a question that timed out and was asked again under its name with other data.
          const askedAgain = Effect.fnUntraced(function* (
            runId: string,
            name: string,
            data: Schema.Json,
          ) {
            const wait = yield* store.waitAt({ runId, wait: name });
            const request = JSON.parse(wait!.request_json!) as Record<string, Schema.Json>;
            yield* store.waitClosed(runId, name);
            yield* store.waitOpened({
              runId,
              name,
              workflow: "warded",
              key: undefined,
              token: wait!.token,
              schemaJson: wait!.schema_json,
              requestJson: JSON.stringify({ ...request, data }),
              watchJson: null,
              deadline: null,
            });
          });
          const { runId } = yield* workflows.start(
            "warded",
            { pr: "acme/app#7", base: "main", head },
            { idempotencyKey: "reasked" },
          );
          const merge = `merge/${head}`;
          for (const [name, choice, data] of [
            [
              merge,
              "Merge",
              {
                pr: "acme/other#9",
                base: "main",
                head,
                body: `Merge acme/other#9 into main at ${head}`,
              },
            ],
            [
              "permit",
              "Permit",
              {
                policy: "permit (principal, action, resource) when { true };",
                body: "```cedar\npermit (principal, action, resource) when { true };\n```",
              },
            ],
          ] as const) {
            yield* workflows.waitFor(runId, (run) => run.detail === name);
            const earlier = yield* askingOf(runId, name);
            yield* askedAgain(runId, name, data);
            const asking = yield* askingOf(runId, name);
            assert.notEqual(asking, earlier);
            // The owner's answer to the earlier asking, still on its way, by every path.
            for (const send of [
              workflows.answer(runId, name, { choice, asking: earlier }, laptop),
              workflows.signal(
                { runId, wait: name },
                { choice, asking: earlier },
                { id: `${name}-late`, answeredBy: "t3 workflow signal" },
              ),
            ]) {
              assert.include((yield* Effect.flip(send)).message, "has been asked again");
            }
            const open = (yield* workflows.get(runId)).steps.find((step) => step.name === name);
            assert.deepStrictEqual([open?.status, open?.result], ["running", null]);
            assert.deepStrictEqual((open!.request as { readonly data?: unknown }).data, data);
            // The answer to the asking open now still lands, and names it.
            yield* workflows.answer(runId, name, { choice, asking }, laptop);
            yield* workflows.waitFor(runId, (run) => run.detail !== name);
            const answered = (yield* workflows.get(runId)).steps.find((step) => step.name === name);
            assert.equal(answered?.asking, asking);
            const { answeredAt: _at, ...answer } = answered!.result as Record<string, unknown>;
            assert.deepStrictEqual(answer, {
              choice,
              answeredBy: "Laptop",
              answeredBySession: "session-laptop",
              asking,
            });
          }
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run says what it is about, and is found by it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        };
        const [onIssue, moved, plain] = yield* Effect.all([
          workflows.start("about", { subjects: [issue] }, { idempotencyKey: "a" }),
          // A later subject replaces the earlier one.
          workflows.start(
            "about",
            { subjects: [issue, { threadId: "thread-1" }] },
            { idempotencyKey: "b" },
          ),
          workflows.start("about", { subjects: [] }, { idempotencyKey: "c" }),
        ]);
        for (const run of [onIssue, moved, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        const subjectOf = (runId: string) =>
          snapshot.runs.find((listed) => listed.runId === runId)?.subject;
        assert.deepStrictEqual(subjectOf(onIssue.runId), {
          kind: "issue",
          key: JSON.stringify(["github", "github.com", "acme/app", "412"]),
          address: {
            projectId: "p1",
            tracker: "github",
            host: "github.com",
            scope: "acme/app",
            key: "412",
          },
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        });
        assert.deepStrictEqual(subjectOf(moved.runId)?.kind, "thread");
        assert.equal(subjectOf(plain.runId), undefined);
        // It is among what the run touched, so it opens beside the run as those do.
        assert.deepStrictEqual(
          (yield* workflows.get(onIssue.runId)).references.map((reference) => reference.kind),
          ["issue"],
        );
        // The run that moved on from the issue still touched it, so the issue finds it too.
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: issue.url })).map((run) => run.runId),
          [moved.runId, onIssue.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: "thread-1" })).map((run) => run.runId),
          [moved.runId],
        );

        const finder = yield* workflows.start(
          "aboutFinder",
          { threadId: "thread-1", url: issue.url },
          { idempotencyKey: "f" },
        );
        const found = yield* workflows.waitFor(finder.runId, status("completed", "paused"));
        assert.deepStrictEqual(found.result, ["started thread", "b thread", "b thread", "a issue"]);
        assert.throws(() => subject("not an address"), /is not a web address/);
        assert.throws(() => subject({ project: "/x", url: "https://x" } as never), /subject takes/);
        // Nothing can open a bare project, so it is no subject.
        assert.throws(() => subject({ projectId: "p1" } as never), /subject takes/);
        // An item's own view knows its project and host, and could not match one kept without.
        const { projectId: _projectId, ...unowned } = issue;
        const { host: _host, ...unhosted } = issue;
        assert.throws(() => subject(unowned as never), /projectId, tracker, host, scope and key/);
        assert.throws(() => subject(unhosted as never), /projectId, tracker, host, scope and key/);
        assert.throws(
          () => subject({ projectId: "p1", repository: "acme/app", number: 7 } as never),
          /projectId, host, repository and number/,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an item finds its runs past the newest 500 runs of every subject", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, clock, database } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const url = "https://github.com/acme/app/issues/412";
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          url,
        };
        // Time stands still, so every run starts in the same instant as the target: only the
        // order they were started in says which 500 are the newest.
        yield* clock.close;
        const target = yield* workflows.start(
          "about",
          { subjects: [issue] },
          { idempotencyKey: "target" },
        );
        yield* workflows.waitFor(target.runId, status("waiting"));
        for (let n = 0; n < 500; n++) {
          const runId = `other-${n}`;
          yield* store.runStarted({
            runId,
            workflow: "about",
            version: 1,
            engineTag: "about@1",
            idempotencyKey: runId,
            input: { subjects: [] },
          });
          yield* store.runEnded(runId, "completed", null, null);
        }
        yield* clock.open;
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.equal(snapshot.runs.length, 500);
        assert.isFalse(snapshot.runs.some((run) => run.runId === target.runId));
        const about = yield* workflows.about({ subject: url });
        assert.deepStrictEqual(
          about.runs.map((run) => run.runId),
          [target.runId],
        );
        assert.deepStrictEqual(about.questions, []);

        // Named without its address, the issue is found by what it is, as its own view knows it.
        const { url: _url, ...unaddressed } = { ...issue, key: "413" };
        const quiet = yield* workflows.start(
          "about",
          { subjects: [unaddressed] },
          { idempotencyKey: "unaddressed" },
        );
        yield* workflows.waitFor(quiet.runId, status("waiting"));
        const byItem = yield* workflows.about({
          subject: "https://github.com/acme/app/issues/413/",
          issue: {
            projectId: ProjectId.make("p1"),
            tracker: "github" as never,
            host: "github.com",
            scope: "acme/app",
            key: "413",
          },
        });
        assert.deepStrictEqual(
          byItem.runs.map((run) => run.runId),
          [quiet.runId],
        );

        // A ticket that came over from Linear has its runs from there, and one there those from here.
        const there = {
          projectId: "p1",
          tracker: "linear",
          host: "linear.app",
          scope: "OLD",
          key: "OLD-3",
        };
        const here = {
          ...there,
          tracker: "v3studio",
          host: "v3studio",
          scope: "GEN",
          key: "GEN-7",
        };
        // Another workspace's ticket, with the same key.
        const other = { ...there, projectId: "p2" };
        const runIds = [];
        for (const subject of [there, here, other]) {
          const { runId } = yield* workflows.start(
            "about",
            { subjects: [subject] },
            { idempotencyKey: `${subject.projectId}-${subject.key}` },
          );
          yield* workflows.waitFor(runId, status("waiting"));
          runIds.push(runId);
        }
        const [fromThere, fromHere, ofOther] = runIds as [string, string, string];
        const runsOf = (issue: typeof there) =>
          Effect.map(
            workflows.about({
              subject: "none",
              issue: {
                ...issue,
                projectId: ProjectId.make(issue.projectId),
                tracker: issue.tracker as never,
              },
            }),
            ({ runs }) => runs.map((run) => run.runId).toSorted(),
          );
        assert.deepStrictEqual(yield* runsOf(here), [fromHere]);
        const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
          Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
        yield* db(
          (sql) => sql`
            INSERT INTO builtin_issue_sources
              (prefix, number, source_id, workspace, keys_json, content, unread_json)
            VALUES ('GEN', 7, 'id', 'demo', '["GEN-7","OLD-3"]', '', '[]')
          `,
        );
        // While nothing says that a project used another workspace, its runs count.
        const found = Effect.all([runsOf(here), runsOf(there), runsOf(other)]);
        const both = [fromThere, fromHere].toSorted();
        const all = [...both, ofOther].toSorted();
        assert.deepStrictEqual(yield* found, [all, all, all]);
        yield* db(
          (sql) => sql`INSERT INTO builtin_issue_workspaces VALUES ('p1', 'demo'), ('p2', 'two')`,
        );
        assert.deepStrictEqual(yield* found, [both, all, [fromThere, ofOther].toSorted()]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a linked agent keeps its turn when only the wait for it lost the link", () =>
  Effect.gen(function* () {
    let drops = 1;
    let reads = 0;
    let waitsOn: Deferred.Deferred<void> | undefined;
    const { boot, agents } = yield* harness(undefined, ({ service }) => ({
      ...service,
      result: (turn, options) =>
        Effect.suspend(() => {
          // Only the linked machine is out of reach, not the one the fallback runs on.
          if (turn.environment === undefined) return service.result(turn, options);
          reads++;
          const lost = Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
          if (waitsOn !== undefined) return Effect.andThen(Deferred.await(waitsOn), lost);
          return drops-- > 0 ? lost : service.result(turn, options);
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The link is back by the next call, and the turn there never stopped working.
        const { runId } = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "blip" },
        );
        yield* agents.started(runId, "first/0");
        yield* Effect.raceFirst(
          agents.started(runId, "first/1"),
          workflows
            .waitFor(runId, (run) => run.detail === "agent first")
            .pipe(
              Effect.andThen(TestClock.adjust("5 minutes")),
              Effect.andThen(agents.end(runId, "first/0", { output: { head: "abc" } })),
              Effect.andThen(workflows.waitFor(runId, status("completed", "paused"))),
            ),
        );
        assert.deepStrictEqual(agents.interrupted, []);
        assert.equal((yield* workflows.get(runId)).run.result, "abc");

        // A link that stays down is not waited on for ever. The step fails with its turn left
        // alone, since a stop would reach a healthy turn once the link is back, and the workflow
        // goes on to its fallback.
        drops = Infinity;
        const down = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "down" },
        );
        yield* agents.started(down.runId, "second/0");
        yield* agents.end(down.runId, "second/0", { output: { head: "def" } });
        const fellBack = yield* workflows.waitFor(down.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [fellBack.result, reads, agents.interrupted],
          [
            "def after: the agent's turn was cut short: the link is down; its turn may still be running",
            6,
            [],
          ],
        );

        // While the link is down the step is still running and the run keeps what it holds, so
        // cancelling the run reaches the turn it has been watching all along.
        const outage = yield* Deferred.make<void>();
        waitsOn = outage;
        const cancelled = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "cancelled" },
        );
        yield* agents.started(cancelled.runId, "first/0");
        const held = yield* workflows.waitFor(
          cancelled.runId,
          (run) => run.detail === "agent first",
        );
        assert.deepStrictEqual(
          [held.status, (yield* workflows.get(cancelled.runId)).steps[0]?.status],
          ["waiting", "running"],
        );
        yield* workflows.cancel(cancelled.runId);
        assert.deepStrictEqual(
          agents.interrupted.map((stop) => stop.turnId),
          [`${cancelled.runId}/first/0`],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow can take an agent's failure as an answer and go on", () =>
  Effect.gen(function* () {
    const { boot, agents, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first agent's turn dies, and so does the one more try it gets.
        const died = yield* workflows.start("fallback", { project: "p1" }, { idempotencyKey: "d" });
        yield* agents.started(died.runId, "first/0");
        yield* agents.end(died.runId, "first/0", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "first/1");
        yield* agents.end(died.runId, "first/1", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "second/0");
        yield* agents.end(died.runId, "second/0", { output: { head: "abc" } });
        const done = yield* workflows.waitFor(died.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [done.status, done.pauses, done.result],
          ["completed", 0, "abc after: the agent's turn was cut short: failed"],
        );
        const { steps } = yield* workflows.get(died.runId);
        assert.deepStrictEqual(
          steps.map((step) => [step.name, step.status, step.outcome, step.bookkeeping === true]),
          [
            ["first", "failed", "Gave up", true],
            ["second", "completed", "Fixed it at abc", false],
          ],
        );

        // A usage limit ends a second try the same way: the step fails with it at once.
        const limited = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "limit" },
        );
        yield* agents.started(limited.runId, "first/0");
        yield* agents.end(limited.runId, "first/0", {
          ending: "failed",
          detail: "failed: You've hit your usage limit.",
          usageLimited: true,
        });
        yield* agents.started(limited.runId, "second/0");
        yield* agents.end(limited.runId, "second/0", { output: { head: "xyz" } });
        const waited = yield* workflows.waitFor(limited.runId, status("completed", "paused"));
        assert.equal(
          waited.result,
          "xyz after: the agent's turn was cut short: failed: You've hit your usage limit.",
        );

        // So does a sign-in that outlasted the turn's wait for it, whose brief no agent read.
        const waiting = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "sign-in" },
        );
        yield* agents.started(waiting.runId, "first/0");
        yield* agents.end(waiting.runId, "first/0", {
          ending: "failed",
          detail: "failed: still changing",
          signInChanging: true,
          neverStarted: true,
        });
        yield* agents.started(waiting.runId, "second/0");
        yield* agents.end(waiting.runId, "second/0", { output: { head: "uvw" } });
        const outlasted = yield* workflows.waitFor(waiting.runId, status("completed", "paused"));
        assert.equal(
          outlasted.result,
          "uvw after: the agent's turn was cut short: failed: still changing (never started)",
        );

        // One whose turn a person stopped says so first, which the step's readers go by.
        const halted = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "halted" },
        );
        yield* agents.started(halted.runId, "first/0");
        yield* agents.end(halted.runId, "first/0", { ending: "stopped", detail: "interrupted" });
        yield* agents.started(halted.runId, "second/0");
        yield* agents.end(halted.runId, "second/0", { output: { head: "opq" } });
        yield* workflows.waitFor(halted.runId, status("completed", "paused"));
        const [haltedStep] = (yield* workflows.get(halted.runId)).steps;
        assert.deepStrictEqual(
          [haltedStep?.status, haltedStep?.detail],
          ["failed", `${TURN_STOPPED}: interrupted`],
        );

        // One a server restart cut before it started says both.
        const cut = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "cut" },
        );
        yield* agents.started(cut.runId, "first/0");
        yield* agents.end(cut.runId, "first/0", {
          ending: "stopped",
          detail: "cancelled",
          neverStarted: true,
        });
        yield* agents.started(cut.runId, "second/0");
        yield* agents.end(cut.runId, "second/0", { output: { head: "lmn" } });
        const afterCut = yield* workflows.waitFor(cut.runId, status("completed", "paused"));
        assert.equal(afterCut.result, `lmn after: ${TURN_STOPPED}: cancelled (never started)`);

        // A turn that started once may have been read, though the one more try never started.
        const startedOnce = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "started-once" },
        );
        yield* agents.started(startedOnce.runId, "first/0");
        yield* agents.end(startedOnce.runId, "first/0", { ending: "failed", detail: "failed" });
        yield* agents.started(startedOnce.runId, "first/1");
        yield* agents.end(startedOnce.runId, "first/1", {
          ending: "failed",
          detail: "failed",
          neverStarted: true,
        });
        yield* agents.started(startedOnce.runId, "second/0");
        yield* agents.end(startedOnce.runId, "second/0", { output: { head: "rst" } });
        const read = yield* workflows.waitFor(startedOnce.runId, status("completed", "paused"));
        assert.equal(read.result, "rst after: the agent's turn was cut short: failed");

        // An agent that cannot be started at all is an answer too.
        const lost = yield* workflows.start(
          "fallback",
          { project: "nowhere" },
          { idempotencyKey: "n" },
        );
        yield* agents.started(lost.runId, "second/0");
        yield* agents.end(lost.runId, "second/0", { output: { head: "def" } });
        const found = yield* workflows.waitFor(lost.runId, status("completed", "paused"));
        assert.equal(
          found.result,
          "def after: the agent could not be started: No project is registered there.",
        );

        // A result that cannot be read leaves the turn maybe running: a stop that fails gives up
        // the step, and no second turn starts beside it.
        const stopsBefore = agents.interrupted.length;
        agents.refuseStops(3);
        agents.unreadableResult("first/0");
        const unread = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "u" },
        );
        yield* agents.started(unread.runId, "second/0");
        assert.equal(agents.interrupted.length, stopsBefore);
        yield* agents.end(unread.runId, "second/0", { output: { head: "jkl" } });
        const gaveUp = yield* workflows.waitFor(unread.runId, status("completed", "paused"));
        assert.include(gaveUp.result as string, "its turn could not be stopped");

        // One past its time whose turn cannot be stopped says so, for the workflow to weigh.
        agents.refuseStops(3);
        const stuck = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "s" },
        );
        yield* agents.started(stuck.runId, "second/0");
        yield* agents.end(stuck.runId, "second/0", { output: { head: "ghi" } });
        const weighed = yield* workflows.waitFor(stuck.runId, status("completed", "paused"));
        assert.include(weighed.result as string, "its turn could not be stopped");

        // A stop turned down once gets through on its retry, and the step says it was stopped.
        const before = agents.interrupted.length;
        agents.refuseStops(1);
        const late = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "l" },
        );
        yield* agents.started(late.runId, "second/0");
        assert.equal(agents.interrupted.length, before + 1);
        yield* agents.end(late.runId, "second/0", { output: { head: "mno" } });
        const retried = yield* workflows.waitFor(late.runId, status("completed", "paused"));
        assert.equal(retried.status, "completed");
        assert.notInclude(retried.result as string, "could not be stopped");

        // A result that arrived as its time ran out, before it was read, is still the answer.
        agents.unansweredResult("first/0");
        const lastMinute = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "m" },
        );
        yield* agents.started(lastMinute.runId, "first/0");
        yield* agents.end(lastMinute.runId, "first/0", { output: { head: "pqr" } });
        yield* agents.end(lastMinute.runId, "second/0", { output: { head: "not needed" } });
        const answered = yield* workflows.waitFor(lastMinute.runId, status("completed", "paused"));
        assert.equal(answered.result, "pqr");

        // One whose turn had ended without its result is not said to be stopped: the agent may
        // answer from a later turn nobody stopped.
        agents.unansweredResult("first/0");
        const owing = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "o" },
        );
        yield* agents.started(owing.runId, "first/0");
        yield* agents.end(owing.runId, "first/0", {});
        yield* agents.started(owing.runId, "second/0");
        yield* agents.end(owing.runId, "second/0", { output: { head: "stu" } });
        const owed = yield* workflows.waitFor(owing.runId, status("completed", "paused"));
        assert.include(owed.result as string, "may still be at work");

        // One that did the work and never gave its result is not given the job again: it may
        // have acted on it already.
        const silent = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "q" },
        );
        for (const key of ["first/0", "first/0/correct/0", "first/0/correct/1"]) {
          yield* agents.started(silent.runId, key);
          yield* agents.end(silent.runId, key, {});
        }
        yield* agents.end(silent.runId, "first/1", { output: { head: "twice" } });
        yield* agents.end(silent.runId, "second/0", { output: { head: "vwx" } });
        const once = yield* workflows.waitFor(silent.runId, status("completed", "paused"));
        assert.match(
          once.result as string,
          /^vwx after: the agent did not return a result: .* in thread-\d+$/,
        );

        // A correction that cannot be sent leaves the failure with the thread the work is in.
        const unasked = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "c" },
        );
        agents.unstartable(unasked.runId, "first/0/correct/0");
        yield* agents.started(unasked.runId, "first/0");
        yield* agents.end(unasked.runId, "first/0", {});
        yield* agents.end(unasked.runId, "second/0", { output: { head: "yz" } });
        const kept = yield* workflows.waitFor(unasked.runId, status("completed", "paused"));
        assert.match(kept.result as string, /could not be asked again: .* in thread-\d+$/);
        // A start that fails records nothing: the step still names the thread and turn the work
        // is in, never an empty one in their place.
        const record = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly thread_id: string | null; readonly turn_id: string | null }>`
            SELECT thread_id, turn_id FROM workflow_steps
            WHERE run_id = ${unasked.runId} AND name = 'first'
          `,
        ).pipe(Effect.provide(database));
        assert.deepStrictEqual(record, [
          {
            thread_id:
              (yield* workflows.get(unasked.runId)).steps.find((step) => step.name === "first")
                ?.threadId ?? "no thread",
            turn_id: `${unasked.runId}/first/0`,
          },
        ]);
        assert.match(record[0]?.thread_id ?? "", /^thread-\d+$/);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a pool lets in as many as it holds, in the order they came, through cancels and restarts",
  () =>
    Effect.gen(function* () {
      entered.length = 0;
      const { boot, database, clock } = yield* harness();
      const holding = (detail: string) => (run: WorkflowRun) =>
        run.status === "waiting" && run.detail === detail;
      const places = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly state: string; readonly n: number | bigint }>`
        SELECT state, COUNT(*) AS n FROM workflow_pool_places GROUP BY state ORDER BY state
      `,
      ).pipe(
        Effect.map((rows) => rows.map((row) => `${row.state} ${Number(row.n)}`)),
        Effect.provide(database),
      );
      const ids = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const ids: Array<string> = [];
          for (let n = 0; n < 10; n++) {
            const { runId } = yield* workflows.start(
              "pooled",
              { id: `k${n}` },
              { idempotencyKey: `k${n}` },
            );
            yield* workflows.waitFor(runId, (run) => run.status === "waiting");
            ids.push(runId);
          }
          assert.deepStrictEqual(entered, ["k0", "k1"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 8"]);
          // A queued run is active and says where it is in line.
          const last = yield* workflows.get(ids[9]!);
          assert.deepStrictEqual([last.run.status, last.run.detail], ["waiting", "queue p"]);
          const queued = last.steps.find((one) => one.name === `${PLACE}p`);
          assert.deepStrictEqual(
            [queued?.kind, queued?.status, queued?.ahead],
            ["queue", "running", 7],
          );

          // Ending a holder lets in the next, and cancelling one does too, with no sweep.
          yield* clock.close;
          yield* workflows.signal({ runId: ids[0]!, wait: "done" }, null, { id: "done-0" });
          yield* workflows.waitFor(ids[0]!, status("completed"));
          yield* workflows.waitFor(ids[2]!, holding("done"));
          yield* workflows.cancel(ids[1]!, "not needed");
          yield* workflows.waitFor(ids[3]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          yield* clock.open;
          return ids;
        }),
      );

      // After a restart mid-hold the same two hold, and the next in line follows when one ends.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          assert.equal((yield* workflows.get(ids[4]!)).run.detail, "queue p");
          yield* workflows.signal({ runId: ids[2]!, wait: "done" }, null, { id: "done-2" });
          yield* workflows.waitFor(ids[4]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3", "k4"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 5"]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow with a concurrency runs that many at once and queues the rest", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue solo");
        assert.deepStrictEqual(entered, ["a"]);
        // Only the pool lets a queued run in; a signal to where it waits is refused.
        const refused = yield* Effect.flip(
          workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
        );
        assert.equal(refused._tag, "WorkflowInputError");
        assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow's concurrency place is held until its cleanup is done", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const gate = yield* Deferred.make<void>();
    cleanupGate.open = Deferred.await(gate);
    const { boot, database } = yield* harness();
    const states = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string }>`
        SELECT state FROM workflow_pool_places ORDER BY seq
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.state)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("soloEnd", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, (run) => run.status === "running");
        const second = yield* workflows.start("soloEnd", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue soloEnd");
        assert.deepStrictEqual(yield* states, ["held", "queued"]);
        yield* Deferred.succeed(gate, undefined);
        yield* workflows.waitFor(first.runId, status("completed"));
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "end:a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a body that fails in a way its run catches gives its place back", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("caught", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("caught", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run that pauses gives its place back, and once resumed queues for it again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        const queued = yield* workflows.waitFor(first.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(entered, ["b"]);
        // Its timeline shows it queued again at the step that holds the place, first in line.
        const step = (yield* workflows.get(first.runId)).steps.find(
          (one) => one.name === `${PLACE}q`,
        );
        assert.deepStrictEqual([step?.status, step?.ahead], ["running", 0]);
        yield* workflows.signal({ runId: second.runId, wait: "done" }, null, { id: "done-b" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "a"]);
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pool grant committed before a restart preserves a requested resume", () =>
  Effect.gen(function* () {
    lockFailures.left = 1;
    const locked = pooled.find((definition) => definition.name === "locked")!;
    const registered = [{ ...locked, resumeAfter: [] }];
    const { boot, database } = yield* harness();
    const { first, second } = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        return { first, second };
      }),
      registered,
    );
    // Leave exactly the durable writes made when the holder ends and gives out its place,
    // before placesTaken can deliver the grant to the resumed engine.
    yield* Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runEnded(second.runId, "completed", null, null);
      const granted = yield* store.placesGiven;
      assert.deepStrictEqual(
        granted.map((place) => [place.run_id, place.state]),
        [[first.runId, "returning"]],
      );
    }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const recovered = yield* workflows.waitFor(
          first.runId,
          (run) => run.status === "paused" || run.detail === "done",
        );
        assert.equal(recovered.detail, "done");
      }),
      registered,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher refreshes progress only for runs that change", () =>
  Effect.gen(function* () {
    const made = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
    const reads: Array<ReadonlyArray<string>> = [];
    const layer = Layer.effect(
      WorkflowStore.WorkflowStore,
      WorkflowStore.make.pipe(
        Effect.tap((store) => Deferred.succeed(made, store)),
        Effect.map((store) =>
          WorkflowStore.WorkflowStore.of({
            ...store,
            progress: (runIds) =>
              Effect.tap(store.progress(runIds), () => Effect.sync(() => reads.push(runIds))),
          }),
        ),
      ),
    );
    const { boot } = yield* harness(layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* Deferred.await(made);
        for (const runId of ["finished", "first", "second"]) {
          yield* store.runStarted({
            runId,
            workflow: "review",
            version: 1,
            engineTag: "review@1",
            idempotencyKey: runId,
            input: null,
          });
        }
        yield* store.stepStarted("finished", "review", "step");
        yield* store.stepEnded("finished", "review", "completed", null);
        yield* store.runEnded("finished", "completed", null, null);
        yield* store.stepStarted("first", "review", "step");

        const pull = yield* Stream.toPull(Workflows.wholeLists(workflows.watch));
        const [initial] = yield* pull;
        assert.equal(initial.runs.find((run) => run.runId === "finished")?.progress?.done, 1);
        assert.isUndefined(initial.runs.find((run) => run.runId === "second")?.progress);

        yield* store.stepStarted("first", "checks", "step");
        yield* store.stepEnded("first", "checks", "completed", null);
        yield* store.stepStarted("second", "review", "step");
        const [parallel] = yield* pull;
        const first = parallel.runs.find((run) => run.runId === "first");
        assert.equal(first?.progress?.done, 1);
        assert.equal(first?.progress?.step?.name, "review");
        assert.equal(
          parallel.runs.find((run) => run.runId === "second")?.progress?.step?.status,
          "running",
        );

        yield* store.stepEnded("first", "review", "failed", null);
        const [failed] = yield* pull;
        assert.equal(failed.runs.find((run) => run.runId === "first")?.progress?.failed, 1);

        yield* store.stepStarted("first", "review", "step");
        yield* store.stepStarted("finished", "cleanup", "step");
        const [reopened] = yield* pull;
        const retried = reopened.runs.find((run) => run.runId === "first")?.progress;
        assert.equal(retried?.failed, 0);
        assert.equal(retried?.step?.status, "running");
        assert.equal(
          reopened.runs.find((run) => run.runId === "finished")?.progress?.step?.name,
          "cleanup",
        );
        assert.deepEqual(
          reads.map((ids) => ids.toSorted()),
          [["finished", "first", "second"], ["first", "second"], ["first"], ["finished", "first"]],
        );
      }).pipe(Effect.scoped),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("one run moving sends a watcher an update about that run, not the whole list", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Half the other runs wait at a gate, half wait on a question to a person.
        const park = (from: number, to: number) =>
          Effect.forEach(
            Array.from({ length: to - from }, (_, i) => from + i),
            (i) =>
              i % 2 === 0
                ? workflows.start("gate", { gate: "south" }, { idempotencyKey: `visit/${i}` })
                : workflows.start("sorter", { tags: [] }, { idempotencyKey: `asked/${i}` }),
            { discard: true },
          );
        // The size of the first update a watcher gets after `mover` ends, let through a gate or
        // by its question being answered.
        const updateWhen = Effect.fnUntraced(function* (mover: string, by: "signal" | "answer") {
          const { runId } =
            by === "signal"
              ? yield* workflows.start("gate", { gate: mover }, { idempotencyKey: mover })
              : yield* workflows.start("sorter", { tags: [] }, { idempotencyKey: mover });
          yield* workflows.waitFor(runId, status("waiting"));
          const subscribed = yield* Deferred.make<void>();
          const update = yield* workflows.watch.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
            Stream.map((sent) => JSON.stringify(sent)),
            Stream.filter((text) => text.includes(runId) && text.includes('"completed"')),
            Stream.map((text) => text.length),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          yield* by === "signal"
            ? workflows.signal({ runId, wait: "through" }, "go on", { id: mover })
            : Effect.flatMap(askingOf(runId, "sort"), (asking) =>
                workflows.answer(runId, "sort", { choice: "No", asking }),
              );
          return Option.getOrThrow(yield* Fiber.join(update));
        });

        yield* park(0, 10);
        const fewOthers = [
          yield* updateWhen("north-1", "signal"),
          yield* updateWhen("asked-1", "answer"),
        ];
        yield* park(10, 300);
        const manyOthers = [
          yield* updateWhen("north-2", "signal"),
          yield* updateWhen("asked-2", "answer"),
        ];
        for (const [index, few] of fewOthers.entries()) {
          const many = manyOthers[index] ?? 0;
          assert.isBelow(many, few * 2, `${few} bytes beside 10 runs, ${many} beside 300`);
        }
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run cancelled while its start is in flight never executes a step", () =>
  Effect.gen(function* () {
    const executed = yield* Ref.make(0);
    const written = yield* Deferred.make<string>();
    const gate = yield* Deferred.make<void>();
    let gated = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () => {
              if (gated) return Effect.void;
              gated = true;
              return Effect.andThen(Deferred.succeed(written, run.runId), Deferred.await(gate));
            }),
        }),
      ),
    );
    const effects = workflow("effects", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "act",
        { returns: Schema.Void, ...once },
        Ref.update(executed, (n) => n + 1),
      ),
    );
    const { boot, database } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const starting = yield* Effect.forkChild(
          workflows.start("effects", {}, { idempotencyKey: "e1" }),
        );
        const runId = yield* Deferred.await(written);
        yield* workflows.cancel(runId, "not wanted");
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(starting);
        // A start hands its run over before it returns, and the engine journals what it is handed.
        const journal = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly n: number | bigint }>`
            SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
          `,
        ).pipe(Effect.provide(database));
        assert.equal(Number(journal[0]?.n ?? 0), 0, "the cancelled run was handed to the engine");
        assert.equal(yield* Ref.get(executed), 0);
      }),
      [effects],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** A workflow that words its steps, as `words` says, and holds at `go` until signalled. */
const worded = (counts: Ref.Ref<Record<string, number>>, words: string) =>
  workflow(
    "worded",
    {
      version: 1,
      payload: Schema.Struct({}),
      title: `Word things ${words}`,
      returns: Schema.String,
      outcome: (made: string) => `Made ${made} ${words}`,
    },
    () =>
      Effect.gen(function* () {
        const built = yield* step(
          "build",
          {
            returns: Schema.Number,
            label: {
              title: `Building it ${words}`,
              group: "Round 1",
              outcome: (made: number) => ({
                text: `Built ${made} ${words}`,
                points: ["a.ts:1: the first", "", 7 as never, `a.ts:2: ${"x".repeat(2_100)}`],
              }),
            },
          },
          Ref.update(counts, (all) => ({ ...all, build: (all["build"] ?? 0) + 1 })).pipe(
            Effect.as(3),
          ),
        );
        yield* step(
          "kept",
          { returns: Schema.Number, label: { bookkeeping: true } },
          Effect.succeed(1),
        );
        yield* step(
          "poll",
          {
            returns: Schema.Boolean,
            label: {
              title: "Checking",
              bookkeeping: (done: boolean) => !done,
              outcome: () => {
                throw new Error("the workflow's own bug");
              },
            },
          },
          Effect.succeed(false),
        );
        yield* step("plain", { returns: Schema.Number }, Effect.succeed(2));
        const go = yield* wait("go", {
          returns: Schema.String,
          label: {
            title: `Waiting for a go ${words}`,
            task: { text: `Wait for a go ${words}`, points: ["Say yes", ""] },
            together: "The go",
            waiting: [{ title: `Next ${words}`, note: "Waits for the go" }],
            section: { text: `Going ${words}`, stopped: `Stopped ${words}` },
            outcome: () => `Went ${words}`,
          },
        });
        return `${built} ${Option.getOrElse(go, () => "")}`;
      }),
  );

it.effect("a step's words are kept beside it, and a workflow's own bug in them fails nothing", () =>
  Effect.gen(function* () {
    const { boot, counts } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("worded", {}, { idempotencyKey: "w1" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "go");
        const listed = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.equal(
          listed.workflows.find((entry) => entry.name === "worded")?.title,
          "Word things now",
        );
        const waiting = yield* workflows.get(runId);
        const words = (name: string) => {
          const found = waiting.steps.find((one) => one.name === name);
          return {
            title: found?.title,
            outcome: found?.outcome,
            points: found?.points,
            group: found?.group,
            bookkeeping: found?.bookkeeping,
          };
        };
        assert.deepStrictEqual(words("build"), {
          title: "Building it now",
          outcome: "Built 3 now",
          // Cut to one plain line of at most 2,000 characters on the way in.
          points: ["a.ts:1: the first", `a.ts:2: ${"x".repeat(1_991)}…`],
          group: "Round 1",
          bookkeeping: undefined,
        });
        assert.deepStrictEqual(words("kept").bookkeeping, true);
        // Its outcome threw, so it has none; its value made it bookkeeping.
        assert.deepStrictEqual(words("poll"), {
          title: "Checking",
          outcome: undefined,
          points: undefined,
          group: undefined,
          bookkeeping: true,
        });
        assert.deepStrictEqual(words("plain"), {
          title: undefined,
          outcome: undefined,
          points: undefined,
          group: undefined,
          bookkeeping: undefined,
        });
        assert.equal(words("go").title, "Waiting for a go now");
        // What it was asked to do shows from its start, with its points.
        const go = waiting.steps.find((one) => one.name === "go");
        assert.deepStrictEqual(
          [go?.task, go?.taskPoints, go?.together, go?.waiting, go?.section, go?.sectionStopped],
          [
            "Wait for a go now",
            ["Say yes"],
            "The go",
            [{ title: "Next now", note: "Waits for the go" }],
            "Going now",
            "Stopped now",
          ],
        );
        // The list's progress names the step the run is on in its words.
        const watched = listed.runs.find((one) => one.runId === runId);
        assert.equal(watched?.progress?.step?.title, "Waiting for a go now");
      }),
      [worded(counts, "now")],
    );
    // A restart with other words replays the run as it was: no step runs again, and the steps
    // that finished keep the words they had. What runs after it takes the new ones.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [run] = yield* workflows.list();
        assert.equal(
          yield* workflows.signal({ runId: run!.runId, wait: "go" }, "yes", { id: "g1" }),
          "delivered",
        );
        const done = yield* workflows.waitFor(run!.runId, status("completed"));
        assert.equal(done.result, "3 yes");
        // What the run came to, in its workflow's words, is its detail.
        assert.equal(done.detail, "Made 3 yes later");
        const { steps } = yield* workflows.get(run!.runId);
        assert.deepStrictEqual(
          steps.map((one) => one.name),
          ["build", "kept", "poll", "plain", "go"],
        );
        assert.equal(steps.find((one) => one.name === "build")?.outcome, "Built 3 now");
        assert.equal(steps.find((one) => one.name === "go")?.outcome, "Went later");
      }),
      [worded(counts, "later")],
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { build: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step can show only while it runs, and link to the page it's about", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const PAGE = "https://proofs.example/p-1";
    const watching = workflow(
      "watching",
      { version: 1, payload: Schema.Struct({}), returns: Schema.Void },
      () =>
        Effect.gen(function* () {
          const look = (name: string, onceDone: boolean | ((value: number) => boolean)) =>
            step(
              name,
              { returns: Schema.Number, label: { title: name, bookkeeping: { onceDone } } },
              link(PAGE, "The proof").pipe(
                Effect.andThen(Deferred.succeed(reached, undefined)),
                Effect.andThen(Deferred.await(release)),
                Effect.as(2),
              ),
            );
          yield* look("always", true);
          yield* look("small", (value) => value < 3);
          yield* look("large", (value) => value > 3);
        }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("watching", {}, { idempotencyKey: "w1" });
        yield* Deferred.await(reached);
        const running = yield* workflows.get(runId);
        assert.deepStrictEqual(
          running.steps.map((one) => [one.name, one.status, one.bookkeeping]),
          [["always", "running", undefined]],
        );
        // The page opens while its step still runs.
        assert.deepStrictEqual(
          running.references.map(({ kind, title, url, steps }) => ({ kind, title, url, steps })),
          [{ kind: "url", title: "The proof", url: PAGE, steps: ["always"] }],
        );
        yield* Deferred.succeed(release, undefined);
        yield* workflows.waitFor(runId, status("completed"));
        const done = yield* workflows.get(runId);
        assert.deepStrictEqual(
          done.steps.map((one) => [one.name, one.bookkeeping]),
          [
            ["always", true],
            ["small", true],
            ["large", undefined],
          ],
        );
        assert.deepStrictEqual(
          done.references.map(({ steps }) => steps),
          [["always", "small", "large"]],
        );
      }),
      [watching],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a link to anything but a web page, or without a title, is refused, saying so", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const linking = workflow(
      "linking",
      {
        version: 1,
        payload: Schema.Struct({ url: Schema.String, title: Schema.optional(Schema.String) }),
        returns: Schema.Void,
      },
      ({ url, title }) =>
        step("open", { returns: Schema.Void, ...once }, link(url, title as string)),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        for (const [payload, given] of [
          [{ url: "ftp://proofs.example", title: "Proof" }, '"ftp://proofs.example" and "Proof"'],
          [{ url: "https://proofs.example" }, '"https://proofs.example" and "undefined"'],
        ] as const) {
          const { runId } = yield* workflows.start("linking", payload, { idempotencyKey: given });
          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "link takes a web address and a title");
          assert.include(paused.detail ?? "", `it was given ${given}`);
        }
      }),
      [linking],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a headline that isn't text pauses the run, saying so", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const headed = workflow(
      "headed",
      { version: 1, payload: Schema.Struct({}), returns: Schema.Void },
      () => agent("fix", { brief: "Fix it.", headline: 3 as never }).pipe(Effect.asVoid),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("headed", {}, { idempotencyKey: "headed" });
        const paused = yield* workflows.waitFor(runId, status("paused"));
        assert.include(paused.detail ?? "", "`headline` must be a string");
      }),
      [headed],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a step's or a workflow's words that a file got wrong are refused, saying what is wrong", () => {
  const labelled = (label: unknown) => () =>
    step("x", { returns: Schema.Number, label: label as never }, Effect.succeed(1));
  expect(labelled({ titel: "x" })).toThrow(/does not take `titel`/);
  expect(labelled("Reads the ticket")).toThrow(/must be an object/);
  expect(labelled({ title: 3 })).toThrow(/`title` must be a string/);
  expect(labelled({ bookkeeping: "yes" })).toThrow(/`bookkeeping` must be/);
  expect(labelled({ bookkeeping: null })).toThrow(/`bookkeeping` must be/);
  expect(labelled({ bookkeeping: {} })).toThrow(/`bookkeeping` must be/);
  expect(labelled({ bookkeeping: { onceDone: "yes" } })).toThrow(/`bookkeeping` must be/);
  expect(labelled({ bookkeeping: { oncedone: true } })).toThrow(/does not take `oncedone`/);
  expect(labelled({ outcome: "Merged" })).toThrow(/`outcome` must be a function/);
  expect(labelled({ together: 2 })).toThrow(/`together` must be a string/);
  expect(labelled({ waiting: "Reviewer 2" })).toThrow(/`waiting` must be a list/);
  expect(labelled({ waiting: [{ title: "Reviewer 2" }] })).toThrow(/`waiting` must be a list/);
  expect(labelled({ section: 2 })).toThrow(/`section` must be a string, or \{ text, stopped \}/);
  expect(labelled({ section: null })).toThrow(/`section` must be a string/);
  expect(labelled({ section: { stopped: "It stopped" } })).toThrow(/`section` must be a string/);
  expect(labelled({ section: { text: "x", ended: "y" } })).toThrow(/does not take `ended`/);
  expect(labelled({ section: { text: "Checking it" } })).not.toThrow();
  expect(labelled({ task: 3 })).toThrow(/`task` must be a string, or \{ text, points \}/);
  expect(labelled({ task: { text: "Fix", points: [1] } })).toThrow(/`task` must be a string/);
  expect(labelled({ task: { text: "Fix", point: ["a.ts:1: off"] } })).toThrow(
    /label `task` does not take `point`/,
  );
  expect(labelled({ task: { text: "Fix", points: ["a.ts:1: off"] } })).not.toThrow();
  expect(() =>
    workflow(
      "misworded",
      { version: 1, payload: Schema.Struct({}), title: 3 as never },
      () => Effect.void,
    ),
  ).toThrow(/title/);
  expect(() =>
    workflow(
      "misworded",
      { version: 1, payload: Schema.Struct({}), outcome: "Merged" as never },
      () => Effect.void,
    ),
  ).toThrow(/outcome/);
});

it.effect("the cleanup sweep reads no cancelled run whose version has no onEnd", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // `reading` has no `onEnd`, so nothing is left to clean up once it is cancelled.
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "r" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* workflows.waitFor(runId, status("cancelled"));
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* workflows.sweep.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const toEnd = statements.filter(([query]) => query.includes("end_attempts"));
        const read = yield* Effect.forEach(toEnd, ([query, params]) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe<{ run_id: string; engine_tag: string }>(query, params),
          ).pipe(Effect.provide(database)),
        );
        assert.deepStrictEqual(
          read.flat().map((row) => row.engine_tag),
          [],
          "each sweep loads the input of a cancelled run it can never clean up",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** Every row of the workflows' own tables and of their engine's, as the file holds them. */
const workflowRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND (name LIKE 'workflow%' OR name LIKE 'cluster%')
    ORDER BY name
  `;
  const rows = yield* Effect.forEach(tables, ({ name }) =>
    Effect.map(sql`SELECT * FROM ${sql(name)}`, (all) => [name, all] as const),
  );
  return Object.fromEntries(rows);
  // The engine's message ids are larger than a JavaScript number holds.
}).pipe(Effect.provideService(SqlClient.SafeIntegers, true));

/** The last migration a server had before the ones that index the workflow tables. */
const BEFORE_WORKFLOW_INDEXES = 136;

const addMessage = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`ALTER TABLE workflow_steps ADD COLUMN message_id TEXT`,
);
const dropMessage = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`ALTER TABLE workflow_steps DROP COLUMN message_id`,
);

/** Leaves a run in each state a server can be stopped in, and says which is which. */
const leaveRuns = Effect.fnUntraced(function* (at: Effect.Success<ReturnType<typeof harness>>) {
  const { failures, latch, boot, agents } = at;
  // Kept down until after the restart, however often a paused run tries again by itself.
  yield* Ref.set(failures, 1_000);
  yield* Deferred.succeed(latch.bad, undefined);
  return yield* boot(
    Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const begin = (name: string, input: unknown, key = name) =>
        Effect.map(workflows.start(name, input, { idempotencyKey: key }), (run) => run.runId);
      const done = yield* begin("versioned", {});
      yield* workflows.waitFor(done, status("completed"));
      const asking = yield* begin("fix", { project: "p1" });
      yield* agents.end(asking, "write/0", { output: { branch: "fix/1" } });
      yield* workflows.waitFor(asking, (run) => run.detail === "merge");
      const waiting = yield* begin("review", { change: "#7" });
      yield* workflows.waitFor(waiting, atVerdict);
      const parent = yield* begin("parent", { mode: "hold" });
      yield* workflows.waitFor(parent, status("waiting"));
      const holder = yield* begin("solo", { id: "holder" }, "holder");
      yield* workflows.waitFor(holder, (run) => run.detail === "done");
      const queued = yield* begin("solo", { id: "queued" }, "queued");
      yield* workflows.waitFor(queued, status("waiting"));
      const working = yield* begin("pair", {});
      yield* agents.started(working, "left/0");
      yield* agents.started(working, "right/0");
      const paused = yield* begin("flaky", { id: "a" });
      yield* workflows.waitFor(paused, status("paused"));
      const pausedAsking = yield* begin("doubting", {});
      yield* workflows.waitFor(pausedAsking, status("paused"));
      const pausedWithMail = yield* begin("sibling", {});
      yield* workflows.waitFor(pausedWithMail, status("paused"));
      yield* workflows.signal({ runId: pausedWithMail, wait: "sib" }, "kept", { id: "kept" });
      return {
        done,
        asking,
        waiting,
        parent,
        holder,
        queued,
        working,
        paused,
        pausedAsking,
        pausedWithMail,
      };
    }),
  );
});

/** Takes every run `leaveRuns` left to its end, on a server that has just started. */
const finishRuns = Effect.fnUntraced(function* (
  at: Effect.Success<ReturnType<typeof harness>>,
  left: Effect.Success<ReturnType<typeof leaveRuns>>,
) {
  const { failures, latch, boot, agents } = at;
  yield* Ref.set(failures, 0);
  yield* Deferred.succeed(latch.bad, undefined);
  yield* boot(
    Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const resultOf = (runId: string) =>
        Effect.map(workflows.waitFor(runId, status("completed")), (run) => run.result);
      const again = yield* workflows.start("versioned", {}, { idempotencyKey: "versioned" });
      assert.deepStrictEqual(again, { runId: left.done, created: false });
      assert.equal(yield* resultOf(left.done), 2);

      // First, as the working run's agent has a minute and the paused ones rest a few.
      yield* agents.end(left.working, "left/0", { reply: "l" });
      yield* agents.end(left.working, "right/0", { reply: "r" });
      assert.equal(yield* resultOf(left.working), "l r");

      yield* workflows.resume(left.paused);
      assert.equal(yield* resultOf(left.paused), "done on attempt 1");
      yield* workflows.resume(left.pausedWithMail);
      assert.equal(yield* resultOf(left.pausedWithMail), "1 kept");
      yield* workflows.answer(left.pausedAsking, "sure", {
        choice: "Yes",
        asking: yield* askingOf(left.pausedAsking, "sure"),
      });
      yield* workflows.resume(left.pausedAsking);
      assert.equal(yield* resultOf(left.pausedAsking), "1 Yes");

      yield* workflows.answer(left.asking, "merge", {
        choice: "Merge",
        asking: yield* askingOf(left.asking, "merge"),
      });
      yield* agents.end(left.asking, "land/0", { reply: "landed" });
      assert.equal(yield* resultOf(left.asking), "fix/1: landed");

      yield* workflows.signal(
        { workflow: "review", channel: "#7" },
        { merge: true },
        { id: "verdict" },
      );
      assert.equal(yield* resultOf(left.waiting), "2 checks, merge: true");

      const kids = (yield* workflows.get(left.parent)).children ?? [];
      assert.lengthOf(kids, 1);
      yield* workflows.signal({ runId: kids[0]!.runId, wait: "go" }, "go", { id: "go" });
      assert.equal(yield* resultOf(left.parent), "grown");

      assert.equal((yield* workflows.get(left.queued)).run.status, "waiting");
      yield* workflows.signal({ runId: left.holder, wait: "done" }, null, { id: "holder" });
      yield* resultOf(left.holder);
      yield* workflows.waitFor(left.queued, (run) => run.detail === "done");
      yield* workflows.signal({ runId: left.queued, wait: "done" }, null, { id: "queued" });
      yield* resultOf(left.queued);
    }),
  );
});

it.effect("runs left waiting, paused and working go on after the database is upgraded", () =>
  Effect.gen(function* () {
    const at = yield* harness(
      undefined,
      undefined,
      undefined,
      // This build writes a step's message, which the older server had no column for.
      Effect.tap(runMigrations({ toMigrationInclusive: BEFORE_WORKFLOW_INDEXES }), addMessage),
    );
    const left = yield* leaveRuns(at);
    yield* Effect.provide(dropMessage, at.database);
    const before = yield* Effect.provide(workflowRows, at.database);
    yield* Effect.provide(runMigrations(), at.database);
    const after = yield* Effect.provide(workflowRows, at.database);
    assert.deepStrictEqual(after, {
      ...before,
      workflow_steps: before.workflow_steps!.map((row) => ({ ...row, message_id: null })),
    });
    yield* finishRuns(at, left);
    // Nothing that had finished before the upgrade ran again after it.
    const counts = yield* Ref.get(at.counts);
    assert.deepStrictEqual([counts["before"], counts["check/a"], counts["check/b"]], [1, 1, 1]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Workflow files are not typechecked, and a body reached the server's own forge with BigInts on.
const forgeInBody = workflow(
  "forgeInBody",
  { version: 1, payload: Schema.Struct({}), returns: Schema.Number },
  () =>
    (issues.list({ project: "project-1" }) as unknown as Effect.Effect<ReadonlyArray<Issue>>).pipe(
      Effect.map((found) => found.length),
    ),
);

it.effect("a forge call in a workflow body reads the server's tables as plain numbers", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("forgeInBody", {}, { idempotencyKey: "body" });
        const ended = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.equal(ended.detail, null);
        assert.equal(ended.status, "completed");
      }),
      [forgeInBody],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
