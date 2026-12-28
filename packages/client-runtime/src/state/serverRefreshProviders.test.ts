import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

// A signed-in session that may read, without the HTTP fetch that loads a real one.
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
vi.mock(import("./session.ts"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: sessions,
    })) as never,
  };
});

const CONFIG = { providers: [], settings: {} } as unknown as ServerConfig;
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

describe("refreshProviders", () => {
  it.effect("sends Check agents now while a plain provider refresh is still running", () =>
    Effect.gen(function* () {
      const requested = yield* Queue.unbounded<{ readonly checkForUpdates?: boolean }>();
      const release = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        [WS_METHODS.serverRefreshProviders]: (input: { readonly checkForUpdates?: boolean }) =>
          Queue.offer(requested, input).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ providers: [] }),
          ),
      } as unknown as WsRpcProtocolClient;
      const session: RpcSession = {
        client,
        initialConfig: Effect.succeed(CONFIG),
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          // A refresh with no instance reads only these two.
          Layer.succeed(EnvironmentServers.EnvironmentServers, {
            subscription: {},
            registrationToken: () => Effect.succeed(0),
          } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(CONFIG),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      registry.set(
        sessions(TARGET.environmentId),
        AsyncResult.success({
          authenticated: true,
          auth: {
            policy: "remote-reachable" as const,
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        } as AuthSessionState),
      );
      const refresh = (input: { readonly checkForUpdates?: boolean }) =>
        Effect.forkChild(
          Effect.exit(
            atoms.refreshProviders.run(registry, { environmentId: TARGET.environmentId, input }),
          ),
          { startImmediately: true },
        );

      // As on opening the Welcome page; the user then presses Check agents now.
      const plain = yield* refresh({});
      expect((yield* Queue.take(requested)).checkForUpdates).toBeUndefined();
      const check = yield* refresh({ checkForUpdates: true });
      expect((yield* Queue.take(requested)).checkForUpdates).toBe(true);

      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(plain)).toMatchObject({ _tag: "Success" });
      expect(yield* Fiber.join(check)).toMatchObject({ _tag: "Success" });
    }),
  );
});
