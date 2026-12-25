import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as BuiltInIssueBackup from "../issue/BuiltInIssueBackup.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

/**
 * The tickets live in this environment's database, which runs one write at a time, so these
 * commands work whether or not its server is running.
 */
const withTicketDatabase = Effect.fn("tickets.withTicketDatabase")(function* <A>(
  flags: CliAuthLocationFlags,
  run: Effect.Effect<
    A,
    BuiltInIssueBackup.TicketBackupError | PlatformError.PlatformError,
    SqlClient.SqlClient | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  >,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  // Logs stay quiet: an export without a file goes to stdout.
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* run.pipe(
    Effect.catchTags({
      TicketBackupError: (error) => Effect.fail(new CliError.UserError({ cause: error.message })),
      PlatformError: (error) => Effect.fail(new CliError.UserError({ cause: error.message })),
    }),
    Effect.provide(
      SqlitePersistence.layerCliConfig.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const resolveFile = (file: string) => Effect.map(Path.Path, (path) => path.resolve(file));

const exportCommand = Command.make("export", {
  ...authLocationFlags,
  file: Argument.String("file").pipe(
    Argument.withDescription("Where to write the backup. Without one, it goes to stdout."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Write every V3 Studio ticket, with its comments and history, to one JSON file.",
  ),
  Command.withHandler((flags) =>
    withTicketDatabase(
      flags,
      Effect.gen(function* () {
        const backup = yield* BuiltInIssueBackup.exportTickets;
        const text = yield* BuiltInIssueBackup.formatTicketBackup(backup);
        if (Option.isNone(flags.file)) return yield* Console.log(text.trimEnd());
        const target = yield* resolveFile(flags.file.value);
        yield* (yield* FileSystem.FileSystem).writeFileString(target, text);
        yield* Console.log(
          `Wrote ${count(backup.issues.length, "ticket", "tickets")} in ${count(backup.scopes.length, "prefix", "prefixes")} to ${target}.`,
        );
      }),
    ),
  ),
);

const importCommand = Command.make("import", {
  ...authLocationFlags,
  file: Argument.String("file").pipe(
    Argument.withDescription("A file from `tickets export` or the daily backup."),
  ),
}).pipe(
  Command.withDescription(
    "Restore V3 Studio tickets from a backup. A ticket whose key is already in use is left as it is.",
  ),
  Command.withHandler((flags) =>
    withTicketDatabase(
      flags,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const source = yield* resolveFile(flags.file);
        const backup = yield* BuiltInIssueBackup.parseTicketBackup(
          yield* fs.readFileString(source),
        );
        const { imported, skipped } = yield* BuiltInIssueBackup.importTickets(backup);
        yield* Console.log(
          `Imported ${count(imported.length, "ticket", "tickets")} from ${source}.`,
        );
        if (skipped.length > 0) {
          yield* Console.log(
            `Left ${skipped.length} as they are, because their keys are in use here: ${skipped.join(", ")}.`,
          );
        }
      }),
    ),
  ),
);

export const ticketsCommand = Command.make("tickets").pipe(
  Command.withDescription(
    "Back up and restore V3 Studio's own tickets. The server also writes a backup each day to backups/tickets beside its database.",
  ),
  Command.withSubcommands([exportCommand, importCommand]),
);
