/**
 * The owner's answer to an agent's request to save a login. The values go from the app that typed them to
 * the store and nowhere else: the card, and so the agent, gets only what the login is saved as.
 */
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  type LoginRequestAnswerInput,
  type LoginSaved,
  type LoginSaveInput,
  LoginStoreError,
} from "@t3tools/contracts/login";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import { loginsAlike } from "@t3tools/shared/logins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { pendingCard, recordAnswer } from "../secrets/SecretRequests.ts";
import * as LoginStore from "./LoginStore.ts";

const failed = (reason: LoginStoreError["reason"]) => new LoginStoreError({ reason });

export class LoginRequests extends Context.Service<
  LoginRequests,
  {
    /** `session` is the signed-in app that answers; the store takes a login only from a confirmed one. */
    readonly answer: (
      input: LoginRequestAnswerInput,
      session: AuthSessionId | undefined,
    ) => Effect.Effect<LoginSaved, LoginStoreError | SecretRequestError>;
  }
>()("t3/logins/LoginRequests") {}

const make = Effect.gen(function* () {
  const store = yield* LoginStore.LoginStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // One at a time, or a card answered on two devices at once would save its login twice.
  const lock = yield* Semaphore.make(1);

  const toSave = Effect.fnUntraced(function* ({
    login,
  }: LoginRequestAnswerInput): Effect.fn.Return<LoginSaveInput, LoginStoreError> {
    const { store: state, logins } = yield* store.list;
    if (state !== "ready") return yield* failed("unreachable");
    if ("replace" in login) {
      const { replace: id, ...values } = login;
      const there = logins.find((candidate) => candidate.id === id);
      if (there === undefined) return yield* failed("not_found");
      if (values.password === undefined) return yield* failed("invalid_password");
      const { name, sites, userName } = there;
      return { id, name, sites, userName, ...values };
    }
    const { second, ...fresh } = login;
    if (second !== true && loginsAlike(logins, fresh).length > 0) return yield* failed("exists");
    return fresh;
  });

  return LoginRequests.of({
    answer: Effect.fn("LoginRequests.answer")(function* (input, session) {
      const card = yield* pendingCard(threads, input);
      const asked = card.item.login;
      if (asked === undefined) return yield* new SecretRequestError({ reason: "not_found" });
      const login = yield* toSave(input);
      // Once the store is asked, the card is told too.
      return yield* Effect.gen(function* () {
        const id = yield* store.save(login, session);
        const { name, sites, userName } = login;
        const saved: LoginSaved = { id, name, sites, userName };
        yield* recordAnswer(threads, card, "saved", {
          ...asked,
          saved: { login: saved, signIn: input.signIn && asked.signIn !== undefined },
        });
        return saved;
      }).pipe(Effect.uninterruptible);
    }, lock.withPermits(1)),
  });
});

export const layer = Layer.effect(LoginRequests, make);
