import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeCli } from "../binCli.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import { cloudCliOAuthConfig, hasCloudPublicConfig, relayUrlConfig } from "./publicConfig.ts";
import * as SecretsWithoutConnect from "./secretsWithoutConnect.ts";

// V3 Studio has no T3 Connect: nothing a user sets turns it on (GEN-33).
const connectSettings = ConfigProvider.layer(
  ConfigProvider.fromEnv({
    env: {
      T3CODE_RELAY_URL: "https://relay.example.test",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
    },
  }),
);

const managedPolicy = ManagedPolicy.layer.pipe(
  Layer.provide([NodeServices.layer, NodeCrypto.layer]),
);

it.effect("reads no relay URL or Clerk sign-in, even with T3 Connect's settings set", () =>
  Effect.gen(function* () {
    assert.isFalse(hasCloudPublicConfig);
    const relayUrl = yield* relayUrlConfig.pipe(Effect.flip);
    assert.include(relayUrl.message, "V3 Studio has no T3 Connect");
    const signIn = yield* cloudCliOAuthConfig.pipe(Effect.flip);
    assert.include(signIn.message, "V3 Studio has no T3 Connect");
  }).pipe(Effect.provide(connectSettings)),
);

it.effect("refuses T3 Connect in the running server's policy", () =>
  Effect.gen(function* () {
    const policy = yield* ManagedPolicy.ManagedPolicy;
    assert.isFalse(ManagedLimits.allowsConnect(policy));
  }).pipe(Effect.provide(managedPolicy)),
);

it.effect("has no connect command", () =>
  Effect.gen(function* () {
    // Fully loaded, as the CLI is for `--help` and for each command it runs.
    const cli = yield* makeCli();
    const names = cli.subcommands.flatMap((group) => group.commands.map((command) => command.name));
    assert.include(names, "pair");
    assert.notInclude(names, "connect");
  }),
);

// A data folder that still holds a link, as a failed startup unlink or a copy would leave it.
const linkedSecrets = Layer.succeed(
  ServerSecretStore.ServerSecretStore,
  ServerSecretStore.ServerSecretStore.of({
    get: () => Effect.succeedSome(new TextEncoder().encode("stored")),
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: () => Effect.void,
  }),
);
const readSecrets = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return {
    relayUrl: yield* secrets.get(RELAY_URL_SECRET),
    link: yield* Effect.forEach(
      [
        RELAY_URL_SECRET,
        RELAY_ISSUER_SECRET,
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        PUBLISH_AGENT_ACTIVITY_SECRET,
        HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        CLOUD_MINT_PUBLIC_KEY,
      ],
      (name) =>
        secrets.get(name).pipe(Effect.map((value) => [name, Option.isSome(value)] as const)),
    ),
    other: yield* secrets.get("server-signing-key"),
  };
});

it.effect("hides a stored relay link from the services that would use it", () =>
  Effect.gen(function* () {
    const read = yield* readSecrets;
    assert.deepStrictEqual(
      read.link.filter(([, found]) => found),
      [],
    );
    assert.isTrue(Option.isSome(read.other));
  }).pipe(
    Effect.provide(
      SecretsWithoutConnect.layer.pipe(Layer.provide(linkedSecrets), Layer.provide(managedPolicy)),
    ),
  ),
);

it.effect(
  "leaves the stored link readable where a policy allows Connect, as upstream's tests run",
  () =>
    Effect.gen(function* () {
      const read = yield* readSecrets;
      assert.isTrue(Option.isSome(read.relayUrl));
    }).pipe(
      Effect.provide(
        SecretsWithoutConnect.layer.pipe(
          Layer.provide(linkedSecrets),
          Layer.provide(ManagedPolicy.layerTest()),
        ),
      ),
    ),
);
