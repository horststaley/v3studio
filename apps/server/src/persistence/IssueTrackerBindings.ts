import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type IssueTrackerBindingsRepositoryError,
} from "./Errors.ts";

const BindingRow = Schema.Struct({
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  accountId: Schema.NullOr(IssueTrackerAccountId),
  scope: Schema.String,
  additionalScopes: Schema.fromJsonString(Schema.Array(Schema.String)),
});

/** A project that was bound to no tracker. */
const UnboundRow = Schema.Struct({ projectId: ProjectId, tracker: Schema.Null });

const AccountRow = Schema.Struct({
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId,
});

/**
 * When the caller's work began, as an ISO instant, for work that finishes with the trackers it
 * started with: a workflow run about a ticket. Null reads the trackers projects have now.
 */
export const BindingsAsOf = Context.Reference<Effect.Effect<string | null>>(
  "t3/persistence/IssueTrackerBindings/BindingsAsOf",
  { defaultValue: () => Effect.succeed(null) },
);

/**
 * Which standalone issue tracker scopes each project reads beside its git host's own issues. A
 * project is bound to one tracker at most, and only while it has a row.
 */
export class IssueTrackerBindingsRepository extends Context.Service<
  IssueTrackerBindingsRepository,
  {
    /** As they were at `BindingsAsOf`, when a caller set one. */
    readonly list: (
      projectId?: ProjectId,
    ) => Effect.Effect<
      ReadonlyMap<ProjectId, IssueTrackerProjectBinding>,
      IssueTrackerBindingsRepositoryError
    >;
    /** The accounts still connected that a project read a tracker with before, the last one first. */
    readonly pastAccounts: (
      projectId: ProjectId,
      tracker: IssueTrackerKind,
    ) => Effect.Effect<
      ReadonlyArray<IssueTrackerAccountId | null>,
      IssueTrackerBindingsRepositoryError
    >;
    /** Null unbinds. */
    readonly set: (input: {
      readonly projectId: ProjectId;
      readonly binding: IssueTrackerProjectBinding | null;
      /** When the binding was saved, as an ISO instant. */
      readonly updatedAt: string;
      /** Puts back a binding whose removal failed, as if it had never been gone. */
      readonly restore?: boolean;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /**
     * Unbinds every project that pointed at one account, when its credential is removed. Unless
     * `keepAccount` is set, an added account is forgotten, and what was bound to it before counts
     * as disconnected. A null account is the tracker's first, which has no row.
     */
    readonly removeAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId | null;
      readonly keepAccount?: boolean;
      /** When it was removed, as an ISO instant. */
      readonly removedAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /** The accounts added beside each tracker's first, oldest first. */
    readonly listAccounts: Effect.Effect<
      ReadonlyArray<{
        readonly tracker: IssueTrackerKind;
        readonly accountId: IssueTrackerAccountId;
      }>,
      IssueTrackerBindingsRepositoryError
    >;
    readonly addAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
      /** When the account was added, as an ISO instant. */
      readonly createdAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
  }
>()("t3/persistence/IssueTrackerBindings/IssueTrackerBindingsRepository") {}

const encodeAdditionalScopes = Schema.encodeEffect(BindingRow.fields.additionalScopes);

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): IssueTrackerBindingsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

/**
 * What a past binding's account becomes once it is disconnected. Nobody can sign in to it, so work
 * that began with it stays on that tracker and is refused there, until the project is linked to
 * that tracker again.
 */
const DISCONNECTED = IssueTrackerAccountId.make("disconnected");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The fork's own table, kept outside upstream's numbered migrations so a sync never clashes.
  // What a project was bound to before its tracker changed, all null for none, and until when.
  yield* sql`
    CREATE TABLE IF NOT EXISTS issue_tracker_past_bindings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      tracker TEXT,
      account_id TEXT,
      scope TEXT,
      additional_scopes TEXT,
      until TEXT NOT NULL
    )
  `.pipe(Effect.orDie);

  const select = sql`
    SELECT project_id AS "projectId", tracker AS "tracker", account_id AS "accountId",
      scope AS "scope", additional_scopes AS "additionalScopes"
    FROM issue_tracker_bindings
  `;
  const listRows = SqlSchema.findAll({
    Request: Schema.UndefinedOr(ProjectId),
    Result: BindingRow,
    execute: (projectId) =>
      projectId === undefined ? select : sql`${select} WHERE project_id = ${projectId}`,
  });

  /**
   * For each project whose tracker has changed since `asOf`, what it was bound to then. Work that
   * began in the very millisecond of a change counts as begun before it.
   */
  const listPastRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Union([BindingRow, UnboundRow]),
    execute: (asOf) => sql`
      SELECT project_id AS "projectId", tracker AS "tracker", account_id AS "accountId",
        scope AS "scope", additional_scopes AS "additionalScopes"
      FROM issue_tracker_past_bindings
      WHERE id IN (
        SELECT MIN(id) FROM issue_tracker_past_bindings WHERE until >= ${asOf} GROUP BY project_id
      )
    `,
  });

  const listAccountRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AccountRow,
    execute: () =>
      sql`
        SELECT tracker AS "tracker", account_id AS "accountId"
        FROM issue_tracker_accounts
        ORDER BY created_at, account_id
      `,
  });

  return IssueTrackerBindingsRepository.of({
    list: Effect.fn("IssueTrackerBindingsRepository.list")((projectId?: ProjectId) =>
      Effect.gen(function* () {
        const rows = yield* listRows(projectId);
        const asOf = yield* yield* BindingsAsOf;
        if (asOf === null) return rows;
        const tracker = new Map(rows.map((row) => [row.projectId, row.tracker]));
        const past = (yield* listPastRows(asOf)).filter(
          (row) =>
            (projectId === undefined || row.projectId === projectId) &&
            // One linked to that tracker again goes on with the account it has there now.
            (row.tracker === null ||
              row.accountId !== DISCONNECTED ||
              row.tracker !== tracker.get(row.projectId)),
        );
        const changed = new Set(past.map((row) => row.projectId));
        return [
          ...rows.filter((row) => !changed.has(row.projectId)),
          ...past.filter((row) => row.tracker !== null),
        ];
      }).pipe(
        Effect.map(
          (rows) =>
            new Map(
              rows.map(
                ({ projectId, accountId, additionalScopes, ...binding }) =>
                  [
                    projectId,
                    {
                      ...binding,
                      ...(accountId === null ? {} : { accountId }),
                      ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
                    },
                  ] as const,
              ),
            ),
        ),
        Effect.mapError(toSqlOrDecodeError("listIssueTrackerBindings", "IssueTrackerBinding")),
      ),
    ),
    pastAccounts: Effect.fn("IssueTrackerBindingsRepository.pastAccounts")(
      (projectId, tracker) =>
        sql<{ readonly account_id: IssueTrackerAccountId | null }>`
          SELECT account_id FROM issue_tracker_past_bindings
          WHERE project_id = ${projectId} AND tracker = ${tracker}
            AND account_id IS NOT ${DISCONNECTED}
          ORDER BY id DESC
        `.pipe(Effect.map((rows) => rows.map((row) => row.account_id))),
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "pastIssueTrackerAccounts", cause }),
      ),
    ),
    set: Effect.fn("IssueTrackerBindingsRepository.set")(
      function* (input) {
        const keepPast = sql`
          INSERT INTO issue_tracker_past_bindings
            (project_id, tracker, account_id, scope, additional_scopes, until)
          SELECT p.id, b.tracker, b.account_id, b.scope, b.additional_scopes, ${input.updatedAt}
          FROM (SELECT ${input.projectId} AS id) p
          LEFT JOIN issue_tracker_bindings b ON b.project_id = p.id
          WHERE b.tracker IS NOT ${input.binding?.tracker ?? null}
        `;
        if (input.binding === null) {
          const unbind = sql`DELETE FROM issue_tracker_bindings WHERE project_id = ${input.projectId}`;
          return yield* sql.withTransaction(Effect.asVoid(Effect.andThen(keepPast, unbind)));
        }
        const additionalScopes = yield* encodeAdditionalScopes(
          input.binding.additionalScopes ?? [],
        );
        const upsert = sql`
              INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, additional_scopes, updated_at)
              VALUES (
                ${input.projectId}, ${input.binding.tracker}, ${input.binding.accountId ?? null},
                ${input.binding.scope}, ${additionalScopes}, ${input.updatedAt}
              )
              ON CONFLICT (project_id)
              DO UPDATE SET tracker = excluded.tracker, account_id = excluded.account_id,
                scope = excluded.scope, additional_scopes = excluded.additional_scopes,
                updated_at = excluded.updated_at
            `;
        yield* input.restore === true
          ? upsert
          : sql.withTransaction(Effect.andThen(keepPast, upsert));
      },
      Effect.mapError(toSqlOrDecodeError("setIssueTrackerBinding", "IssueTrackerBinding")),
    ),
    removeAccount: Effect.fn("IssueTrackerBindingsRepository.removeAccount")(
      function* ({ tracker, accountId, keepAccount, removedAt }) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO issue_tracker_past_bindings
                (project_id, tracker, account_id, scope, additional_scopes, until)
              SELECT project_id, tracker, account_id, scope, additional_scopes, ${removedAt}
              FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id IS ${accountId}
            `;
            yield* sql`DELETE FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id IS ${accountId}`;
            if (keepAccount === true) return;
            yield* sql`
              UPDATE issue_tracker_past_bindings SET account_id = ${DISCONNECTED}
              WHERE tracker = ${tracker} AND account_id IS ${accountId}
            `;
            if (accountId !== null) {
              yield* sql`DELETE FROM issue_tracker_accounts WHERE tracker = ${tracker} AND account_id = ${accountId}`;
            }
          }),
        );
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "removeIssueTrackerAccount", cause }),
      ),
    ),
    listAccounts: listAccountRows(undefined).pipe(
      Effect.mapError(toSqlOrDecodeError("listIssueTrackerAccounts", "IssueTrackerAccount")),
    ),
    addAccount: Effect.fn("IssueTrackerBindingsRepository.addAccount")(
      function* (input) {
        yield* sql`
          INSERT INTO issue_tracker_accounts (tracker, account_id, created_at)
          VALUES (${input.tracker}, ${input.accountId}, ${input.createdAt})
        `;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "addIssueTrackerAccount", cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(IssueTrackerBindingsRepository, make);
