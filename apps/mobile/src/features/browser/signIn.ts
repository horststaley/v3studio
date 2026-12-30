import type {
  PreviewStreamLoginFieldKind,
  PreviewStreamLoginRequest,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import type {
  PreviewStreamPlaceTap,
  PreviewStreamViewerLoginResult,
} from "./preview-stream-document";

export type SignInValues = Readonly<Record<PreviewStreamLoginFieldKind, string>>;

export const NO_SIGN_IN_VALUES: SignInValues = { username: "", password: "", oneTimeCode: "" };

type Outcome<Name extends PreviewStreamViewerLoginResult["outcome"]> = Extract<
  PreviewStreamViewerLoginResult,
  { readonly outcome: Name }
>;

/** Why a tap typed nothing, which the place bar shows while it waits for another tap. */
export type SignInPlaceNotice = Outcome<
  "notField" | "wrongField" | "moved" | "refused" | "crossSiteFrame"
>;

/** What the sheet says after a fill or a placed value; none of these carries a value. */
export type SignInNotice =
  | Outcome<
      | "noField"
      | "placed"
      | "siteChanged"
      | "crossSiteFrame"
      | "notInControl"
      | "notSent"
      | "connectionLost"
      | "failed"
    >
  | {
      readonly outcome: "partly";
      /** Values the page marks no one field for, which wait for a tap on their field. */
      readonly left: ReadonlyArray<PreviewStreamLoginFieldKind>;
      /** Values their field didn't take as they were. */
      readonly refused?: ReadonlyArray<PreviewStreamLoginFieldKind>;
    };

/** What lets iOS and Android offer a password manager's values for each field. */
export function signInFieldProps(kind: PreviewStreamLoginFieldKind, os: string) {
  switch (kind) {
    case "username":
      return {
        autoComplete: "username",
        textContentType: "username",
        secureTextEntry: false,
      } as const;
    case "password":
      return {
        autoComplete: "current-password",
        textContentType: "password",
        secureTextEntry: true,
      } as const;
    case "oneTimeCode":
      return {
        autoComplete: os === "android" ? "sms-otp" : "one-time-code",
        textContentType: "oneTimeCode",
        secureTextEntry: false,
      } as const;
  }
}

/** The same for a field that hides its value by itself; without a kind it is offered nothing. */
export function secretFieldProps(
  kind: PreviewStreamLoginFieldKind | null | undefined,
  os: "ios" | "android",
) {
  if (!kind) return { autoComplete: "off", textContentType: "none" } as const;
  const { autoComplete, textContentType } = signInFieldProps(kind, os);
  return kind === "oneTimeCode" && os === "ios"
    ? // Most codes are digits; the letters stay one key away, as does "next".
      ({ autoComplete, textContentType, keyboardType: "numbers-and-punctuation" } as const)
    : { autoComplete, textContentType };
}

let nextRequest = 0;
export const signInRequestId = () =>
  `${Date.now().toString(36)}-${(nextRequest++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const hasSignInValues = (values: SignInValues) =>
  values.username !== "" || values.password !== "" || values.oneTimeCode !== "";

export const signInRequest = (
  requestId: string,
  origin: string,
  values: SignInValues,
): PreviewStreamLoginRequest => ({
  type: "login",
  requestId,
  origin,
  ...(values.username ? { username: values.username } : {}),
  ...(values.password ? { password: values.password } : {}),
  ...(values.oneTimeCode ? { oneTimeCode: values.oneTimeCode } : {}),
});

/** One value for the field under a tap on the frame the tap names. */
export const signInPlaceRequest = (
  requestId: string,
  origin: string,
  kind: PreviewStreamLoginFieldKind,
  value: string,
  tap: PreviewStreamPlaceTap,
): PreviewStreamLoginRequest => ({
  type: "loginPlace",
  requestId,
  origin,
  kind,
  x: tap.x,
  y: tap.y,
  frame: tap.frame,
  value,
});

const SIGN_IN_KINDS: ReadonlyArray<PreviewStreamLoginFieldKind> = [
  "username",
  "password",
  "oneTimeCode",
];

/** The kinds holding a value, which is all a fill's answer needs to remember of what it sent. */
export const signInKinds = (values: SignInValues) =>
  SIGN_IN_KINDS.filter((kind) => values[kind] !== "");

/**
 * What the sheet keeps after a fill. Filled values go at once; the rest stay for a login's next
 * page, unless the page left the site, which ends the sheet's use and clears everything.
 */
export function keptSignInValues(
  values: SignInValues,
  result: PreviewStreamViewerLoginResult,
): SignInValues {
  switch (result.outcome) {
    case "filled":
      return {
        username: result.filled.includes("username") ? "" : values.username,
        password: result.filled.includes("password") ? "" : values.password,
        oneTimeCode: result.filled.includes("oneTimeCode") ? "" : values.oneTimeCode,
      };
    case "placed":
      return { ...values, [result.kind]: "" };
    case "siteChanged":
      return NO_SIGN_IN_VALUES;
    default:
      return values;
  }
}

/** What the sheet does after a fill of the `sent` kinds, and what it says. */
export function afterSignIn(
  sent: ReadonlyArray<PreviewStreamLoginFieldKind>,
  result: PreviewStreamViewerLoginResult,
): {
  readonly notice: SignInNotice | null;
  readonly next: "done" | "nextPage" | "stay" | "siteLost";
} {
  switch (result.outcome) {
    case "filled": {
      // A value that went nowhere stays in the sheet, which says which and why: its field didn't
      // take it as it was, or the page marks no one field for it, so it waits for a tap there or
      // for the next page.
      const refused = result.refused ?? [];
      const left = sent.filter((kind) => !result.filled.includes(kind) && !refused.includes(kind));
      return {
        notice:
          left.length > 0 || refused.length > 0
            ? refused.length > 0
              ? { outcome: "partly", left, refused }
              : { outcome: "partly", left }
            : null,
        next: sent.every((kind) => result.filled.includes(kind)) ? "done" : "nextPage",
      };
    }
    case "siteChanged":
      return { notice: result, next: "siteLost" };
    case "noField":
    case "crossSiteFrame":
    case "notInControl":
    case "notSent":
    case "connectionLost":
    case "failed":
      return { notice: result, next: "stay" };
    default:
      return { notice: { outcome: "failed" }, next: "stay" };
  }
}

/**
 * What the sheet does after a tap placed a value, or didn't: `placed` goes back to the sheet
 * saying where it went; `again` keeps the bar for another tap, saying why; `back` returns to the
 * sheet with the value kept; `siteLost` ends the sheet's use.
 */
export function afterPlace(
  result: PreviewStreamViewerLoginResult,
):
  | { readonly next: "placed" | "back" | "siteLost"; readonly notice: SignInNotice }
  | { readonly next: "again"; readonly notice: SignInPlaceNotice } {
  switch (result.outcome) {
    case "placed":
      return { next: "placed", notice: result };
    case "notField":
    case "wrongField":
    case "moved":
    case "refused":
    case "crossSiteFrame":
      return { next: "again", notice: result };
    case "siteChanged":
      return { next: "siteLost", notice: result };
    case "notInControl":
    case "notSent":
    case "connectionLost":
    case "failed":
      return { next: "back", notice: result };
    default:
      return { next: "back", notice: { outcome: "failed" } };
  }
}

/** An http(s) origin in ASCII form, as the sheet pins it; anything else, opaque ones included, is null. */
export function pinnableSignInOrigin(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** The pinned site's host for display, and whether the page is plain http. */
export function signInSite(origin: string) {
  const url = new URL(origin);
  return { origin: url.origin, host: url.host, plainHttp: url.protocol === "http:" };
}
