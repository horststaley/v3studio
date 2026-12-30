import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PackageSearchResult } from "@t3tools/contracts/projectSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorkflowRunStartInput } from "@t3tools/contracts/workflow";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import { createToolSearchAtoms } from "./toolSearch.ts";

const ENVIRONMENT_ID = EnvironmentId.make("tool-environment");
const FOUND: PackageSearchResult = {
  packages: [{ name: "xvfb", summary: "A display" }],
  more: false,
};

/** A server whose searches end on the third look, each with the next of `answers`. */
const makeHarness = Effect.fnUntraced(function* (
  answers: ReadonlyArray<PackageSearchResult | null>,
) {
  const started: WorkflowRunStartInput[] = [];
  const runs: string[] = [];
  const asked: string[] = [];
  let looks = 0;
  let drops = false;
  const session = {
    client: {
      [WS_METHODS.workflowsStart]: (input: WorkflowRunStartInput) =>
        Effect.sync(() => {
          started.push(input);
          if (!runs.includes(input.idempotencyKey)) runs.push(input.idempotencyKey);
          return { runId: input.idempotencyKey };
        }),
      [WS_METHODS.workflowsGet]: ({ runId }: { readonly runId: string }) =>
        Effect.suspend(() => {
          if (drops) {
            drops = false;
            return Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "socket closed",
                  cause: new Error("socket closed"),
                }),
              }),
            );
          }
          const ended = ++looks % 3 === 0;
          return Effect.succeed({
            run: { status: ended ? "skipped" : "running", endedAt: ended ? "now" : null },
            steps: ended ? [{ name: "search", result: answers[runs.indexOf(runId)] }] : [],
          });
        }),
    },
  } as unknown as RpcSession;
  const sessions = yield* SubscriptionRef.make(Option.some(session));
  const supervisor = {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session: sessions,
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
        authorize: (_environmentId: EnvironmentId, method: string) =>
          Effect.sync(() => void asked.push(method)),
      } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
      SecureRandom.layerWebCrypto,
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atom = createToolSearchAtoms(runtime)({
    environmentId: ENVIRONMENT_ID,
    input: { query: "display" },
  });
  const read = Effect.gen(function* () {
    const reading = yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    return yield* Fiber.join(reading);
  });
  const reconnect = SubscriptionRef.set(sessions, Option.some({ ...session }));
  const drop = () => {
    drops = true;
  };
  return { started, runs, asked, registry, atom, read, reconnect, drop, looks: () => looks };
});

describe("a search for tools", () => {
  it.effect("is one run, with the owner's right to start it, however often it is shown", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness([FOUND]);
      expect(yield* h.read).toEqual(FOUND);
      expect(yield* h.read).toEqual(FOUND);
      // What asks again by itself, such as a new connection, gets the answer that is there.
      h.registry.refresh(h.atom);
      expect(yield* h.read).toEqual(FOUND);
      expect(h.started).toEqual([
        {
          workflow: "loop-package-search",
          payload: { query: "display" },
          idempotencyKey: expect.any(String),
        },
      ]);
      expect(h.asked).toContain(WS_METHODS.workflowsStart);
      expect(h.looks()).toBe(3);
    }),
  );

  it.effect("says when the list can't be read, and a second try is a new run", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness([null, FOUND]);
      expect((yield* Effect.flip(h.read)).message).toBe("The list of tools can't be read now.");
      h.registry.refresh(h.atom);
      expect(yield* h.read).toEqual(FOUND);
      expect(h.runs).toHaveLength(2);
    }),
  );

  it.effect("goes on with its run after a new connection", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness([FOUND]);
      const reading = yield* Effect.forkChild(h.read);
      yield* TestClock.adjust("600 millis");
      expect(h.looks()).toBe(2);
      yield* h.reconnect;
      expect(yield* Fiber.join(reading)).toEqual(FOUND);
      expect(h.started).toHaveLength(2);
      expect(h.runs).toHaveLength(1);
    }),
  );

  it.effect("goes on with its run after the socket closed under it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness([FOUND]);
      h.drop();
      yield* Effect.flip(h.read);
      h.registry.refresh(h.atom);
      expect(yield* h.read).toEqual(FOUND);
      expect(h.started).toHaveLength(2);
      expect(h.runs).toHaveLength(1);
    }),
  );
});
