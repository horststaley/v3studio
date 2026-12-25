// A test V3 Studio for a project's dispatcher: the server's own loader and engine on a throwaway
// database, a stub agent for its thread, and stand-in ticket runs that end, fail or ask.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  WorkflowAgentError,
  WorkflowAgents,
} from "../../../apps/server/src/workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../../apps/server/src/workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../../../apps/server/src/workflows/WorkflowForge.ts";
import { loadDefinitions } from "../../../apps/server/src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { MIGRATIONS } from "./harness.ts";

const HERE = import.meta.dirname;
const MODULE = NodePath.join(HERE, "dispatching.ts");

interface Turn {
  readonly step: string;
  readonly role: string | undefined;
  readonly thread: string | undefined;
  readonly prompt: string;
}

let lifetimes = 3000;

/** A test server's life: `body` runs with its workflows, on a database kept across restarts. */
export const world = (
  dispatcher: { readonly runs: number; readonly wakes: number } | undefined,
  busy: ReadonlySet<string> = new Set(),
) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-dispatcher-"));
  NodeFS.cpSync(NodePath.join(HERE, "..", "briefs.example"), NodePath.join(folder, "briefs"), {
    recursive: true,
  });
  const example = JSON.parse(
    NodeFS.readFileSync(NodePath.join(HERE, "..", "projects.example.json"), "utf8"),
  ) as { projects: { example: Record<string, unknown> } };
  const write = (on: typeof dispatcher) =>
    NodeFS.writeFileSync(
      NodePath.join(folder, "projects.json"),
      JSON.stringify({
        warden: { port: 1 },
        github: {
          api: "http://127.0.0.1:1",
          app: { client_id: "Iv-test", private_key: "none.pem", installation: 1 },
          gate_app: "loop-gate[bot]",
        },
        projects: {
          example: {
            ...example.projects.example,
            project: "project-1",
            repo: "example/shop",
            briefs: NodePath.join(folder, "briefs"),
            checkout: undefined,
            worktrees: undefined,
            ...(on === undefined ? {} : { dispatcher: on }),
          },
        },
      }),
    );
  write(dispatcher);
  process.env["LOOP_PROJECTS"] = NodePath.join(folder, "projects.json");

  const turns: Array<Turn> = [];
  const agents = WorkflowAgents.of({
    start: Effect.fn("test.agents.start")(function* (input) {
      // A step in `busy` finds the thread still at another step's turn, as the server refuses it.
      if (busy.has(input.origin.step)) {
        return yield* new WorkflowAgentError({
          reason: 'Thread thread-1 still has a turn of step "wake/1/0" queued or running.',
          final: true,
        });
      }
      if (!turns.some((turn) => turn.step === input.origin.step)) {
        turns.push({
          step: input.origin.step,
          role: input.origin.role,
          thread: input.thread,
          prompt: input.prompt,
        });
      }
      return yield* Effect.succeed({ threadId: input.thread ?? "thread-1", turnId: input.key });
    }),
    result: Effect.fn("test.agents.result")(function* () {
      return yield* Effect.succeed({
        ending: "completed" as const,
        detail: "",
        reply: "Noted.",
        output: undefined as never,
      });
    }),
    interrupt: Effect.fn("test.agents.interrupt")(function* () {
      return yield* Effect.succeed("ended" as const);
    }),
  });
  const forge = WorkflowForge.of({
    ...unavailable,
    issues: { ...unavailable.issues, list: () => Effect.succeed([]) },
  });
  const database = NodeSqliteClient.layer({ filename: NodePath.join(folder, "state.sqlite") });
  const serve = <A, E>(body: Effect.Effect<A, E, Workflows.Workflows>) =>
    Effect.gen(function* () {
      const loaded = yield* Effect.orDie(loadDefinitions(MODULE, ++lifetimes));
      return yield* Effect.scoped(
        Effect.provide(
          body,
          WorkflowEngine.layer(loaded).pipe(
            Layer.provide(Layer.succeed(WorkflowAgents, agents)),
            Layer.provide(Layer.succeed(WorkflowForge, forge)),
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
  const ticket = (how: "end" | "fail" | "ask" | "unsettled", title: string) =>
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
    turns,
    serve,
    watch,
    restsAt,
    ticket,
    run,
    write,
    migrate: Effect.provide(MIGRATIONS, database),
  };
};

export const wakes = (turns: ReadonlyArray<Turn>) =>
  turns.filter((turn) => turn.step.startsWith("wake/"));
