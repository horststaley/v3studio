import * as NodeNet from "node:net";

import type { LoginSummary } from "@t3tools/contracts/login";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { ScenarioError } from "../scenarios/shell.ts";

interface Stored extends Omit<LoginSummary, "userName" | "hasCode"> {
  readonly user_name: string;
  readonly has_code: boolean;
}

const LOGINS: ReadonlyArray<Stored> = [
  {
    id: 1,
    name: "Garden shop",
    sites: ["shop.example.com", "pay.example.com"],
    user_name: "ana@example.com",
    has_code: true,
  },
  { id: 2, name: "Weather key", sites: ["api.weather.example"], user_name: "", has_code: false },
];

interface Asked {
  readonly op: string;
  readonly id?: number;
  readonly login?: {
    readonly name: string;
    readonly sites: ReadonlyArray<string>;
    readonly user_name: string;
    readonly setup_key?: string | null;
  };
}

/** Answers as `loop-vault` does, for the pages alone: it keeps no password, and asks nobody. */
const answer = (logins: Array<Stored>, { op, id, login }: Asked): object => {
  const at = logins.findIndex((stored) => stored.id === id);
  if (op === "list") return { ok: true, logins };
  if (op === "file") return { ok: true, file: "-----BEGIN AGE ENCRYPTED FILE-----\nmade up\n" };
  if (op !== "add" && at < 0) return { ok: false, code: "not_found" };
  if (op === "delete") {
    // All at once: a row that is pressed while the form for the one before still closes does nothing.
    logins.length = 0;
  } else if (login !== undefined) {
    const { setup_key: key, name, sites, user_name } = login;
    const has_code = key === undefined ? (logins[at]?.has_code ?? false) : key !== null;
    const next = Math.max(0, ...logins.map((stored) => stored.id)) + 1;
    logins.splice(at < 0 ? logins.length : at, at < 0 ? 0 : 1, {
      id: id ?? next,
      name,
      sites,
      user_name,
      has_code,
    });
  }
  return { ok: true };
};

/** A stand-in for the server's login store, with two made-up logins, which `refill` brings back. */
export const startLogins = Effect.fn("startLogins")(function* (folder: string) {
  const socketPath = (yield* Path.Path).join(folder, "logins.sock");
  const logins = [...LOGINS];
  yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, ScenarioError>((resume) => {
      const server = NodeNet.createServer((socket) => {
        let line = "";
        socket.on("error", () => socket.destroy());
        socket.setEncoding("utf8").on("data", (text: string) => {
          line += text;
          if (!line.endsWith("\n")) return;
          socket.end(`${JSON.stringify(answer(logins, JSON.parse(line) as Asked))}\n`);
        });
      });
      server.once("error", (cause) =>
        resume(Effect.fail(new ScenarioError({ message: String(cause) }))),
      );
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => server.close()),
  );
  const refill = Effect.sync(() => {
    logins.splice(0, logins.length, ...LOGINS);
  });
  return { socketPath, refill };
});
