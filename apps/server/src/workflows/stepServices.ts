// What a step's own code may use besides plain Effect: state shared between runs, and a way to
// wake a run that waits. Both touch the world, so they are for inside `step` and `onEnd`.
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { IssueWriterRef } from "@t3tools/source-control-core/server/IssueTrackerHost";

import { BindingsAsOf } from "../persistence/IssueTrackerBindings.ts";
import { checkOptions } from "./options.ts";
import { noteReference, type StepReferences, stepReferences } from "./runReferences.ts";
import type { ExperimentReading, WorkflowDefinition } from "./workflow.ts";
import { type SubjectInput, subjectReference, WorkflowForge } from "./WorkflowForge.ts";
import type { PicturesKept, PicturesSeen, WorkflowPictures } from "./WorkflowPictures.ts";
import type { StartedRun, WorkflowError, WorkflowInputError } from "./Workflows.ts";
import type { TicketsMoved } from "./ticketLists.ts";
import { approvedMove } from "./setupTickets.ts";
import {
  type GenerateRequest,
  WorkflowProjects,
  type WorkflowProjectsError,
} from "./WorkflowProjects.ts";
import {
  prefixUpperBound,
  type ReferenceInput,
  type RunParent,
  type SignalAddress,
  type WorkflowRunStatus,
  type WorkflowStore,
  type SubjectFilter,
} from "./WorkflowStore.ts";

/** The shared store as rows of JSON text. `store` puts schemas on top. */
export class KeyValues extends Context.Service<
  KeyValues,
  {
    readonly get: (key: string) => Effect.Effect<string | undefined>;
    readonly set: (key: string, valueJson: string) => Effect.Effect<void>;
    readonly delete: (key: string) => Effect.Effect<void>;
    readonly list: (
      prefix: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly valueJson: string }>>;
    readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/workflows/stepServices/KeyValues") {}

export type SendSignal = (
  address: SignalAddress,
  value: Schema.Json,
  options: { readonly id: string; readonly ttl?: Duration.Input },
) => Effect.Effect<"delivered" | "buffered", WorkflowInputError>;

/** Everyone who waits on a key, in one workflow or in all of them. */
export interface EveryoneAt {
  readonly channel: string;
  readonly workflow?: string | undefined;
}
export type SendSignalToAll = (address: EveryoneAt, value: Schema.Json) => Effect.Effect<number>;

/** A run as a step of another run sees it. `key` is what it was started with. */
export interface RunSummary {
  readonly id: string;
  readonly workflow: string;
  readonly key: string;
  readonly title: string;
  readonly status: WorkflowRunStatus;
  readonly detail: string | null;
  readonly tags: ReadonlyArray<string>;
  /** What the run is about; null when it declared nothing. */
  readonly subject: WorkflowRunSubject | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  /** When it last changed status: while it is paused, when it paused. */
  readonly updatedAt: string;
  /** How many times in a row a failing step has paused it. */
  readonly pauses: number;
  /** The question it asks a person now, with that asking of it; null when it asks none. */
  readonly question: {
    readonly name: string;
    readonly kind: string | null;
    readonly title: string | null;
    readonly asking: string | null;
  } | null;
  /** When a person last answered a question of it; null when none did, and once it has ended. */
  readonly answeredAt: string | null;
}
export interface RunFilter {
  readonly workflow?: string | undefined;
  /** One status, or any of several, read at once. */
  readonly status?: WorkflowRunStatus | ReadonlyArray<WorkflowRunStatus> | undefined;
  readonly keyPrefix?: string | undefined;
  readonly kind?: string | undefined;
  readonly tag?: string | undefined;
  /** A subject's kind and key, or a web address matched as `t3 workflow list --subject` does. */
  readonly subject?: SubjectFilter | string | undefined;
  /** Only runs listed after the run with this id. */
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
}

/** Signals from the step that is running. Its signals are numbered, so a retry sends the same ones. */
export class Signals extends Context.Service<
  Signals,
  {
    readonly sendAll: SendSignalToAll;
    readonly send: (
      address: SignalAddress,
      value: Schema.Json,
      options?: { readonly id?: string; readonly ttl?: Duration.Input },
    ) => Effect.Effect<"delivered" | "buffered", WorkflowInputError>;
  }
>()("t3/workflows/stepServices/Signals") {}

export type StartRun = (
  workflow: string,
  input: unknown,
  options: {
    readonly idempotencyKey: string;
    readonly parent?: RunParent;
    /** The version the caller was written against. Without it, the newest registered. */
    readonly version?: number;
    readonly subject?: ReferenceInput;
  },
) => Effect.Effect<StartedRun, WorkflowError>;

export type CancelRun = (runId: string, reason: string) => Effect.Effect<void, WorkflowError>;
export type WithdrawQuestion = (
  runId: string,
  name: string,
  options: { readonly by: string; readonly reason?: string | undefined },
) => Effect.Effect<"withdrawn" | "not_open", WorkflowError>;
/** How a run's question stands: `expired` ran out of time, `none` was never asked or went with its run. */
export type QuestionEnd = { readonly state: "none" } | ({ readonly asked: string } & Asked);
type Asked =
  | { readonly state: "open" | "expired" }
  | { readonly state: "answered"; readonly choice: string | null; readonly at: string | null }
  | { readonly state: "withdrawn"; readonly by: string; readonly reason: string | null };
export type ReadQuestionEnd = (
  runId: string,
  name: string,
) => Effect.Effect<QuestionEnd, WorkflowError>;
export type ListRuns = (filter: RunFilter) => Effect.Effect<ReadonlyArray<RunSummary>>;
export type ReadExperiment = (workflow: string, input: unknown) => Effect.Effect<ExperimentReading>;

/** Other runs, from the step that is running: starting, finding and cancelling them. */
export class Runs extends Context.Service<
  Runs,
  {
    readonly start: StartRun;
    readonly cancel: CancelRun;
    readonly withdraw: (
      runId: string,
      name: string,
      reason: string | undefined,
    ) => Effect.Effect<"withdrawn" | "not_open", WorkflowError>;
    readonly questionEnd: ReadQuestionEnd;
    readonly list: ListRuns;
    readonly experiment: ReadExperiment;
  }
>()("t3/workflows/stepServices/Runs") {}

/** The run's own pictures, from the step that is running: who took each and who looked, and more to keep. */
export class RunPictures extends Context.Service<
  RunPictures,
  {
    readonly seen: Effect.Effect<PicturesSeen>;
    readonly keep: (given: PicturesKept) => Effect.Effect<number>;
  }
>()("t3/workflows/stepServices/RunPictures") {}

/** The list of tickets a setup's owner said Yes to, from the step that is running. */
export class SetupTickets extends Context.Service<
  SetupTickets,
  { readonly bind: Effect.Effect<TicketsMoved, WorkflowProjectsError> }
>()("t3/workflows/stepServices/SetupTickets") {}

export type InStep =
  | KeyValues
  | Signals
  | Runs
  | WorkflowForge
  | WorkflowProjects
  | StepReferences
  | RunPictures
  | SetupTickets;

/**
 * What a step needs of the engine, which exists only once the engine does, while the workflows
 * that use it are registered before. The engine fills this in when it starts.
 */
export class EngineLink extends Context.Service<
  EngineLink,
  {
    current:
      | {
          readonly signal: SendSignal;
          readonly signalAll: SendSignalToAll;
          readonly start: StartRun;
          readonly cancel: CancelRun;
          readonly withdraw: WithdrawQuestion;
          readonly questionEnd: ReadQuestionEnd;
          readonly list: ListRuns;
          readonly experiment: ReadExperiment;
          /** This server's projects and its models without tools; undefined where it has none. */
          readonly projects: WorkflowProjects["Service"] | undefined;
          /** Tell the run that invoked `runId`, if one did, how it ended. */
          readonly ended: (runId: string) => Effect.Effect<void>;
          /** Watch the agent turn behind an open wait of `runId` until it ends. */
          readonly watchTurn: (runId: string, wait: string) => Effect.Effect<void>;
          /** Queue the step `name` of `runId` for a place in `pool`; true when it has one now. */
          readonly placeAsked: (place: {
            readonly runId: string;
            readonly name: string;
            readonly pool: string;
            readonly size: number;
          }) => Effect.Effect<boolean>;
          /** The step is done with its place, which goes to the next in line. */
          readonly placeLeft: (runId: string, name: string) => Effect.Effect<void>;
          /** Hands out the places a pause or an end gave back. */
          readonly placesFreed: Effect.Effect<void>;
        }
      | undefined;
    /** The steps of each run that are running in this process right now. */
    readonly inFlight: InFlight;
  }
>()("t3/workflows/stepServices/EngineLink") {}
export interface InFlight {
  readonly track: <A, E, R>(
    runId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Whether a step of `runId` is running now. */
  readonly busy: (runId: string) => boolean;
  /** Waits until no step of `runId` is running. */
  readonly settled: (runId: string) => Effect.Effect<void>;
}

// A step cannot be interrupted, so whatever cleans up after a cancelled run waits for it here.
const makeInFlight = (): InFlight => {
  const running = new Map<string, { count: number; idle: Deferred.Deferred<void> }>();
  return {
    track: (runId, effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = running.get(runId) ?? { count: 0, idle: Deferred.makeUnsafe<void>() };
          entry.count++;
          running.set(runId, entry);
          return entry;
        }),
        () => effect,
        (entry) =>
          Effect.suspend(() => {
            if (--entry.count > 0) return Effect.void;
            running.delete(runId);
            return Deferred.succeed(entry.idle, undefined);
          }),
      ),
    busy: (runId) => running.has(runId),
    settled: (runId) =>
      Effect.suspend(() => {
        const entry = running.get(runId);
        return entry === undefined ? Effect.void : Deferred.await(entry.idle);
      }),
  };
};

export const layerEngineLink = Layer.sync(EngineLink, () => ({
  current: undefined,
  inFlight: makeInFlight(),
}));

const engineOf = (link: EngineLink["Service"]) =>
  link.current === undefined
    ? Effect.die(new Error("The workflow engine is not up."))
    : Effect.succeed(link.current);

// The engine reads 64-bit ids; the services behind these don't.
const plainProjects = (
  projects: WorkflowProjects["Service"] | undefined,
): WorkflowProjects["Service"] => {
  if (projects === undefined) throw new Error("This server can't read projects for a workflow.");
  return {
    read: (project) =>
      projects.read(project).pipe(Effect.provideService(SqlClient.SafeIntegers, false)),
    moveTickets: (move) =>
      projects.moveTickets(move).pipe(Effect.provideService(SqlClient.SafeIntegers, false)),
    generate: (request) =>
      projects.generate(request).pipe(Effect.provideService(SqlClient.SafeIntegers, false)),
  };
};

/**
 * The services for the step `name` of `runId`. Each signal it sends is the two, where it goes,
 * and how many it sent there before, so a retry that sends the same again is not new. What it
 * touches through the forge is kept against it.
 */
export const forStep = (
  store: WorkflowStore["Service"],
  keyValues: KeyValues["Service"],
  link: EngineLink["Service"],
  forge: WorkflowForge["Service"],
  pictures: WorkflowPictures["Service"] | undefined,
  runId: string,
  name: string,
): Context.Context<InStep> => {
  const owner = `${runId}/${name}`;
  const sent = new Map<string, number>();
  return Context.make(KeyValues, keyValues).pipe(
    Context.add(WorkflowForge, forge),
    Context.add(IssueWriterRef, { kind: "loop", name: `Workflow run ${runId}`, ref: runId }),
    Context.add(BindingsAsOf, store.trackersSince(runId)),
    Context.add(
      RunPictures,
      RunPictures.of({
        // A server without pictures has none, and no step was shown any.
        seen:
          pictures === undefined
            ? Effect.succeed({ pictures: [], viewed: [], shown: [] })
            : pictures.seen(runId).pipe(Effect.provideService(SqlClient.SafeIntegers, false)),
        keep: Effect.fn("RunPictures.keep")(function* (given) {
          if (pictures === undefined) return 0;
          return yield* pictures
            .keep(runId, name, given)
            .pipe(Effect.provideService(SqlClient.SafeIntegers, false));
        }),
      }),
    ),
    Context.merge(stepReferences(store, runId, name)),
    Context.add(
      WorkflowProjects,
      WorkflowProjects.of({
        read: Effect.fn("WorkflowProjects.read")(function* (project) {
          const { projects } = yield* engineOf(link);
          return yield* plainProjects(projects).read(project);
        }),
        moveTickets: Effect.fn("WorkflowProjects.moveTickets")(function* (move) {
          const { projects } = yield* engineOf(link);
          return yield* plainProjects(projects).moveTickets(move);
        }),
        generate: Effect.fn("WorkflowProjects.generate")(function* (request) {
          const { projects } = yield* engineOf(link);
          return yield* plainProjects(projects).generate(request);
        }),
      }),
    ),
    Context.add(
      SetupTickets,
      SetupTickets.of({
        bind: Effect.gen(function* () {
          const { projects } = yield* engineOf(link);
          return yield* plainProjects(projects).moveTickets(yield* approvedMove(store, runId));
        }),
      }),
    ),
    Context.add(
      Signals,
      Signals.of({
        send: Effect.fn("Signals.send")(function* (address, value, options) {
          const { signal: send } = yield* engineOf(link);
          const to = (
            "runId" in address
              ? ["run", address.runId, address.wait]
              : ["key", address.workflow, address.channel]
          )
            .map(encodeURIComponent)
            .join("/");
          const before = sent.get(to) ?? 0;
          sent.set(to, before + 1);
          return yield* send(address, value, {
            id: options?.id ?? `${owner}/signal/${to}/${before}`,
            ...(options?.ttl === undefined ? {} : { ttl: options.ttl }),
          });
        }),
        sendAll: Effect.fn("Signals.sendAll")(function* (address, value) {
          const engine = yield* engineOf(link);
          return yield* engine.signalAll(address, value);
        }),
      }),
    ),
    Context.add(
      Runs,
      Runs.of({
        start: Effect.fn("Runs.start")(function* (workflow, input, options) {
          const engine = yield* engineOf(link);
          return yield* engine.start(workflow, input, options);
        }),
        cancel: Effect.fn("Runs.cancel")(function* (target, reason) {
          // Cancelling interrupts the run, and this step is the run: it would cut itself off
          // halfway through the cancel.
          if (target === runId) {
            return yield* Effect.die(
              new Error("A run cannot cancel itself. End it from its body with `stop`."),
            );
          }
          const engine = yield* engineOf(link);
          return yield* engine.cancel(target, reason);
        }),
        withdraw: Effect.fn("Runs.withdraw")(function* (target, wait, reason) {
          const engine = yield* engineOf(link);
          return yield* engine.withdraw(target, wait, { by: `run ${runId}`, reason });
        }),
        questionEnd: Effect.fn("Runs.questionEnd")(function* (target, name) {
          const engine = yield* engineOf(link);
          return yield* engine.questionEnd(target, name);
        }),
        list: Effect.fn("Runs.list")(function* (filter) {
          const engine = yield* engineOf(link);
          return yield* engine.list(filter);
        }),
        experiment: Effect.fn("Runs.experiment")(function* (workflow, input) {
          const engine = yield* engineOf(link);
          return yield* engine.experiment(workflow, input);
        }),
      }),
    ),
  );
};

/**
 * Keep a web page the running step is about, which the step and its run then link to as `title`.
 * Only for a person to read, so one that can't be kept never fails the step; an address that isn't
 * a web page's, or no title, is the workflow file's own mistake, and does.
 */
export const link = (url: string, title: string): Effect.Effect<void, never, InStep> =>
  Effect.suspend(() => {
    if (
      typeof url !== "string" ||
      !/^https?:$/.test(URL.parse(url)?.protocol ?? "") ||
      typeof title !== "string" ||
      title.trim() === ""
    ) {
      throw new Error(
        `link takes a web address and a title, such as link("https://ci.example/7", "The build"); it was given "${String(url)}" and "${String(title)}".`,
      );
    }
    return noteReference({ ...subjectReference("link", url), title });
  });

export const layerKeyValues = Layer.effect(
  KeyValues,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return KeyValues.of({
      get: Effect.fn("KeyValues.get")(function* (key) {
        const rows = yield* sql<{ value_json: string }>`
          SELECT value_json FROM workflow_store WHERE key = ${key}
        `.pipe(Effect.orDie);
        return rows[0]?.value_json;
      }),
      set: Effect.fn("KeyValues.set")(function* (key, valueJson) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO workflow_store (key, value_json, updated_at)
          VALUES (${key}, ${valueJson}, ${at})
          ON CONFLICT (key) DO UPDATE
          SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `.pipe(Effect.orDie);
      }),
      delete: Effect.fn("KeyValues.delete")(function* (key) {
        yield* sql`DELETE FROM workflow_store WHERE key = ${key}`.pipe(Effect.orDie);
      }),
      list: Effect.fn("KeyValues.list")(function* (prefix) {
        // LIKE would read `%` and `_` in a prefix as patterns; a range does not.
        const end = prefixUpperBound(prefix);
        const rows = yield* sql<{ key: string; value_json: string }>`
          SELECT key, value_json FROM workflow_store
          WHERE ${sql.and([sql`key >= ${prefix}`, ...(end === null ? [] : [sql`key < ${end}`])])}
          ORDER BY key
        `.pipe(Effect.orDie);
        return rows.map((row) => ({ key: row.key, valueJson: row.value_json }));
      }),
      transaction: Effect.fn("KeyValues.transaction")(function* (effect) {
        return yield* sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
      }),
    });
  }),
);

/** A value that no longer fits its schema, or never did. */
export class StoreValueError extends Schema.TaggedError<StoreValueError>()("StoreValueError", {
  key: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `The stored value at ${this.key} does not fit its schema: ${this.problem}`;
  }
}

/**
 * One key of the store, with the schema of what it holds. `update` reads and writes as one
 * action, so two runs counting on the same key never lose a count; returning `undefined` from it
 * deletes the key.
 */
const entry = <A, I>(key: string, schema: Schema.Codec<A, I>) => {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  const decode = Schema.decodeEffect(codec);
  const encode = Schema.encodeEffect(codec);
  const invalid = (error: unknown) => new StoreValueError({ key, problem: String(error) });
  const read = (store: KeyValues["Service"]) =>
    Effect.flatMap(store.get(key), (text) =>
      text === undefined
        ? Effect.succeed(Option.none<A>())
        : Effect.mapBoth(decode(text), { onFailure: invalid, onSuccess: Option.some }),
    );
  const write = (store: KeyValues["Service"], value: A) =>
    encode(value).pipe(
      Effect.mapError(invalid),
      Effect.flatMap((text) => store.set(key, text)),
    );
  return {
    key,
    get: Effect.flatMap(KeyValues, read),
    set: (value: A) => Effect.flatMap(KeyValues, (store) => write(store, value)),
    delete: Effect.flatMap(KeyValues, (store) => store.delete(key)),
    update: (change: (current: Option.Option<A>) => A | undefined) =>
      Effect.flatMap(KeyValues, (store) =>
        store.transaction(
          Effect.gen(function* () {
            const next = change(yield* read(store));
            if (next === undefined) {
              yield* store.delete(key);
              return Option.none<A>();
            }
            yield* write(store, next);
            return Option.some(next);
          }),
        ),
      ),
  };
};

/** Every key that starts with `prefix`, in key order, with what it holds. */
const entries = <A, I>(prefix: string, schema: Schema.Codec<A, I>) => {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  const decode = Schema.decodeEffect(codec);
  return Effect.flatMap(KeyValues, (store) =>
    Effect.flatMap(store.list(prefix), (rows) =>
      Effect.forEach(rows, (row) =>
        Effect.mapBoth(decode(row.valueJson), {
          onFailure: (error) => new StoreValueError({ key: row.key, problem: String(error) }),
          onSuccess: (value) => ({ key: row.key, value }),
        }),
      ),
    ),
  );
};

/** Several reads and writes as one: all of them happen, or none. */
const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(KeyValues, (store) => store.transaction(effect));

/**
 * State that outlives a run and is shared by every workflow on this server. Use it inside `step`
 * or `onEnd`: what it returns changes over time, so the body itself must not read it.
 */
export const store = { entry, entries, transaction };

/** A workflow by its name or its definition, wherever one is named. */
export type WorkflowName = string | Pick<WorkflowDefinition, "name">;
const nameOf = (workflow: WorkflowName) =>
  typeof workflow === "string" ? workflow : workflow.name;

/**
 * Wake a run that waits: `{ runId, wait }` for one wait of one run, `{ workflow, channel }` for
 * whichever run of a workflow waits on a channel. Inside `step` or `onEnd` only.
 */
export const signal = (
  address:
    | { readonly runId: string; readonly wait: string }
    | { readonly workflow: WorkflowName; readonly channel: string },
  value: Schema.Json,
  options?: { readonly id?: string; readonly ttl?: Duration.Input },
) =>
  Effect.flatMap(Signals, (signals) => {
    checkOptions(
      "signal's address",
      address,
      "runId" in address ? ["runId", "wait"] : ["workflow", "channel"],
    );
    checkOptions("signal", options, ["id", "ttl"]);
    return signals.send(
      "runId" in address
        ? address
        : { workflow: nameOf(address.workflow), channel: address.channel },
      value,
      options,
    );
  });

/**
 * Start a run of another workflow and go on without it. The same `key` is the same run; a
 * `subject` is what a new run is about, as its body's `subject` would say. A workflow of another
 * file is named by its name and version. Inside `step` or `onEnd` only; to wait for the run's
 * result, use `invoke` in the body instead.
 */
export const start = <P>(
  workflow: Pick<WorkflowDefinition<P>, "~types" | "name" | "version">,
  payload: P,
  options: { readonly key: string; readonly subject?: SubjectInput },
) =>
  Effect.flatMap(Runs, (runs) => {
    checkOptions("start", options, ["key", "subject"]);
    return runs.start(workflow.name, payload, {
      idempotencyKey: options.key,
      version: workflow.version,
      ...(options.subject === undefined
        ? {}
        : { subject: subjectReference("start's subject", options.subject) }),
    });
  });

/**
 * Wake every run that waits on `channel`, in one workflow or, without `workflow`, in all of them.
 * Returns how many it woke. Nothing is kept for a wait that opens later, so a run that waits on
 * a condition checks the condition in a step first, and gives its wait a timeout to check again.
 * Inside `step` or `onEnd` only.
 */
export const signalAll = (
  address: { readonly channel: string; readonly workflow?: WorkflowName },
  value: Schema.Json,
) =>
  Effect.flatMap(Signals, (signals) => {
    checkOptions("signalAll's address", address, ["channel", "workflow"]);
    return signals.sendAll(
      {
        channel: address.channel,
        workflow: address.workflow === undefined ? undefined : nameOf(address.workflow),
      },
      value,
    );
  });

/**
 * Cancel another run, as a person would: its agents are stopped, its questions withdrawn, what
 * it invoked is cancelled, and its `onEnd` runs. A run that has ended is left alone. Inside
 * `step` or `onEnd` only.
 */
export const cancel = (runId: string, reason: string) =>
  Effect.flatMap(Runs, (runs) => runs.cancel(runId, reason));

/**
 * End a run's open question unanswered: its `ask` returns `None`, as on a timeout, and the run
 * goes on. The step records that this run withdrew it, and why. `not_open` when there was no
 * open question by that name. Inside `step` or `onEnd` only.
 */
export const withdraw = (options: {
  readonly run: string;
  readonly name: string;
  readonly reason?: string;
}) =>
  Effect.flatMap(Runs, (runs) => {
    checkOptions("withdraw", options, ["run", "name", "reason"]);
    return runs.withdraw(options.run, options.name, options.reason);
  });

/**
 * How a question of a run, this one's too, ended: `answered` with the choice and when, `expired`, or
 * `withdrawn` with by whom and why; `open` while it waits, `none` when it was not asked yet or went
 * with its run. All but `none` say when it was `asked`. Inside `step` or `onEnd` only.
 */
export const questionEnd = (options: { readonly run: string; readonly name: string }) =>
  Effect.flatMap(Runs, (runs) => {
    checkOptions("questionEnd", options, ["run", "name"]);
    return runs.questionEnd(options.run, options.name);
  });

/**
 * Find runs by workflow, status (one, or a list read at once), `keyPrefix`, `tag`, `subject` or
 * open question `kind`. Newest first, `limit` (1 to 500, default 500) at most; pass the last run's
 * `id` as `before` for the next page. Inside `step` or `onEnd` only: the answer changes.
 */
export const runs = (filter?: {
  readonly workflow?: WorkflowName;
  readonly status?: WorkflowRunStatus | ReadonlyArray<WorkflowRunStatus>;
  readonly keyPrefix?: string;
  readonly kind?: string;
  readonly tag?: string;
  readonly subject?: SubjectInput;
  readonly before?: string | undefined;
  readonly limit?: number;
}) =>
  Effect.flatMap(Runs, (all) => {
    checkOptions("runs", filter, [
      "workflow",
      "status",
      "keyPrefix",
      "kind",
      "tag",
      "subject",
      "before",
      "limit",
    ]);
    const limit = filter?.limit;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 500)) {
      throw new Error(`runs' \`limit\` is a whole number from 1 to 500, not ${String(limit)}.`);
    }
    if (Array.isArray(filter?.status) && filter.status.length === 0) {
      throw new Error("runs' `status` lists at least one status.");
    }
    const about =
      filter?.subject === undefined ? undefined : subjectReference("runs' subject", filter.subject);
    return all.list({
      // A web address also names an issue or pull request, which are kept under their own kind.
      subject:
        about === undefined
          ? undefined
          : typeof filter?.subject === "string"
            ? filter.subject
            : about,
      workflow: filter?.workflow === undefined ? undefined : nameOf(filter.workflow),
      status: filter?.status,
      keyPrefix: filter?.keyPrefix,
      kind: filter?.kind,
      tag: filter?.tag,
      before: filter?.before,
      limit,
    });
  });

/**
 * What a run of `workflow`, of any file, on `input` would be for, the most it may spend and when
 * it stops, as that workflow's `experiment` says, with the version and the input a run would get;
 * or the `problem`, in a sentence. Starts nothing. Inside `step` or `onEnd` only: a newer version
 * may read the input otherwise.
 */
export const experiment = (workflow: string, input: Schema.Json) =>
  Effect.flatMap(Runs, (runs) => runs.experiment(workflow, input));

/**
 * A project of this server by its id: its title, its folder, the folder of its worktrees, and what
 * its remotes and its tracker offer; null when there is none. Inside `step` or `onEnd` only: the
 * answer changes.
 */
export const project = (id: string) => Effect.flatMap(WorkflowProjects, (all) => all.read(id));

/**
 * Moves the project this run sets up to the list of tickets on its card, once its owner said Yes,
 * and makes that list and its labels on V3 Studio's own tracker unless they are there. `elsewhere`
 * and `busy` change nothing. Every other run is refused. Inside `step` only.
 */
export const bindTickets = (): Effect.Effect<TicketsMoved, WorkflowProjectsError, SetupTickets> =>
  Effect.flatMap(SetupTickets, (setup) => setup.bind);

/**
 * One answer that fits `returns` from a model with no tools: for text nobody vouches for, which
 * then can only change the answer. `WITHOUT_TOOLS` bounds it. No project's daily limit counts it.
 * Inside `step` or `onEnd` only.
 */
export const generate = <S extends Schema.Top>(request: GenerateRequest<S>) =>
  Effect.flatMap(WorkflowProjects, (all) => {
    checkOptions("generate", request, ["prompt", "returns", "models"]);
    return all.generate(request);
  });

/**
 * This run's pictures, which its agents took in loop boxes: each one's step, the role that took
 * it and the commit its checkout started at, oldest first; and the steps that were shown at least
 * one of them. Inside `step` or `onEnd` only: the answer changes.
 */
export const pictures = Effect.flatMap(RunPictures, (run) => run.seen);

/**
 * Keeps pictures this step has, such as a check's, among the run's: its page, its reviewers and its
 * merge question show them. They take the place of all it kept as `from` before, also when there are
 * none now. At most 24; answers how many were kept. Inside `step` only.
 */
export const keepPictures = (given: PicturesKept) =>
  Effect.flatMap(RunPictures, (run) => run.keep(given));
