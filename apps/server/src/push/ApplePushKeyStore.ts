// oxlint-disable effecttsgo/node-builtin-import -- Reads the key as a crypto KeyObject, which signing takes.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { ApplePushKey } from "./ApplePush.ts";

/** The secret's name: `apple-push-key.bin` in the server's secrets folder. */
const APPLE_PUSH_SECRET = "apple-push-key";

const APPLE_ID = /^[A-Z0-9]{10}$/;

const StoredKey = Schema.Struct({
  keyId: Schema.String,
  teamId: Schema.String,
  privateKey: Schema.String,
});
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredKey));
const encodeStored = Schema.encodeSync(Schema.fromJsonString(StoredKey));

export class ApplePushKeyError extends Schema.TaggedError<ApplePushKeyError>()(
  "ApplePushKeyError",
  { problem: Schema.String },
) {
  override get message() {
    return this.problem;
  }
}

/** The key Apple gave as an `AuthKey_<key id>.p8` file: a P-256 private key in PEM. */
const readPrivateKey = (pem: string) =>
  Effect.try({
    try: () => NodeCrypto.createPrivateKey(pem),
    catch: () =>
      new ApplePushKeyError({
        problem: "That file is not a private key Apple's push key file holds.",
      }),
  }).pipe(
    Effect.filterOrFail(
      (key) =>
        key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1",
      () =>
        new ApplePushKeyError({
          problem: "That key is not an Apple push key: Apple's are P-256 elliptic-curve keys.",
        }),
    ),
  );

/** Checks a key, its key ID and team ID, and keeps them in the server's secrets. */
export const setKey = Effect.fn("ApplePushKeyStore.setKey")(function* (input: {
  readonly pem: string;
  readonly keyId: string;
  readonly teamId: string;
}) {
  if (!APPLE_ID.test(input.keyId)) {
    return yield* new ApplePushKeyError({ problem: "A key ID is 10 capital letters and digits." });
  }
  if (!APPLE_ID.test(input.teamId)) {
    return yield* new ApplePushKeyError({ problem: "A Team ID is 10 capital letters and digits." });
  }
  yield* readPrivateKey(input.pem);
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stored = encodeStored({ keyId: input.keyId, teamId: input.teamId, privateKey: input.pem });
  yield* secrets.set(APPLE_PUSH_SECRET, new TextEncoder().encode(stored));
});

export const clearKey = Effect.flatMap(ServerSecretStore.ServerSecretStore, (secrets) =>
  secrets.remove(APPLE_PUSH_SECRET),
);

/** The key now, read each time so a key set while the server runs is used without a restart. */
export const readKey: Effect.Effect<
  Option.Option<ApplePushKey>,
  never,
  ServerSecretStore.ServerSecretStore
> = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = yield* secrets.get(APPLE_PUSH_SECRET).pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(bytes)) return Option.none();
  const stored = decodeStored(new TextDecoder().decode(bytes.value));
  if (Option.isNone(stored)) {
    yield* Effect.logWarning(
      `The server's ${APPLE_PUSH_SECRET} secret does not read; set it again.`,
    );
    return Option.none();
  }
  return yield* readPrivateKey(stored.value.privateKey).pipe(
    Effect.map((privateKey) =>
      Option.some({ keyId: stored.value.keyId, teamId: stored.value.teamId, privateKey }),
    ),
    Effect.catch((error) => Effect.logWarning(error.message).pipe(Effect.as(Option.none()))),
  );
});
