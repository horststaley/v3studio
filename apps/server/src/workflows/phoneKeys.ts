import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { PhoneKeyList } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The public keys phones sign a Yes with, one for each sign-in session, until it ends. They count
 * for nothing here: the loop's warden trusts only those its owner added to it by their code.
 */
export class PhoneKeys extends Context.Service<
  PhoneKeys,
  {
    readonly register: (sessionId: AuthSessionId, publicKey: string) => Effect.Effect<void>;
    readonly list: Effect.Effect<PhoneKeyList>;
  }
>()("t3/workflows/phoneKeys") {}

export const layer = Layer.effect(
  PhoneKeys,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The fork's own table, kept outside upstream's numbered migrations so a sync never clashes.
    yield* sql`
      CREATE TABLE IF NOT EXISTS phone_keys (
        session_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL
      )
    `;
    return PhoneKeys.of({
      register: Effect.fn("PhoneKeys.register")(function* (sessionId, publicKey) {
        yield* sql`
          INSERT INTO phone_keys (session_id, public_key) VALUES (${sessionId}, ${publicKey})
          ON CONFLICT (session_id) DO UPDATE SET public_key = excluded.public_key
        `;
      }, Effect.orDie),
      list: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          DELETE FROM phone_keys WHERE session_id NOT IN (
            SELECT session_id FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now}
          )
        `;
        const keys = yield* sql<{ readonly publicKey: string; readonly name: string }>`
          SELECT public_key AS "publicKey", COALESCE(client_label, 'A phone') AS name
          FROM phone_keys JOIN auth_sessions USING (session_id) ORDER BY issued_at DESC
        `;
        return { keys };
      }).pipe(Effect.orDie, Effect.withSpan("PhoneKeys.list")),
    });
  }),
).pipe(Layer.orDie);
