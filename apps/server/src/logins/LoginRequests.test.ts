import { expect, it } from "@effect/vitest";
import { AuthSessionId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type LoginFailureReason,
  type LoginRequest,
  type LoginRequestAnswerInput,
  LoginStoreError,
  type LoginSummary,
} from "@t3tools/contracts/login";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LoginRequests from "./LoginRequests.ts";
import * as LoginStore from "./LoginStore.ts";
import { recorded } from "./testStore.ts";

const PHONE = AuthSessionId.make("phone");
const PASSWORD = "Winter-Kettle-41-Lantern";
const SETUP_KEY = "JBSWY3DPEHPK3PXP";
const threadId = ThreadId.make("thread-1");
const turnItemId = TurnItemId.make("card-1");
const SHOP: LoginSummary = {
  id: 3,
  name: "Garden shop",
  sites: ["shop.example", "pay.example"],
  userName: "gardener@example.com",
  hasCode: false,
};
const ASKED: LoginRequest = {
  name: "Seed shop",
  sites: ["seeds.example"],
  userName: "",
  needs: ["password"],
  signIn: { tab: "tab-1", site: "seeds.example" },
};
const fresh = {
  name: "Seeds",
  sites: ["seeds.example"],
  userName: "gardener@example.com",
  password: Redacted.make(PASSWORD),
  setupKey: Redacted.make(SETUP_KEY),
};

/** One card in a running thread, as the threads keep it, and a store that has the garden shop. */
const bench = (
  options: {
    readonly store?: "ready" | "missing";
    readonly refuses?: LoginFailureReason;
    readonly login?: LoginRequest | null;
    readonly run?: "running" | "completed";
    /** Whether the card can't be written. */
    readonly cantRecord?: boolean;
  } = {},
) => {
  const seen = {
    saves: [] as Array<{ readonly input: any; readonly session: string | undefined }>,
    records: [] as Array<any>,
  };
  const login = options.login === undefined ? ASKED : options.login;
  const card: any = {
    id: turnItemId,
    type: "secret_request",
    runId: "run-1",
    nodeId: "node-1",
    label: "Seed shop",
    reason: "To order the seeds.",
    ...(login === null ? {} : { login }),
    secretStatus: "pending",
  };
  const layer = LoginRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(LoginStore.LoginStore, {
          list: Effect.sync(() => ({ store: options.store ?? "ready", logins: [SHOP] })),
          save: (input, session) =>
            Effect.suspend(() => {
              if (session !== PHONE) {
                return Effect.fail(new LoginStoreError({ reason: "unconfirmed" }));
              }
              if (options.refuses !== undefined) {
                return Effect.fail(new LoginStoreError({ reason: options.refuses }));
              }
              seen.saves.push({ input, session });
              return Effect.succeed(input.id ?? 5);
            }),
        } as Partial<LoginStore.LoginStore["Service"]> as never),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadRecords: () =>
            Effect.sync(() => ({
              thread: { projectId: "project-1" },
              runs: [{ id: "run-1", status: options.run ?? "running" }],
              turnItems: [{ ...card }],
            })),
          dispatch: (command: any) =>
            Effect.suspend(() => {
              if (options.cantRecord === true) return Effect.fail("no database");
              seen.records.push(command);
              // As the orchestrator does: a card takes one answer, and lets a later one pass by.
              if (card.secretStatus !== "pending") return Effect.void;
              Object.assign(card, { login: command.login, secretStatus: command.secretStatus });
              return Effect.void;
            }),
        } as never),
      ),
    ),
  );
  return { seen, card, layer };
};

const answer = (
  login: LoginRequestAnswerInput["login"] = fresh,
  more: { readonly signIn?: boolean; readonly session?: AuthSessionId } = {},
) =>
  Effect.gen(function* () {
    const requests = yield* LoginRequests.LoginRequests;
    const { signIn = false, session = PHONE } = more;
    return yield* requests.answer({ threadId, turnItemId, login, signIn }, session);
  });
const reason = (asked: ReturnType<typeof answer>) =>
  Effect.map(Effect.flip(asked), (error) => error.reason);

it.effect("saves what the owner typed, and writes only its name on the card", () =>
  Effect.gen(function* () {
    for (const signIn of [true, false]) {
      const { seen, card, layer } = bench();
      const saved = { id: 5, name: fresh.name, sites: fresh.sites, userName: fresh.userName };
      expect(yield* answer(fresh, { signIn }).pipe(Effect.provide(layer))).toEqual(saved);
      expect(seen.saves).toEqual([{ input: fresh, session: PHONE }]);
      expect(seen.records).toHaveLength(1);
      expect(card).toMatchObject({
        secretStatus: "saved",
        login: { ...ASKED, saved: { login: saved, signIn } },
      });
      expect(JSON.stringify(seen.records)).not.toMatch(new RegExp(`${PASSWORD}|${SETUP_KEY}`));
    }
    // No sign-in was offered, so none is taken.
    const { signIn: _tab, ...plain } = ASKED;
    const { card, layer } = bench({ login: plain });
    yield* answer(fresh, { signIn: true }).pipe(Effect.provide(layer));
    expect(card.login.saved.signIn).toBe(false);
  }),
);

it.effect("says so when the login is there, and replaces its password or saves a second", () =>
  Effect.gen(function* () {
    const same = {
      ...fresh,
      sites: ["other.example", "Pay.example"],
      userName: " Gardener@example.com",
    };
    const { seen, card, layer } = bench();
    yield* Effect.gen(function* () {
      expect(yield* reason(answer(same))).toBe("exists");
      expect([seen.saves, card.secretStatus]).toEqual([[], "pending"]);
      const password = Redacted.make(PASSWORD);
      expect(yield* answer({ replace: 3, password })).toEqual({
        id: 3,
        name: SHOP.name,
        sites: SHOP.sites,
        userName: SHOP.userName,
      });
      const { id, name, sites, userName } = SHOP;
      expect(seen.saves.map(({ input }) => input)).toEqual([
        { id, name, sites, userName, password },
      ]);
      expect(card.login.saved.login.id).toBe(3);
    }).pipe(Effect.provide(layer));

    const second = bench();
    yield* answer({ ...same, second: true }).pipe(Effect.provide(second.layer));
    expect(second.seen.saves).toEqual([{ input: same, session: PHONE }]);

    const wrong = bench();
    for (const [login, why] of [
      [{ replace: 9, password: Redacted.make(PASSWORD) }, "not_found"],
      [{ replace: 3 }, "invalid_password"],
    ] as const) {
      expect(yield* reason(answer(login)).pipe(Effect.provide(wrong.layer))).toBe(why);
    }
    expect(wrong.seen.saves).toEqual([]);
  }),
);

it.effect("leaves the card up when the login isn't saved", () =>
  Effect.gen(function* () {
    for (const refuses of ["full", "unreachable", "no_answer", "invalid_sites"] as const) {
      const { seen, card, layer } = bench({ refuses });
      expect(yield* reason(answer()).pipe(Effect.provide(layer))).toBe(refuses);
      expect([seen.records, card.secretStatus]).toEqual([[], "pending"]);
    }
    const none = bench({ store: "missing" });
    expect(yield* reason(answer()).pipe(Effect.provide(none.layer))).toBe("unreachable");
    const other = { session: AuthSessionId.make("somebody's laptop") };
    const { seen, card, layer } = bench();
    expect(yield* reason(answer(fresh, other)).pipe(Effect.provide(layer))).toBe("unconfirmed");
    expect([seen.saves, card.secretStatus]).toEqual([[], "pending"]);
  }),
);

it.effect("saves nothing for a card that is answered, gone, or for something else", () =>
  Effect.gen(function* () {
    const twice = bench();
    yield* Effect.gen(function* () {
      const answers = yield* Effect.all([Effect.exit(answer()), Effect.exit(answer())], {
        concurrency: 2,
      });
      expect(answers.map(({ _tag }) => _tag).toSorted()).toEqual(["Failure", "Success"]);
      expect(yield* reason(answer())).toBe("already_answered");
    }).pipe(Effect.provide(twice.layer));
    expect(twice.seen.saves).toHaveLength(1);

    for (const [options, why] of [
      [{ run: "completed" }, "agent_stopped"],
      [{ login: null }, "not_found"],
    ] as const) {
      const { seen, layer } = bench(options);
      expect(yield* reason(answer()).pipe(Effect.provide(layer))).toBe(why);
      expect(seen.saves).toEqual([]);
    }
  }),
);

it.effect("shows no value in a span, a log line or an error", () =>
  Effect.gen(function* () {
    for (const options of [{}, { refuses: "full" }, { cantRecord: true }] as const) {
      const text = yield* recorded(answer()).pipe(Effect.provide(bench(options).layer));
      expect(text).toContain("LoginRequests.answer");
      expect(text).not.toMatch(new RegExp(`${PASSWORD}|${SETUP_KEY}`));
    }
    expect(yield* reason(answer()).pipe(Effect.provide(bench({ cantRecord: true }).layer))).toBe(
      "record_failed",
    );
  }),
);
