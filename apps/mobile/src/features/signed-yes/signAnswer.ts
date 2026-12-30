import { signedAnswerBytes, type SignedQuestion } from "@t3tools/client-runtime/signed-answer";
import { UNSIGNED_CHOICE } from "@t3tools/contracts/workflow";
import * as Hex from "effect/encoding/Hex";

import { type signYes, yesKeyFailure } from "../../native/yesKey";

/** `send` alone lets the answer go to the server; the others leave the question open. */
export type SignedAnswer =
  | { readonly kind: "send"; readonly signature?: string }
  | { readonly kind: "stopped" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly error: unknown };

/** Has the phone's key sign `choice` over all that was `shown`. Only a No needs no signature. */
export async function signAnswer(
  shown: SignedQuestion | null,
  choice: string,
  sign: typeof signYes,
): Promise<SignedAnswer> {
  if (choice === UNSIGNED_CHOICE) return { kind: "send" };
  if (shown === null) return { kind: "failed", error: new Error("It can't be signed.") };
  try {
    const signature = await sign(signedAnswerBytes(shown, choice), shown.title);
    return { kind: "send", signature: Hex.encode(signature) };
  } catch (error) {
    const failure = yesKeyFailure(error);
    if (failure === "stopped") return { kind: "stopped" };
    // Without a passcode the system has ended the key.
    if (failure === "gone" || failure === "no-passcode") return { kind: "gone" };
    return { kind: "failed", error };
  }
}
