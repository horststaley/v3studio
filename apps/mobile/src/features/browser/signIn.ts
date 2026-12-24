import type {
  PreviewStreamLoginFieldKind,
  PreviewStreamLoginRequest,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import type { PreviewStreamViewerLoginResult } from "./preview-stream-document";

export type SignInValues = Readonly<Record<PreviewStreamLoginFieldKind, string>>;

export const NO_SIGN_IN_VALUES: SignInValues = { username: "", password: "", oneTimeCode: "" };

/** What the sheet says after a fill; none of these carries a value. */
export type SignInNotice =
  | Exclude<
      PreviewStreamViewerLoginResult,
      { readonly outcome: "site" } | { readonly outcome: "filled" }
    >
  | {
      readonly outcome: "partly";
      readonly unsure: ReadonlyArray<PreviewStreamLoginFieldKind>;
      readonly missing: ReadonlyArray<PreviewStreamLoginFieldKind>;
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
      // A value that went nowhere stays in the sheet, and the sheet says which and why: two
      // fields fit it, its field didn't take it as it was, or none on this page is for it.
      const refused = result.refused ?? [];
      const missing = sent.filter(
        (kind) =>
          !result.filled.includes(kind) && !result.unsure.includes(kind) && !refused.includes(kind),
      );
      return {
        notice:
          result.unsure.length > 0 || missing.length > 0 || refused.length > 0
            ? refused.length > 0
              ? { outcome: "partly", unsure: result.unsure, missing, refused }
              : { outcome: "partly", unsure: result.unsure, missing }
            : null,
        next: sent.every((kind) => result.filled.includes(kind)) ? "done" : "nextPage",
      };
    }
    case "unsure": {
      // Nothing was typed; a value no field was even unsure about is named too, and may be for
      // the next page, as after a fill that left some out.
      const missing = sent.filter((kind) => !result.unsure.includes(kind));
      return missing.length > 0
        ? { notice: { outcome: "partly", unsure: result.unsure, missing }, next: "nextPage" }
        : { notice: result, next: "stay" };
    }
    case "siteChanged":
      return { notice: result, next: "siteLost" };
    case "site":
      return { notice: { outcome: "failed" }, next: "stay" };
    default:
      return { notice: result, next: "stay" };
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
