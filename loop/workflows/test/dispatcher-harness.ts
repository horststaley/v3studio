// A test V3 Studio for a project's dispatcher: the server's own loader and engine on a throwaway
// database, a stub agent for its thread, and stand-in ticket runs that end, fail or ask.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  WorkflowAgentError,
  WorkflowAgents,
} from "../../../apps/server/src/workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../../apps/server/src/workflows/WorkflowEngine.ts";
import {
  type IssueDetail,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "../../../apps/server/src/workflows/WorkflowForge.ts";
import { issueReference, noteReference } from "../../../apps/server/src/workflows/runReferences.ts";
import { loadDefinitions } from "../../../apps/server/src/workflows/WorkflowRuntime.ts";
import { WorkflowProjects } from "../../../apps/server/src/workflows/WorkflowProjects.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as WorkflowSettings from "../../../apps/server/src/workflows/WorkflowSettings.ts";
import type { AristotleConfig } from "../lib/aristotle.ts";
import type { GitHubConfig } from "../lib/github.ts";
import { issue as sample, MIGRATIONS, REPO } from "./harness.ts";

/** A ticket in the test's tracker. */
export interface Ticket {
  readonly key: string;
  title: string;
  body: string;
  closed: boolean;
  /** The state it is in, by the tracker's name for it: Done or Todo by default. */
  state?: string;
  labels: ReadonlyArray<string>;
  /** The states it can have, where they aren't the usual ones. */
  readonly states?: typeof STATES;
  /** Another V3 Studio project's ticket, as its link resolves. */
  readonly projectId?: string;
  /** In a team the project's account reaches but no binding of the project names. */
  readonly unbound?: boolean;
}

/** A warden whose standing permit lets the loop pick up every ticket. */
export const permittingWarden = (more: Record<string, unknown> = {}) =>
  new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
    const server = NodeNet.createServer((socket) => {
      socket.once("data", () =>
        socket.end(
          `${JSON.stringify({ decision: "allow", reasons: ["permit"], policy_version: "test", seq: 1, ...more })}\n`,
        ),
      );
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as NodeNet.AddressInfo).port,
        close: () => void server.close(),
      }),
    );
  });

export const urlOf = (key: string) => `https://linear.app/team/issue/${key}`;

/** The tracker's states, as Linear's: one it calls closed isn't always done or cancelled. */
const STATES = [
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Duplicate" },
  { category: "closed", name: "Canceled" },
  { category: "closed", name: "Done" },
];

const detailOf = (ticket: Ticket) =>
  ({
    ...sample,
    ...(ticket.projectId === undefined ? {} : { projectId: ticket.projectId }),
    key: ticket.key,
    displayKey: ticket.key,
    title: ticket.title,
    url: urlOf(ticket.key),
    body: ticket.body,
    state: ticket.closed
      ? { category: "closed", name: ticket.state ?? "Done" }
      : { category: "open", name: ticket.state ?? "Todo" },
    labels: ticket.labels.map((name) => ({ name, color: null })),
    writable: true,
    states: ticket.states ?? STATES,
    comments: [],
  }) as unknown as IssueDetail;

const HERE = import.meta.dirname;
const MODULE = NodePath.join(HERE, "dispatching.ts");
/** The loop's own workflow file, for what only it registers, such as its sweep. */
export const TICKET = NodePath.join(HERE, "..", "ticket.ts");

interface Turn {
  readonly runId: string;
  readonly step: string;
  readonly role: string | undefined;
  readonly thread: string | undefined;
  readonly prompt: string;
  readonly headline: string | undefined;
}

let lifetimes = 3000;

/** A test server's life: `body` runs with its workflows, on a database kept across restarts. */
export const world = (
  dispatcher: { readonly runs: number; readonly wakes: number } | undefined,
  options: {
    /** Steps that find the thread busy with another step's turn. */
    readonly busy?: ReadonlySet<string>;
    /** How many of the newest ticket runs a look reads. */
    readonly newest?: number;
    /** The most events one message tells. */
    readonly batch?: number;
    /** How often, at most, the tracker is read for ready tickets, in milliseconds. */
    readonly trackerEvery?: number;
    /** How the tracker keeps a body it is given; as given by default. */
    readonly keeps?: (body: string) => string;
    /** Steps whose turn someone stops once it has started. */
    readonly stopped?: ReadonlySet<string>;
    /** Steps whose turn goes on until it is stopped. */
    readonly endless?: ReadonlySet<string>;
    /** Steps whose turn fails once it has started, with this detail. */
    readonly failed?: ReadonlyMap<string, string>;
    /** Steps whose turn fails before it starts, as after a sign-in that outlasted its wait. */
    readonly neverStarted?: ReadonlySet<string>;
    /** How long the project's questions wait for the owner. */
    readonly questionsWait?: string;
    /** Steps the server refuses outright, as it does a thread that was archived. */
    readonly refused?: ReadonlySet<string>;
    /** The GitHub the project's repo, `REPO`, is on; none answers by default. */
    readonly github?: GitHubConfig;
    /** Aristotle's CLI and login; none by default. */
    readonly aristotle?: AristotleConfig;
    /** The warden's port; none answers by default. */
    readonly warden?: number;
    /** The workflow whose runs the watcher takes for the tickets'. */
    readonly watches?: "stand-in-picked";
    /** The workflows its dispatcher may propose as experiments; none by default. */
    readonly experiments?: ReadonlyArray<string>;
    /** The project's labels; the example's by default. */
    readonly labels?: ReadonlyArray<string>;
    /** The project's own program for paid experiments; none by default. */
    readonly paid?: unknown;
    /** Whether the loop's settings are saved, as in the app; else they are read from the file. */
    readonly saves?: boolean;
    /** What this server has of projects and of models without tools; nothing by default. */
    readonly projects?: WorkflowProjects["Service"];
    /** Whether Aristotle checks the project each night. */
    readonly nightly?: boolean;
    /** What the dispatcher replies to a message; "Noted." by default. */
    readonly replies?: (prompt: string) => string;
  } = {},
) => {
  const saves = options.saves ?? false;
  const busy = options.busy ?? new Set<string>();
  const stopped = options.stopped ?? new Set<string>();
  const failed = options.failed ?? new Map<string, string>();
  const refused = options.refused ?? new Set<string>();
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-dispatcher-"));
  NodeFS.cpSync(NodePath.join(HERE, "..", "briefs.example"), NodePath.join(folder, "briefs"), {
    recursive: true,
  });
  const example = JSON.parse(
    NodeFS.readFileSync(NodePath.join(HERE, "..", "projects.example.json"), "utf8"),
  ) as { projects: { example: Record<string, unknown> } };
  const write = (on: typeof dispatcher, project = "project-1") =>
    NodeFS.writeFileSync(
      NodePath.join(folder, "projects.json"),
      JSON.stringify({
        warden: { port: options.warden ?? 1 },
        aristotle: options.aristotle,
        github: options.github ?? {
          api: "http://127.0.0.1:1",
          app: { client_id: "Iv-test", private_key: "none.pem", installation: 1 },
          gate_app: "loop-gate[bot]",
        },
        projects: {
          example: {
            ...example.projects.example,
            ...(options.nightly === true ? { prove: { wait: "6 hours", each: "night" } } : {}),
            project,
            repo: options.github === undefined ? "example/shop" : REPO,
            briefs: NodePath.join(folder, "briefs"),
            checkout: undefined,
            worktrees: undefined,
            ...(options.questionsWait === undefined
              ? {}
              : {
                  timeouts: {
                    ...(example.projects.example["timeouts"] as Record<string, unknown>),
                    question: options.questionsWait,
                  },
                }),
            experiments: options.experiments,
            ...(options.labels === undefined ? {} : { labels: options.labels }),
            paid: options.paid,
            ...(on === undefined ? {} : { dispatcher: on }),
          },
        },
      }),
    );
  write(dispatcher);
  process.env["LOOP_PROJECTS"] = NodePath.join(folder, "projects.json");
  process.env["LOOP_TEST_WATCHES"] = options.watches ?? "stand-in-ticket";
  process.env["LOOP_TEST_NEWEST"] = String(options.newest ?? 500);
  process.env["LOOP_TEST_BATCH"] = String(options.batch ?? 50);
  process.env["LOOP_TEST_TRACKER"] = String(options.trackerEvery ?? 5 * 60_000);

  const turns: Array<Turn> = [];
  const threads = new Map<string, string>();
  /** Every turn started, by step, a turn started again included. */
  const starts: Array<string> = [];
  const stepOfTurn = new Map<string, string>();
  const interrupted = Promise.withResolvers<void>();
  const agents = WorkflowAgents.of({
    start: Effect.fn("test.agents.start")(function* (input) {
      // A step in `busy` finds the thread still at another step's turn, as the server refuses it.
      if (busy.has(input.origin.step)) {
        return yield* new WorkflowAgentError({
          reason: 'Thread thread-1 still has a turn of step "wake/1/0" queued or running.',
          final: true,
        });
      }
      if (refused.has(input.origin.step)) {
        return yield* new WorkflowAgentError({
          reason: "Thread thread-1 is archived.",
          final: true,
        });
      }
      const { runId, step } = input.origin;
      starts.push(step);
      stepOfTurn.set(input.key, step);
      if (!turns.some((turn) => turn.runId === runId && turn.step === step)) {
        turns.push({
          runId,
          step,
          role: input.origin.role,
          thread: input.thread,
          prompt: input.prompt,
          headline: input.headline,
        });
      }
      // Each new thread its own, the same again for a step started again.
      const made = threads.get(`${runId}/${step}`) ?? `thread-${threads.size + 1}`;
      if (input.thread === undefined) threads.set(`${runId}/${step}`, made);
      return yield* Effect.succeed({ threadId: input.thread ?? made, turnId: input.key });
    }),
    result: Effect.fn("test.agents.result")(function* (input) {
      const step = stepOfTurn.get(input.turnId) ?? "";
      const failure = failed.get(step);
      if (options.neverStarted?.has(step)) {
        return yield* Effect.succeed({
          ending: "failed" as const,
          detail: "failed: This provider's sign-in was still changing after 15 minutes.",
          reply: "",
          signInChanging: true,
          neverStarted: true,
        });
      }
      if (options.endless?.has(step)) {
        yield* Effect.promise(() => interrupted.promise);
        return { ending: "stopped" as const, detail: "interrupted", reply: "" };
      }
      const ended = failure !== undefined ? "failed" : stopped.has(step) ? "stopped" : "completed";
      return yield* Effect.succeed({
        ending: ended as "completed" | "failed" | "stopped",
        detail: failure ?? "",
        reply:
          options.replies?.(turns.findLast((turn) => turn.step === step)?.prompt ?? "") ?? "Noted.",
        output: undefined as never,
      });
    }),
    interrupt: Effect.fn("test.agents.interrupt")(function* () {
      interrupted.resolve();
      return yield* Effect.succeed("ended" as const);
    }),
  });
  /** Whether the tracker's listing fails for one of the project's scopes. */
  let unreadable = false;
  /** Whether the tracker refuses changes. */
  let unwritable = false;
  /** How the tracker takes a change of labels, when not as asked. */
  let labelling: "refuses" | "drops" | "keeps the last" | (() => void) | undefined;
  /** Set while the tracker answers no read, as when a server is about to go down: told of each. */
  let held: (() => void) | undefined;
  /** What the tracker waits for before it moves a ticket, and what it calls once it waits. */
  let moving: { readonly begun: () => void; readonly go: Promise<void> } | undefined;
  /** The test's tracker, by each ticket's web address. */
  const tracker = new Map<string, Ticket>();
  /** Puts a ticket in the tracker, as the owner or another tool would; its web address. */
  const file = (ticket: Omit<Ticket, "closed" | "labels"> & Partial<Ticket>) => {
    tracker.set(urlOf(ticket.key), { closed: false, labels: ["loop"], ...ticket });
    return urlOf(ticket.key);
  };
  const found = (address: unknown) => {
    const url = (address as { readonly url?: string }).url ?? "";
    const ticket = tracker.get(url);
    return ticket === undefined
      ? Effect.fail(new WorkflowForgeError({ reason: `No ticket at ${url}` }))
      : Effect.succeed(ticket);
  };
  const forge = WorkflowForge.of({
    ...unavailable,
    issues: {
      ...unavailable.issues,
      // The open tickets, for a setup that looks whether its first ticket is there.
      list: (query) =>
        Effect.succeed(
          options.projects === undefined
            ? []
            : [...tracker.values()]
                .filter(
                  (ticket) =>
                    !ticket.closed &&
                    (query.labels ?? []).every((label) => ticket.labels.includes(label)),
                )
                .map(detailOf),
        ),
      // The open tickets with every label asked for, in one page, as the watcher reads ready ones.
      listPage: (query) =>
        Effect.succeed({
          entries: [...tracker.values()]
            .filter(
              (ticket) =>
                !ticket.closed &&
                (query.labels ?? []).every((label) => ticket.labels.includes(label)),
            )
            .map(detailOf),
          cursors: undefined,
          complete: !unreadable,
          incomplete: unreadable,
        }),
      read: (address) =>
        Effect.suspend(() => {
          // The run is then about the ticket too, as the server's own read makes it.
          if (held === undefined) {
            return Effect.map(found(address), detailOf).pipe(
              Effect.tap((detail) => noteReference(issueReference(detail, detail))),
            );
          }
          held();
          return Effect.never;
        }),
      bound: (address) => Effect.map(found(address), (ticket) => ticket.unbound !== true),
      create: (input) =>
        Effect.sync(() => {
          const key = `GEN-${1900 + tracker.size + 1}`;
          const body = (options.keeps ?? String)(input.body ?? "");
          file({ key, title: input.title, body, labels: input.labels ?? [] });
          return { key, displayKey: key, url: urlOf(key) } as never;
        }),
      update: (address, change) =>
        Effect.flatMap(found(address), (ticket) => {
          if (unwritable) return Effect.fail(new WorkflowForgeError({ reason: "Read only." }));
          if (change.labels !== undefined && labelling !== undefined) {
            if (labelling === "refuses") {
              return Effect.fail(new WorkflowForgeError({ reason: "No such label." }));
            }
            if (labelling === "drops") return Effect.void;
            if (labelling === "keeps the last") {
              ticket.labels = change.labels.slice(-1);
              return Effect.void;
            }
            labelling();
            return Effect.never;
          }
          if (change.title !== undefined) ticket.title = change.title;
          if (change.body !== undefined) ticket.body = (options.keeps ?? String)(change.body);
          if (change.labels !== undefined) ticket.labels = change.labels;
          return Effect.void;
        }),
      setState: (address, name) =>
        Effect.flatMap(found(address), (ticket) => {
          if (unwritable) return Effect.fail(new WorkflowForgeError({ reason: "Read only." }));
          const hold = moving;
          if (hold === undefined) return Effect.succeed(ticket);
          hold.begun();
          return Effect.as(
            Effect.promise(() => hold.go),
            ticket,
          );
        }).pipe(
          Effect.flatMap((ticket) => {
            ticket.state = name;
            ticket.closed = STATES.some(
              (state) => state.name === name && state.category === "closed",
            );
            return Effect.void;
          }),
        ),
    },
  });
  const database = NodeSqliteClient.layer({ filename: NodePath.join(folder, "state.sqlite") });
  /** The loop's settings saved in the app, kept across the test server's lives. */
  const settings = WorkflowSettings.memoryStore();
  /** Changes a project's saved settings, or its switch, for the test server's next life. */
  const change = (fields: Record<string, Schema.Json>, name = "example", on?: boolean) =>
    Effect.gen(function* () {
      const last = (yield* settings.latest).get("loop");
      const entry = last?.values.entries[name];
      if (last === undefined || entry === undefined) {
        return yield* Effect.die(new Error("No settings are saved yet."));
      }
      const values = { ...entry.values, ...fields };
      const entries = { ...last.values.entries, [name]: { on: on ?? entry.on, values } };
      yield* settings.insert(
        "loop",
        last.version,
        { ...last.values, entries },
        { label: "A test" },
        null,
      );
    });
  /** Waits until a sleep of a minute is kept: its run says it rests a moment earlier. */
  const minuteKept = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const kept = sql`SELECT 1 FROM cluster_messages
      WHERE deliver_at > ${now} AND deliver_at <= ${now + 90_000}`;
    while ((yield* kept).length === 0) yield* Effect.sleep("50 millis");
  }).pipe(Effect.provide(database), Effect.orDie, Effect.timeout("30 seconds"));
  /** All that is kept for the pages, cards and messages, and between runs, as one text. */
  const kept = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'workflow%'`;
    const all = yield* Effect.forEach(tables, ({ name }) => sql`SELECT * FROM ${sql(name)}`);
    return all.flatMap((rows) => rows.flatMap((row) => Object.values(row).map(String))).join("\n");
  }).pipe(Effect.provide(database), Effect.orDie);
  /** Changes what the workflows' store holds at `key`, as time or another run would. */
  const store = (key: string, valueJson: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workflow_store (key, value_json, updated_at) VALUES (${key}, ${valueJson}, '')
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`;
    }).pipe(Effect.provide(database), Effect.orDie);
  const state = NodePath.join(folder, "state.sqlite");
  /** Takes the database as a server killed right now would leave it. */
  const snapshot = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    NodeFS.rmSync(`${state}.killed`, { force: true });
    yield* sql`VACUUM INTO ${`${state}.killed`}`;
  }).pipe(Effect.provide(database), Effect.orDie);
  /** Puts that back once no server runs, so all it kept since is gone. */
  const killed = Effect.sync(() => {
    for (const end of ["", "-wal", "-shm"]) NodeFS.rmSync(`${state}${end}`, { force: true });
    NodeFS.renameSync(`${state}.killed`, state);
  });
  /** Makes every sleep and time limit that is waited for due, for the test server's next life. */
  const wakeSleepers = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE cluster_messages SET deliver_at = 0 WHERE deliver_at IS NOT NULL`;
  }).pipe(Effect.provide(database), Effect.orDie);
  const serve = <A, E>(body: Effect.Effect<A, E, Workflows.Workflows>, module = MODULE) =>
    Effect.gen(function* () {
      const registry = yield* WorkflowSettings.makeRegistry(settings);
      const scope = { source: registry.source, declared: [] };
      const loaded = yield* Effect.orDie(
        loadDefinitions(module, ++lifetimes, undefined, undefined, scope),
      );
      if (saves) {
        yield* registry.accept("dispatching.ts", scope.declared);
        registry.service({
          runsUnderWay: () => Effect.succeed(0),
          changed: () => Effect.void,
          verify: () => Effect.undefined,
        });
      }
      return yield* Effect.scoped(
        Effect.provide(
          body,
          WorkflowEngine.layer(loaded).pipe(
            Layer.provide(Layer.succeed(WorkflowAgents, agents)),
            Layer.provide(Layer.succeed(WorkflowForge, forge)),
            Layer.provide(
              options.projects === undefined
                ? Layer.empty
                : Layer.succeed(WorkflowProjects, options.projects),
            ),
            Layer.provide(database),
            Layer.provide(PlatformCrypto.layer),
            Layer.orDie,
          ),
        ),
      );
    });
  let passes = 0;
  /** One pass of the watcher, as its timer would start it. */
  const watch = Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const { runId } = yield* workflows.start(
      "loop-dispatch-watch",
      { scheduledAt: `pass-${++passes}` },
      { idempotencyKey: `watch-${passes}` },
    );
    return yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
  });
  let looks = 0;
  /** Looks for Aristotle's nights, as its timer would, until none is left, and gives those read. */
  const nights = Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    for (;;) {
      const { runId } = yield* workflows.start(
        "loop-night-watch",
        { scheduledAt: `look-${++looks}` },
        { idempotencyKey: `night-watch-${looks}` },
      );
      const look = yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
      const begun = (yield* workflows.list({ limit: 100 })).filter(
        (run) => run.workflow === "loop-night",
      );
      const read = yield* Effect.forEach(begun, (run) =>
        workflows
          .waitFor(run.runId, (now) => now.endedAt !== null || now.status === "paused")
          // Three waits of a night, each of which can take the engine 10 seconds.
          .pipe(Effect.timeout("45 seconds")),
      );
      if (look.status === "skipped") return read;
    }
  });
  /** The newest dispatcher run. */
  const dispatcherRun = Effect.gen(function* () {
    const runs = yield* (yield* Workflows.Workflows).list({ limit: 100 });
    return runs.find((run) => run.workflow === "loop-dispatcher");
  });
  /** Waits until the dispatcher's run rests at `detail`: a wait for news, or the hourly cap's sleep. */
  const restsAt = (detail: string) =>
    Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const run = yield* dispatcherRun;
      if (run === undefined) return yield* Effect.die(new Error("No dispatcher run started."));
      return yield* workflows
        .waitFor(run.runId, (now) => now.status === "waiting" && now.detail === detail)
        .pipe(Effect.timeout("30 seconds"));
    });
  let tickets = 0;
  /** Starts a stand-in ticket run and waits until it is where `how` leaves it. */
  const ticket = (
    how: "end" | "fail" | "ask" | "twice" | "keep" | "unsettled" | "reviewed",
    title: string,
  ) =>
    Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const { runId } = yield* workflows.start(
        "stand-in-ticket",
        { how, title },
        { idempotencyKey: `loop/ticket/example/shop/${++tickets}/` },
      );
      return yield* workflows
        .waitFor(runId, (run) =>
          how === "end"
            ? run.status === "completed"
            : how === "fail"
              ? run.status === "paused"
              : run.status === "waiting" && (run.detail?.includes("/") ?? false),
        )
        .pipe(Effect.timeout("30 seconds"));
    });
  const run = <A, E>(program: Effect.Effect<A, E, Layer.Success<typeof NodeServices.layer>>) =>
    Effect.runPromise(Effect.provide(program, NodeServices.layer)).finally(() =>
      NodeFS.rmSync(folder, { recursive: true, force: true }),
    );
  return {
    tickets: tracker,
    /** Makes the listing leave out a scope it couldn't read, or read every one again. */
    unreadableListing: (now: boolean) => {
      unreadable = now;
    },
    /** Makes the tracker refuse changes, or take them again. */
    readOnly: (now: boolean) => {
      unwritable = now;
    },
    /** Makes the tracker refuse a change of labels, not keep all of it, or take it again. */
    labels: (how: "refuses" | "drops" | "keeps the last" | "takes") => {
      labelling = how === "takes" ? undefined : how;
    },
    /** Makes the tracker answer no change of labels; resolves once one waits. */
    hangLabels: () =>
      new Promise<void>((resolve) => {
        labelling = resolve;
      }),
    /** Makes the tracker wait with every move of a ticket until `go`; `begun` once one waits. */
    holdMoves: () => {
      const begun = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      moving = { begun: begun.resolve, go: go.promise };
      return { begun: begun.promise, go: go.resolve };
    },
    /** Makes the tracker answer no read from now on; resolves once one waits. */
    hang: () =>
      new Promise<void>((resolve) => {
        held = resolve;
      }),
    /** Makes it answer again. */
    answers: () => {
      held = undefined;
    },
    file,
    turns,
    starts,
    serve,
    watch,
    nights,
    restsAt,
    dispatcherRun,
    /** The versions of the loop's settings saved, newest first. */
    settings: settings.versions("loop", 50),
    change,
    kept,
    snapshot,
    killed,
    store,
    minuteKept,
    wakeSleepers,
    ticket,
    run,
    write,
    /** The database's file, for a test that runs more of the server on it. */
    database: state,
    migrate: Effect.provide(MIGRATIONS, database),
  };
};

export const wakes = (turns: ReadonlyArray<Turn>) =>
  turns.filter((turn) => turn.step.startsWith("wake/"));
