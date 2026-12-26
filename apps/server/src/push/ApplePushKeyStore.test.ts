// oxlint-disable effecttsgo/node-builtin-import -- The test makes its own push key.
import * as NodeCrypto from "node:crypto";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { clearKey, readKey, setKey } from "./ApplePushKeyStore.ts";

const secrets = ServerSecretStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-push-key-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
);

// A made-up key, made here and never Apple's.
const pem = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

describe("ApplePushKeyStore", () => {
  it.effect("keeps a key until it is cleared, and refuses what isn't one", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* readKey)).toBe(true);
      const refused = yield* setKey({
        pem: "not a key",
        keyId: "TESTKEY123",
        teamId: "TEAMTEST12",
      }).pipe(Effect.flip);
      expect(refused.message).toContain("not a private key");
      const rsa = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      expect(
        (yield* setKey({ pem: rsa, keyId: "TESTKEY123", teamId: "TEAMTEST12" }).pipe(Effect.flip))
          .message,
      ).toContain("P-256");
      expect(
        (yield* setKey({ pem, keyId: "short", teamId: "TEAMTEST12" }).pipe(Effect.flip)).message,
      ).toContain("key ID");

      yield* setKey({ pem, keyId: "TESTKEY123", teamId: "TEAMTEST12" });
      const key = yield* readKey;
      expect(Option.map(key, ({ keyId, teamId }) => ({ keyId, teamId }))).toEqual(
        Option.some({ keyId: "TESTKEY123", teamId: "TEAMTEST12" }),
      );

      yield* clearKey;
      expect(Option.isNone(yield* readKey)).toBe(true);
    }).pipe(Effect.provide(secrets)),
  );
});
