// The warden's client: one JSON line asked over its Unix socket, one JSON line answered. Every
// call goes to the world, so the ticket run makes them only inside a step.
import * as NodeNet from "node:net";

import type { Gate } from "./schemas.ts";

/** Where the warden listens: its socket's `path`. A loopback `port` is for tests alone. */
export interface WardenAddress {
  readonly path?: string | undefined;
  readonly port?: number | undefined;
}

interface Reply {
  readonly decision: "allow" | "deny";
  readonly reasons: ReadonlyArray<string>;
  readonly seq?: number;
  readonly holds?: ReadonlyArray<unknown>;
  readonly settings?: unknown;
  readonly unlisted_device?: unknown;
}

/** What the warden's config holds that is safe to show, as its `settings` request answers. */
export interface WardenSettings {
  /** Millionths of a US dollar a day, by V3 Studio project id; null without spending set up. */
  readonly daily_floors: Readonly<Record<string, number>> | null;
  /**
   * What each of those projects spent on each of the last eight UTC days (days since 1970) it
   * spent on, open reservations included. Absent from a warden from before it could say.
   */
  readonly spent?: Readonly<
    Record<string, ReadonlyArray<{ readonly day: number; readonly usd_micros: number }>>
  > | null;
  readonly builders_change_ci: ReadonlyArray<string> | null;
  /** It knows where a project's tickets live on a setup's card. An older warden doesn't say. */
  readonly project_tickets?: boolean;
  /** Whether it can read an image file on a setup's card. */
  readonly project_image?: boolean;
  readonly gate: {
    /**
     * The fewest reviewers a run may merge with. A warden from before runs named their own answers
     * with the names it takes reviews from, and refuses a run whose reviewers have others.
     */
    readonly reviewers: number | ReadonlyArray<string>;
    readonly repos: Readonly<Record<string, { readonly required_checks: ReadonlyArray<string> }>>;
    readonly confirmed_sessions: number;
  } | null;
  readonly policies: ReadonlyArray<string>;
}

// A gate reads GitHub and V3 Studio for up to about 75 seconds before it answers.
const ANSWER_MS = 120_000;
const REPLY_MAX = 1024 * 1024;
// The warden's words when another gate or permit request holds its turn, or its rate is spent:
// the same request sent again later can pass.
const BUSY = [
  "another gate or permit request is under way; send it again after",
  "over the warden's rate for gate and permit requests",
];

const exchange = (address: WardenAddress, request: object, answerMs = ANSWER_MS): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const socket =
      address.path !== undefined
        ? NodeNet.createConnection({ path: address.path })
        : NodeNet.createConnection({ host: "127.0.0.1", port: address.port ?? 0 });
    let received = "";
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      outcome();
    };
    socket.setEncoding("utf8");
    socket.setTimeout(answerMs, () =>
      settle(() => reject(new Error(`the warden didn't answer within ${answerMs / 1000} seconds`))),
    );
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end === -1) {
        if (received.length > REPLY_MAX)
          settle(() => reject(new Error("the warden's answer is too long")));
        return;
      }
      settle(() => {
        try {
          resolve(readReply(JSON.parse(received.slice(0, end))));
        } catch (error) {
          reject(error);
        }
      });
    });
    socket.on("error", (error) => settle(() => reject(new Error(`the warden: ${error.message}`))));
    socket.on("close", () =>
      settle(() => reject(new Error("the warden hung up without answering"))),
    );
  });

const readReply = (value: unknown): Reply => {
  const reply = value as Partial<Reply> | null;
  if (
    typeof reply !== "object" ||
    reply === null ||
    (reply.decision !== "allow" && reply.decision !== "deny") ||
    !Array.isArray(reply.reasons)
  ) {
    throw new Error("the warden's answer isn't one");
  }
  return reply as Reply;
};

const ask = (address: WardenAddress, request: object, answerMs?: number) =>
  Effect.tryPromise({
    try: () => exchange(address, request, answerMs),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

/** Whether the policies let the workflow `principal` do `action` on a repo in run `run`. */
export const allows = (
  address: WardenAddress,
  request: {
    readonly run: string;
    readonly principal: string;
    readonly action: string;
    readonly repo: string;
  },
) =>
  Effect.map(
    ask(address, {
      op: "check",
      run: request.run,
      principal: request.principal,
      action: request.action,
      // The warden's policies name repos in lower case, as GitHub's names ignore case.
      resource: { type: "Repo", id: request.repo.toLowerCase() },
    }),
    (reply) => reply.decision === "allow",
  );

/**
 * Asks the warden to post `loop/gate` on `head`. It reads for itself everything it decides on;
 * the request names only the run, the PR and the head. A busy warden fails, so the step tries
 * again.
 */
export const gate = (
  address: WardenAddress,
  request: { readonly run: string; readonly pr: string; readonly head: string },
): Effect.Effect<Gate, Error> =>
  Effect.flatMap(ask(address, { op: "gate", ...request }), (reply) =>
    reply.decision === "deny" && reply.reasons.some((reason) => BUSY.includes(reason))
      ? Effect.fail(new Error(`the warden is busy: ${reply.reasons.join("; ")}`))
      : Effect.succeed({
          allow: reply.decision === "allow",
          seq: typeof reply.seq === "number" ? reply.seq : null,
          reasons: reply.reasons,
          ...(reply.decision === "deny" && reply.unlisted_device === true
            ? { unlisted: true as const }
            : {}),
        }),
  );

/** Asks the warden to add the permit the owner approved in the run's question `question`. */
export const permit = (
  address: WardenAddress,
  request: { readonly run: string; readonly question: string },
) =>
  Effect.flatMap(ask(address, { op: "permit", ...request }), (reply) =>
    reply.decision === "deny" && reply.reasons.some((reason) => BUSY.includes(reason))
      ? Effect.fail(new Error(`the warden is busy: ${reply.reasons.join("; ")}`))
      : Effect.succeed({ added: reply.decision === "allow", reasons: reply.reasons }),
  );

/** How many of the owner's holds are on `pr`. The workflow only reads them: holds are the owner's. */
export const holdsOn = (address: WardenAddress, pr: string) =>
  Effect.flatMap(ask(address, { op: "holds", pr }), (reply) =>
    reply.decision === "allow" && Array.isArray(reply.holds)
      ? Effect.succeed(reply.holds.length)
      : Effect.fail(new Error(`the warden didn't list the holds: ${reply.reasons.join("; ")}`)),
  );

// The settings page waits on this answer, which reads only the warden's own config.
const SETTINGS_MS = 5_000;

/**
 * What the warden's config holds that is safe to show, or null from a warden installed before it
 * could say: it refuses the request as one it doesn't know.
 */
export const settings = (address: WardenAddress): Effect.Effect<WardenSettings | null, Error> =>
  Effect.flatMap(ask(address, { op: "settings" }, SETTINGS_MS), (reply) => {
    if (
      reply.decision === "allow" &&
      typeof reply.settings === "object" &&
      reply.settings !== null
    ) {
      return Effect.succeed(reply.settings as WardenSettings);
    }
    if (reply.reasons.some((reason) => reason.includes("unknown variant `settings`"))) {
      return Effect.succeed(null);
    }
    return Effect.fail(
      new Error(`the warden didn't show its settings: ${reply.reasons.join("; ")}`),
    );
  });
