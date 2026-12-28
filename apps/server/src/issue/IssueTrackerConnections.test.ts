import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");

const unexpectedTrackerCall = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to StandaloneIssueTrackerApi.${method}`));

const linear = {
  kind: LINEAR,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "API key", helpUrl: null },
  },
  getViewer: unexpectedTrackerCall("getViewer"),
  listIssues: unexpectedTrackerCall("listIssues"),
  getIssue: unexpectedTrackerCall("getIssue"),
  getComments: unexpectedTrackerCall("getComments"),
  parseIssueUrl: () => null,
} satisfies Omit<StandaloneIssueTrackerApi, "probeCredential">;

const readSecrets = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const entries = yield* fileSystem.readDirectory(config.secretsDir);
  const decoder = new TextDecoder();
  const pairs = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith(".bin")).toSorted(),
    (entry) =>
      fileSystem
        .readFile(path.join(config.secretsDir, entry))
        .pipe(Effect.map((bytes) => [entry.slice(0, -4), decoder.decode(bytes)] as const)),
  );
  return Object.fromEntries(pairs);
});

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    let probing = Deferred.makeUnsafe<void>();
    let released = Deferred.makeUnsafe<void>();
    const tracker: StandaloneIssueTrackerApi = {
      ...linear,
      probeCredential: ({ token }) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    };
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-issue-tracker-connections-test-",
    });
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          configLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(yield* readSecrets).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(Object.keys(yield* readSecrets)).toHaveLength(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect(Object.keys(yield* readSecrets)).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // Disconnecting the first account during a replacement probe rejects the stale write,
      // and a failed binding clear restores the removed credential.
      probing = Deferred.makeUnsafe<void>();
      released = Deferred.makeUnsafe<void>();
      const replacingPrimary = yield* connections
        .connect({ tracker: LINEAR, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacingPrimary))).toMatchObject({
        detail: "This account was disconnected while checking the credential.",
      });
      expect(yield* readSecrets).toEqual({});

      yield* connections.connect({ tracker: LINEAR, token: "work" });
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: null }));
      expect(yield* readSecrets).toEqual({ "issue-tracker-bGluZWFy-token": "work" });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(Object.keys(yield* readSecrets)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps what running work began with when a credential can't be removed", () => {
    const denied = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "readFile",
    });
    let removable = false;
    const tracker: StandaloneIssueTrackerApi = {
      ...linear,
      probeCredential: unexpectedTrackerCall("probeCredential"),
    };
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
          Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.map(ServerSecretStore.ServerSecretStore, (secrets) =>
              ServerSecretStore.ServerSecretStore.of({
                ...secrets,
                get: () =>
                  Effect.fail(
                    new ServerSecretStore.SecretStoreReadError({
                      resource: "the key",
                      cause: denied,
                    }),
                  ),
                remove: () =>
                  removable
                    ? Effect.void
                    : Effect.fail(
                        new ServerSecretStore.SecretStoreRemoveError({
                          resource: "the key",
                          cause: denied,
                        }),
                      ),
              }),
            ),
          ).pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-issue-tracker-denied-test-" }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
      const [stayed, moved] = ["stayed" as ProjectId, "moved" as ProjectId];
      const binding = { tracker: LINEAR, scope: "ENG" };
      for (const projectId of [stayed, moved]) {
        yield* bindings.set({ projectId, binding, updatedAt: "1969-01-01T00:00:00.000Z" });
      }
      yield* bindings.set({
        projectId: moved,
        binding: { tracker: BuiltInIssueTracker.KIND, scope: "ENG" },
        updatedAt: "1969-03-01T00:00:00.000Z",
      });
      const whenItBegan = bindings
        .list()
        .pipe(
          Effect.provideService(
            IssueTrackerBindings.BindingsAsOf,
            Effect.succeed("1969-02-01T00:00:00.000Z"),
          ),
          Effect.map(Object.fromEntries),
        );

      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: null }));
      expect(yield* whenItBegan).toEqual({ stayed: binding, moved: binding });

      // Once it's gone nobody can read with it, and such work still doesn't change trackers.
      removable = true;
      yield* connections.connect({ tracker: LINEAR, token: null });
      const refused = { ...binding, accountId: "disconnected" };
      expect(yield* whenItBegan).toEqual({ stayed: refused, moved: refused });
      expect((yield* bindings.list()).has(stayed)).toBe(false);

      // Linked to the tracker again, the project's work goes on with the account it has now.
      const again = { projectId: stayed, binding, updatedAt: "1971-01-01T00:00:00.000Z" };
      yield* bindings.set(again);
      expect(yield* whenItBegan).toEqual({ stayed: binding, moved: refused });
      expect(yield* bindings.pastAccounts(moved, LINEAR)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows the server's own tracker connected, with no credential to read or save", () => {
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.effect(
            IssueTrackerRegistry.IssueTrackerRegistry,
            Effect.map(BuiltInIssueTracker.make, (builtIn) =>
              IssueTrackerRegistry.fromTrackers([builtIn]),
            ),
          ),
          Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.map(ServerSecretStore.ServerSecretStore, (secrets) =>
              ServerSecretStore.ServerSecretStore.of({
                ...secrets,
                get: () => Effect.die("The built-in tracker has no credential to read."),
                set: () => Effect.die("The built-in tracker has no credential to save."),
                remove: () => Effect.die("The built-in tracker has no credential to remove."),
              }),
            ),
          ).pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-issue-tracker-built-in-test-" }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      expect((yield* connections.list).trackers).toMatchObject([
        {
          tracker: BuiltInIssueTracker.KIND,
          builtIn: true,
          connected: true,
          account: "V3 Studio",
          scopes: [{ key: "GEN", name: "GEN" }],
        },
      ]);
      expect(
        yield* Effect.flip(connections.connect({ tracker: BuiltInIssueTracker.KIND, token: "x" })),
      ).toMatchObject({ detail: "V3 Studio is part of this server and needs no credential." });
      yield* connections.bindProject({
        projectId: "archimedes" as ProjectId,
        binding: { tracker: BuiltInIssueTracker.KIND, scope: "GEN" },
      });
      expect((yield* connections.list).bindings).toEqual({
        archimedes: { tracker: BuiltInIssueTracker.KIND, scope: "GEN" },
      });
    }).pipe(Effect.provide(layer));
  });
});
