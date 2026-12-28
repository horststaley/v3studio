import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import { ticketFilesIn } from "@t3tools/shared/ticketFiles";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as BuiltInIssueBackup from "../issue/BuiltInIssueBackup.ts";
import { copyTicketFiles, TICKET_FILES } from "../issue/ticketFiles.ts";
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
    Effect.mapError((error) => new CliError.UserError({ cause: error.message })),
    Effect.provide(
      SqlitePersistence.layerCliConfig.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const files = (n: number) => count(n, "file", "files");

/** The folder a backup's files are in, beside it. */
const filesBeside = (file: string) =>
  Effect.map(Path.Path, (path) => path.join(path.dirname(file), TICKET_FILES));

const resolveFile = (file: string) => Effect.map(Path.Path, (path) => path.resolve(file));

const exportCommand = Command.make("export", {
  ...authLocationFlags,
  file: Argument.String("file").pipe(
    Argument.withDescription("Where to write the backup. Without one, it goes to stdout."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Write every V3 Studio ticket, with its comments and history, to one JSON file, and the files they show to a `ticket-files` folder beside it.",
  ),
  Command.withHandler((flags) =>
    withTicketDatabase(
      flags,
      Effect.gen(function* () {
        const backup = yield* BuiltInIssueBackup.exportTickets;
        const text = yield* BuiltInIssueBackup.formatTicketBackup(backup);
        const shown = BuiltInIssueBackup.ticketTexts(backup.issues);
        if (Option.isNone(flags.file)) {
          if (shown.some((body) => ticketFilesIn(body).length > 0)) {
            yield* Console.error(
              "The pictures and files of these tickets are left out. Name a file to write them beside it.",
            );
          }
          return yield* Console.log(text.trimEnd());
        }
        const target = yield* resolveFile(flags.file.value);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const folder = yield* filesBeside(target);
        const { copied, missing } = yield* copyTicketFiles(shown, attachmentsDir, folder);
        yield* (yield* FileSystem.FileSystem).writeFileString(target, text);
        yield* Console.log(
          `Wrote ${count(backup.issues.length, "ticket", "tickets")} in ${count(backup.scopes.length, "prefix", "prefixes")} to ${target}.`,
        );
        if (copied > 0) yield* Console.log(`Copied ${files(copied)} to ${folder}.`);
        if (missing.length > 0) {
          yield* Console.log(
            `This server no longer has ${files(missing.length)}: ${missing.join(", ")}.`,
          );
        }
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
        const restored = new Set(imported);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const folder = yield* filesBeside(source);
        const { copied, missing } = yield* copyTicketFiles(
          BuiltInIssueBackup.ticketTexts(
            backup.issues.filter((issue) => restored.has(`${issue.prefix}-${issue.number}`)),
          ),
          folder,
          attachmentsDir,
        );
        if (copied > 0) yield* Console.log(`Copied ${files(copied)} from ${folder}.`);
        if (missing.length > 0) {
          yield* Console.log(
            `${files(missing.length)} of these tickets ${missing.length === 1 ? "is" : "are"} not in ${folder}: ${missing.join(", ")}.`,
          );
        }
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
