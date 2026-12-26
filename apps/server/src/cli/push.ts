import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ApplePushKeyStore from "../push/ApplePushKeyStore.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

/** The key lives in this environment's secrets folder, which the running server reads per push. */
const withSecrets = Effect.fn("push.withSecrets")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: Effect.Effect<
    A,
    E,
    | ServerSecretStore.ServerSecretStore
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* run.pipe(
    Effect.catchIf(Schema.is(ApplePushKeyStore.ApplePushKeyError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const setKeyCommand = Command.make("set-key", {
  ...authLocationFlags,
  keyFile: Flag.String("key-file").pipe(
    Flag.withDescription("The AuthKey_<key id>.p8 file Apple gave when you made the push key."),
  ),
  keyId: Flag.String("key-id").pipe(Flag.withDescription("The key's 10-character Key ID.")),
  teamId: Flag.String("team-id").pipe(
    Flag.withDescription("Your Apple Developer Team ID, 10 characters."),
  ),
}).pipe(
  Command.withDescription(
    "Keep an Apple push key in this server's secrets, so it can tell paired iPhones when a workflow question waits.",
  ),
  Command.withHandler((flags) =>
    withSecrets(
      flags,
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pem = yield* fileSystem.readFileString(path.resolve(flags.keyFile)).pipe(
          Effect.mapError(
            (cause) =>
              new ApplePushKeyStore.ApplePushKeyError({
                problem: `Could not read ${flags.keyFile}: ${cause.message}`,
              }),
          ),
        );
        yield* ApplePushKeyStore.setKey({ pem, keyId: flags.keyId, teamId: flags.teamId });
        const config = yield* ServerConfig.ServerConfig;
        yield* Console.log(
          `Push key ${flags.keyId} is set in ${config.secretsDir}. The server uses it from its next push; you can delete ${flags.keyFile} now.`,
        );
      }),
    ),
  ),
);

const statusCommand = Command.make("status", { ...authLocationFlags }).pipe(
  Command.withDescription("Say whether a push key is set, and which, without printing it."),
  Command.withHandler((flags) =>
    withSecrets(
      flags,
      Effect.gen(function* () {
        const key = yield* ApplePushKeyStore.readKey;
        yield* Console.log(
          Option.isNone(key)
            ? "No push key is set. This server sends no notifications."
            : `Push key ${key.value.keyId} of team ${key.value.teamId} is set.`,
        );
      }),
    ),
  ),
);

const clearKeyCommand = Command.make("clear-key", { ...authLocationFlags }).pipe(
  Command.withDescription("Remove the push key. The server stops sending notifications."),
  Command.withHandler((flags) =>
    withSecrets(
      flags,
      Effect.gen(function* () {
        yield* ApplePushKeyStore.clearKey;
        yield* Console.log("The push key is removed.");
      }),
    ),
  ),
);

export const pushCommand = Command.make("push").pipe(
  Command.withDescription("Notifications to paired iPhones, sent through Apple's push service."),
  Command.withSubcommands([setKeyCommand, statusCommand, clearKeyCommand]),
);
