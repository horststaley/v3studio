import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

const CONFIG = {
  providers: [],
  settings: {},
  environment: { capabilities: {} },
} as unknown as ServerConfig;
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const loaded = (revision: number): WorkflowRunsSnapshot => ({
  workflows: [],
  runs: [],
  questions: [],
  definition: { revision, problem: null } as NonNullable<WorkflowRunsSnapshot["definition"]>,
});

describe("workflowSettingsChoices", () => {
  it.live("lists a repository's folders again once a save changed the settings", () =>
    Effect.gen(function* () {
      const live = yield* SubscriptionRef.make(loaded(1));
      let folder = "old";
      let asked = 0;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        [WS_METHODS.workflowsSubscribe]: () => SubscriptionRef.changes(live),
        [WS_METHODS.workflowSettingsChoices]: () =>
          Effect.sync(() => {
            asked += 1;
            return { choices: [{ value: folder, label: folder }], problem: null };
          }),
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
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      });
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state,
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(
            EnvironmentServers.EnvironmentServers,
            {} as unknown as EnvironmentServers.EnvironmentServers["Service"],
          ),
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            followStream: (_environmentId, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            stateChanges: () => SubscriptionRef.changes(state),
          } as Partial<
            EnvironmentRegistry.EnvironmentRegistry["Service"]
          > as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(CONFIG),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (made) =>
        Effect.sync(() => made.dispose()),
      );
      const { environmentId } = TARGET;
      // The settings page follows the runs list all along; a picker reads only while it is open.
      const runs = atoms.workflowsLive({ environmentId, input: {} });
      registry.mount(runs);
      const seen = (revision: number) =>
        AtomRegistry.toStream(registry, runs).pipe(
          Stream.filter(
            (at) => at._tag === "Success" && at.value.definition?.revision === revision,
          ),
          Stream.runHead,
        );
      const open = Effect.scoped(
        Effect.gen(function* () {
          const atom = atoms.workflowSettingsChoices({
            environmentId,
            input: {
              from: "folders",
              settings: "loop",
              entry: "app",
              field: "folders",
              search: "",
            },
          });
          yield* Effect.acquireRelease(
            Effect.sync(() => registry.mount(atom)),
            (unmount) => Effect.sync(unmount),
          );
          const read = yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          return read.choices.map(({ value }) => value);
        }),
      );

      yield* seen(1);
      expect(yield* open).toEqual(["old"]);
      expect(yield* open).toEqual(["old"]);
      expect(asked).toBe(1);

      folder = "new";
      yield* SubscriptionRef.set(live, loaded(2));
      yield* seen(2);
      expect(yield* open).toEqual(["new"]);
      expect(asked).toBe(2);
    }),
  );
});
