import { describe, expect, it } from "vite-plus/test";

import { scriptLiteral } from "./preview-stream-document";
import {
  afterSignIn,
  keptSignInValues,
  NO_SIGN_IN_VALUES,
  pinnableSignInOrigin,
  signInFieldProps,
  signInKinds,
  signInRequest,
  signInSite,
} from "./signIn";

// Made-up values only.
const values = { username: "fixture-user", password: "made-up", oneTimeCode: "424242" };

describe("sign-in sheet", () => {
  it("offers fields a password manager can fill, the password hidden", () => {
    expect(signInFieldProps("username", "ios")).toEqual({
      autoComplete: "username",
      textContentType: "username",
      secureTextEntry: false,
    });
    expect(signInFieldProps("password", "ios")).toEqual({
      autoComplete: "current-password",
      textContentType: "password",
      secureTextEntry: true,
    });
    expect(signInFieldProps("oneTimeCode", "ios")).toMatchObject({
      autoComplete: "one-time-code",
      textContentType: "oneTimeCode",
      secureTextEntry: false,
    });
    expect(signInFieldProps("oneTimeCode", "android").autoComplete).toBe("sms-otp");
  });

  it("sends only the values given", () => {
    expect(
      signInRequest("r1", "https://login.example.test", { ...values, oneTimeCode: "" }),
    ).toEqual({
      type: "login",
      requestId: "r1",
      origin: "https://login.example.test",
      username: "fixture-user",
      password: "made-up",
    });
  });

  it("drops filled values and keeps the rest for the login's next page", () => {
    const filled = { outcome: "filled", filled: ["username"], unsure: [] } as const;
    expect(signInKinds(values)).toEqual(["username", "password", "oneTimeCode"]);
    expect(keptSignInValues(values, filled)).toEqual({
      username: "",
      password: "made-up",
      oneTimeCode: "424242",
    });
    // The sheet names what had no field here, for the page to ask for next or the owner to enter.
    expect(afterSignIn(signInKinds(values), filled)).toEqual({
      notice: { outcome: "partly", unsure: [], missing: ["password", "oneTimeCode"] },
      next: "nextPage",
    });
    const all = {
      outcome: "filled",
      filled: ["username", "password", "oneTimeCode"],
      unsure: [],
    } as const;
    expect(keptSignInValues(values, all)).toEqual(NO_SIGN_IN_VALUES);
    expect(afterSignIn(signInKinds(values), all)).toEqual({ notice: null, next: "done" });
    // Only the kinds sent decide whether the sheet is done.
    expect(afterSignIn(["username"], filled)).toEqual({ notice: null, next: "done" });
  });

  it("keeps a value no field could be chosen for, and says which", () => {
    const partly = { outcome: "filled", filled: ["password"], unsure: ["username"] } as const;
    expect(keptSignInValues(values, partly)).toEqual({ ...values, password: "" });
    expect(afterSignIn(signInKinds(values), partly)).toEqual({
      notice: { outcome: "partly", unsure: ["username"], missing: ["oneTimeCode"] },
      next: "nextPage",
    });
    const none = { outcome: "unsure", unsure: ["password", "oneTimeCode"] } as const;
    expect(keptSignInValues(values, none)).toBe(values);
    // The username, sent but with no field at all, is named as well.
    expect(afterSignIn(signInKinds(values), none)).toEqual({
      notice: { outcome: "partly", unsure: ["password", "oneTimeCode"], missing: ["username"] },
      next: "nextPage",
    });
    expect(afterSignIn(["password", "oneTimeCode"], none)).toEqual({ notice: none, next: "stay" });
    // A value its field refused is named as refused, not as missing.
    const refused = {
      outcome: "filled",
      filled: ["username"],
      unsure: [],
      refused: ["oneTimeCode"],
    } as const;
    expect(afterSignIn(["username", "password", "oneTimeCode"], refused)).toEqual({
      notice: { outcome: "partly", unsure: [], missing: ["password"], refused: ["oneTimeCode"] },
      next: "nextPage",
    });
  });

  it("clears every value once the page has left the site", () => {
    const result = { outcome: "siteChanged", origin: "https://other.test" } as const;
    expect(keptSignInValues(values, result)).toEqual(NO_SIGN_IN_VALUES);
    expect(afterSignIn(signInKinds(values), result)).toEqual({ notice: result, next: "siteLost" });
  });

  it("keeps the values and says why when nothing was typed", () => {
    for (const result of [
      { outcome: "noField" },
      { outcome: "crossSiteFrame", origin: "https://idp.test" },
      { outcome: "notInControl" },
      { outcome: "notSent" },
      { outcome: "connectionLost" },
      { outcome: "failed" },
    ] as const) {
      expect(keptSignInValues(values, result)).toBe(values);
      expect(afterSignIn(signInKinds(values), result)).toEqual({ notice: result, next: "stay" });
    }
  });

  it("pins only an http(s) origin in ASCII form", () => {
    expect(pinnableSignInOrigin("https://xn--bcher-kva.example.test")).toBe(
      "https://xn--bcher-kva.example.test",
    );
    expect(pinnableSignInOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    for (const refused of [
      null,
      "null",
      "https://bücher.example.test",
      "https://login.example.test/",
      "about:blank",
      "data:text/html,x",
      "blob:https://login.example.test/0f",
      "file:///etc",
      "javascript:alert(1)",
    ]) {
      expect(pinnableSignInOrigin(refused), String(refused)).toBeNull();
    }
    expect(signInSite("http://localhost:3000")).toEqual({
      origin: "http://localhost:3000",
      host: "localhost:3000",
      plainHttp: true,
    });
    expect(signInSite("https://login.example.test").plainHttp).toBe(false);
  });

  it("encodes a request as one string inside any script", () => {
    const request = {
      type: "login",
      password: `q"uo'te \\ back\\slash 😀 \u2028line\u2029para </script><script>alert(1)</script>`,
    };
    const literal = scriptLiteral(request);
    expect(literal).not.toMatch(/[\u2028\u2029]|<\/script/i);
    expect(new Function(`return ${literal};`)()).toEqual(request);
  });
});
