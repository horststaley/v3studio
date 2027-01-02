import {
  LOGIN_REQUEST_CHOICE,
  type LoginRequestUse,
  loginUseQuestion,
} from "@t3tools/client-runtime/login-request";
import { workflowAnswerInput } from "@t3tools/client-runtime/workflows";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { signYes } from "../../native/yesKey";
import { signAnswer, type SignedAnswer } from "./signAnswer";

/** The agent goes on, and asks for the sign-in, a few seconds after the login is saved. */
const QUESTION_COMES_WITHIN_MS = 30_000;

type Found = ReturnType<typeof loginUseQuestion>;

const questionFor = (
  use: LoginRequestUse,
  registry: AtomRegistry.AtomRegistry,
  live: Atom.Atom<AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown>>,
) =>
  new Promise<Found>((resolve) => {
    const end = (found: Found) => {
      clearTimeout(timer);
      // The first look may end it before `subscribe` has returned.
      queueMicrotask(() => stop());
      resolve(found);
    };
    const timer = setTimeout(() => end(null), QUESTION_COMES_WITHIN_MS);
    const stop = registry.subscribe(
      live,
      (result) => {
        const snapshot = Option.getOrUndefined(AsyncResult.value(result));
        const found = loginUseQuestion(snapshot?.questions ?? [], use);
        if (found !== null) end(found);
      },
      { immediate: true },
    );
  });

/**
 * The rest of a press on "Save, and let it sign in once": signs "Yes, once" for the sign-in the card
 * named, once its question comes. Whatever goes wrong, that question stays and is answered as any other.
 */
export async function signLoginOnce(
  use: LoginRequestUse,
  server: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly live: Parameters<typeof questionFor>[2];
    readonly sign: typeof signYes;
    readonly send: (input: ReturnType<typeof workflowAnswerInput>) => unknown;
  },
): Promise<SignedAnswer["kind"] | "unasked"> {
  const found = await questionFor(use, server.registry, server.live);
  if (found === null) return "unasked";
  const signed = await signAnswer(found.shown, LOGIN_REQUEST_CHOICE, server.sign);
  if (signed.kind === "send") {
    await server.send(workflowAnswerInput(found.question, LOGIN_REQUEST_CHOICE, "", signed.signed));
  }
  return signed.kind;
}
