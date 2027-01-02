import * as NodeNet from "node:net";

import type { LoginSummary } from "@t3tools/contracts/login";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { ScenarioError } from "../scenarios/shell.ts";

const MINUTE = 60;

interface Stored extends Omit<LoginSummary, "userName" | "hasCode" | "lastUse"> {
  readonly user_name: string;
  readonly has_code: boolean;
  readonly last_use?: {
    readonly at: number;
    readonly thread_title: string;
    readonly project: string;
  };
}

const ORDERS = { thread_title: "Sort the open orders", project: "Garden" };
const BEDS = { thread_title: "Read next week's forecast", project: "Greenhouse" };

const logins = (now: number): ReadonlyArray<Stored> => [
  {
    id: 1,
    name: "Garden shop",
    sites: ["shop.example.com", "pay.example.com"],
    user_name: "ana@example.com",
    has_code: true,
    last_use: { at: now - 5 * MINUTE, ...ORDERS },
  },
  { id: 2, name: "Weather key", sites: ["api.weather.example"], user_name: "", has_code: false },
];

/** One Yes for a whole thread, and one for a single tab. */
const yeses = (now: number) => [
  {
    run: "orders",
    login: 1,
    site: "shop.example.com",
    thread: "orders",
    ...ORDERS,
    until: now + 23 * 60 * MINUTE,
  },
  {
    run: "beds",
    login: 1,
    site: "pay.example.com",
    thread: "beds",
    ...BEDS,
    tab: "tab-1",
    until: now + 4 * MINUTE,
  },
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

interface Kept {
  readonly logins: Array<Stored>;
  readonly yeses: Array<object>;
}

/** Answers as `loop-vault` does, for the pages alone: it keeps no password, and asks nobody. */
const answer = ({ logins, yeses }: Kept, { op, id, login }: Asked): object => {
  const at = logins.findIndex((stored) => stored.id === id);
  if (op === "list") return { ok: true, logins, yeses };
  if (op === "end") {
    yeses.length = 0;
    return { ok: true };
  }
  if (op === "file") return { ok: true, file: "-----BEGIN AGE ENCRYPTED FILE-----\nmade up\n" };
  if (op !== "add" && at < 0) return { ok: false, code: "not_found" };
  if (op === "delete") {
    // All at once: a row that is pressed while the form for the one before still closes does nothing.
    logins.length = 0;
  } else if (login !== undefined) {
    const { setup_key: key, name, sites, user_name } = login;
    const has_code = key === undefined ? (logins[at]?.has_code ?? false) : key !== null;
    const stays = id ?? Math.max(0, ...logins.map((stored) => stored.id)) + 1;
    logins.splice(at < 0 ? logins.length : at, at < 0 ? 0 : 1, {
      id: stays,
      name,
      sites,
      user_name,
      has_code,
    });
    return { ok: true, id: stays };
  }
  return { ok: true };
};

/** A stand-in for the server's login store, with two made-up logins and Yeses, which `refill` brings back. */
export const startLogins = Effect.fn("startLogins")(function* (folder: string) {
  const socketPath = (yield* Path.Path).join(folder, "logins.sock");
  const kept: Kept = { logins: [], yeses: [] };
  const refill = Effect.map(Clock.currentTimeMillis, (millis) => {
    const now = Math.floor(millis / 1000);
    kept.logins.splice(0, kept.logins.length, ...logins(now));
    kept.yeses.splice(0, kept.yeses.length, ...yeses(now));
  });
  yield* refill;
  yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, ScenarioError>((resume) => {
      const server = NodeNet.createServer((socket) => {
        let line = "";
        socket.on("error", () => socket.destroy());
        socket.setEncoding("utf8").on("data", (text: string) => {
          line += text;
          if (!line.endsWith("\n")) return;
          socket.end(`${JSON.stringify(answer(kept, JSON.parse(line) as Asked))}\n`);
        });
      });
      server.once("error", (cause) =>
        resume(Effect.fail(new ScenarioError({ message: String(cause) }))),
      );
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => server.close()),
  );
  return { socketPath, refill };
});
