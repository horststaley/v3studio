/**
 * The phone's own key for the owner's Yes. It stays in the phone's security chip, which signs only
 * after Face ID, a fingerprint or the passcode, each time.
 */
interface NativeYesKey {
  /** The public key; null when there is none. An older build of the app has none of the three. */
  readonly yesKey?: () => Promise<Uint8Array | null>;
  readonly createYesKey?: () => Promise<Uint8Array>;
  readonly signYes?: (message: Uint8Array, reason: string) => Promise<Uint8Array>;
}

/** Why there is no key or no signature; `other` says so in its own message. */
export type YesKeyFailure = "stopped" | "gone" | "no-passcode" | "unsupported" | "other";

// Imported lazily: loading `expo` at module scope breaks Node tests that import what uses this.
const native = async () =>
  (await import("expo")).requireNativeModule<NativeYesKey>("T3NativeControls");
const unsupported = () =>
  Object.assign(new Error("This app can't sign."), { code: "ERR_YES_KEY_UNSUPPORTED" });

export const readYesKey = async (): Promise<Uint8Array | null> =>
  (await (await native()).yesKey?.()) ?? null;

export const createYesKey = async (): Promise<Uint8Array> => {
  const module = await native();
  if (module.createYesKey === undefined) throw unsupported();
  return module.createYesKey();
};

/** The signature over `message`, once the system has asked for the person, saying `reason`. */
export const signYes = async (message: Uint8Array, reason: string): Promise<Uint8Array> => {
  const module = await native();
  if (module.signYes === undefined) throw unsupported();
  return module.signYes(message, reason);
};

export function yesKeyFailure(error: unknown): YesKeyFailure {
  switch (typeof error === "object" && error !== null && "code" in error ? error.code : null) {
    case "ERR_YES_KEY_STOPPED":
      return "stopped";
    case "ERR_YES_KEY_GONE":
      return "gone";
    case "ERR_YES_KEY_NO_PASSCODE":
      return "no-passcode";
    case "ERR_YES_KEY_UNSUPPORTED":
      return "unsupported";
    default:
      return "other";
  }
}
