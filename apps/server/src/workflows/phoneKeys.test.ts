import { expect, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layer, PhoneKeys } from "./phoneKeys.ts";

const key = (byte: string) => `04${byte.repeat(64)}`;
const signIn = Effect.fnUntraced(function* (id: string, label: string | null, issued: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO auth_sessions (session_id, subject, scopes, method, client_label, issued_at, expires_at)
    VALUES (${id}, 'owner', '[]', 'pairing', ${label}, ${issued}, '2126-01-01T00:00:00.000Z')
  `;
  return AuthSessionId.make(id);
});

it.effect("keeps the last key of each phone, by its name, until its sign-in ends", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const phoneKeys = yield* PhoneKeys;
    const fold = yield* signIn("session-1", "A folding phone", "2026-12-01T00:00:00.000Z");
    const plain = yield* signIn("session-2", null, "2026-12-02T00:00:00.000Z");
    expect(yield* phoneKeys.list).toEqual({ keys: [] });

    yield* phoneKeys.register(fold, key("aa"));
    yield* phoneKeys.register(plain, key("bb"));
    yield* phoneKeys.register(fold, key("cc"));
    expect(yield* phoneKeys.list).toEqual({
      keys: [
        { publicKey: key("bb"), name: "A phone" },
        { publicKey: key("cc"), name: "A folding phone" },
      ],
    });

    yield* sql`UPDATE auth_sessions SET revoked_at = '2026-12-03T00:00:00.000Z' WHERE session_id = ${plain}`;
    yield* sql`UPDATE auth_sessions SET expires_at = '1969-12-31T00:00:00.000Z' WHERE session_id = ${fold}`;
    expect(yield* phoneKeys.list).toEqual({ keys: [] });
  }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))),
);
