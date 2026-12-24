import type {
  PreviewStreamLoginFieldKind,
  PreviewStreamLoginRequest,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import type { PreviewStreamViewerLoginResult } from "./preview-stream-document";

export type SignInValues = Readonly<Record<PreviewStreamLoginFieldKind, string>>;

export const NO_SIGN_IN_VALUES: SignInValues = { username: "", password: "", oneTimeCode: "" };

/** What the sheet says after a fill; none of these carries a value. */
export type SignInNotice = Exclude<
  PreviewStreamViewerLoginResult,
  { readonly outcome: "site" } | { readonly outcome: "filled" }
>;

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

/**
 * The sheet after a fill. Filled values go at once; the rest stay for a login's next page, unless
 * the page left the site, which ends the sheet's use and clears everything.
 */
export function afterSignIn(
  values: SignInValues,
  result: PreviewStreamViewerLoginResult,
): {
  readonly values: SignInValues;
  readonly notice: SignInNotice | null;
  readonly next: "done" | "nextPage" | "stay" | "siteLost";
} {
  switch (result.outcome) {
    case "filled": {
      const rest: SignInValues = {
        username: result.filled.includes("username") ? "" : values.username,
        password: result.filled.includes("password") ? "" : values.password,
        oneTimeCode: result.filled.includes("oneTimeCode") ? "" : values.oneTimeCode,
      };
      return { values: rest, notice: null, next: hasSignInValues(rest) ? "nextPage" : "done" };
    }
    case "siteChanged":
      return { values: NO_SIGN_IN_VALUES, notice: result, next: "siteLost" };
    case "site":
      return { values, notice: { outcome: "failed" }, next: "stay" };
    default:
      return { values, notice: result, next: "stay" };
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
