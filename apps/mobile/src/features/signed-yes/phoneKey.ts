import { phoneKeyCode, phoneKeyCodeBytes } from "@t3tools/client-runtime/signed-answer";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Atom from "effect/reactivity/Atom";
import * as ExpoCrypto from "expo-crypto";

import { createYesKey, readYesKey } from "../../native/yesKey";
import { appAtomRegistry } from "../../state/atom-registry";

/** This phone's key for a signed Yes: its public half, and the code people compare it by. */
export interface PhoneKey {
  readonly publicKey: string;
  readonly code: string;
}

const readPhoneKey = async (): Promise<PhoneKey | null> => {
  const point = await readYesKey();
  if (point === null) return null;
  const digest = await ExpoCrypto.digest(
    ExpoCrypto.CryptoDigestAlgorithm.SHA256,
    new Uint8Array(phoneKeyCodeBytes(point)),
  );
  return { publicKey: Hex.encode(point), code: phoneKeyCode(new Uint8Array(digest)) };
};

/** Null without a key, or with one that can't be read. Read again once one is made, or found to be gone. */
export const phoneKeyAtom = Atom.make(Effect.promise(() => readPhoneKey().catch(() => null))).pipe(
  Atom.keepAlive,
  Atom.withLabel("signed-yes:phone-key"),
);

export const readPhoneKeyAgain = () => appAtomRegistry.refresh(phoneKeyAtom);

/** Makes the key, unless the phone has one. */
export const makePhoneKey = async () => {
  await createYesKey();
  readPhoneKeyAgain();
};
