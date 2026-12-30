import { describe, expect, it } from "vite-plus/test";

import { scriptLiteral } from "./preview-stream-document";
import {
  afterPlace,
  afterSignIn,
  keptSignInValues,
  NO_SIGN_IN_VALUES,
  pinnableSignInOrigin,
  secretFieldProps,
  signInFieldProps,
  signInKinds,
  signInPlaceRequest,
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

  it.each([
    ["ios", { autoComplete: "one-time-code", keyboardType: "numbers-and-punctuation" }],
    ["android", { autoComplete: "sms-otp" }],
  ] as const)(
    "gives a private card's fields the same on %s, and a key or setting none",
    (os, code) => {
      expect(secretFieldProps("username", os)).toEqual({
        autoComplete: "username",
        textContentType: "username",
      });
      expect(secretFieldProps("password", os)).toEqual({
        autoComplete: "current-password",
        textContentType: "password",
      });
      expect(secretFieldProps("oneTimeCode", os)).toEqual({
        ...code,
        textContentType: "oneTimeCode",
      });
      // A card's key has null; a setting names no kind at all.
      for (const none of [null, undefined]) {
        expect(secretFieldProps(none, os)).toEqual({
          autoComplete: "off",
          textContentType: "none",
        });
      }
    },
  );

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

  it("drops filled values and keeps the rest for a tap or the login's next page", () => {
    const filled = { outcome: "filled", filled: ["username"] } as const;
    expect(signInKinds(values)).toEqual(["username", "password", "oneTimeCode"]);
    expect(keptSignInValues(values, filled)).toEqual({
      username: "",
      password: "made-up",
      oneTimeCode: "424242",
    });
    // The sheet names what the page marked no field for, which waits for a tap on its field.
    expect(afterSignIn(signInKinds(values), filled)).toEqual({
      notice: { outcome: "partly", left: ["password", "oneTimeCode"] },
      next: "nextPage",
    });
    const all = { outcome: "filled", filled: ["username", "password", "oneTimeCode"] } as const;
    expect(keptSignInValues(values, all)).toEqual(NO_SIGN_IN_VALUES);
    expect(afterSignIn(signInKinds(values), all)).toEqual({ notice: null, next: "done" });
    // Only the kinds sent decide whether the sheet is done.
    expect(afterSignIn(["username"], filled)).toEqual({ notice: null, next: "done" });
    // A value its field refused is named as refused, not as left.
    const refused = { outcome: "filled", filled: ["username"], refused: ["oneTimeCode"] } as const;
    expect(afterSignIn(["username", "password", "oneTimeCode"], refused)).toEqual({
      notice: { outcome: "partly", left: ["password"], refused: ["oneTimeCode"] },
      next: "nextPage",
    });
  });

  it("sends one value for the field under a tap, and goes by what the tap did", () => {
    expect(
      signInPlaceRequest("r2", "https://login.example.test", "password", "made-up", {
        x: 10,
        y: 20,
        frame: 7,
      }),
    ).toEqual({
      type: "loginPlace",
      requestId: "r2",
      origin: "https://login.example.test",
      kind: "password",
      x: 10,
      y: 20,
      frame: 7,
      value: "made-up",
    });
    // Typed: that value goes, and the sheet says which kind of field took it.
    const placed = { outcome: "placed", kind: "password", field: "password" } as const;
    expect(keptSignInValues(values, placed)).toEqual({ ...values, password: "" });
    expect(afterPlace(placed)).toEqual({ next: "placed", notice: placed });
    // Nothing usable under the tap: the bar stays for another, and the value with it.
    for (const result of [
      { outcome: "notField" },
      { outcome: "wrongField", field: "notPassword" },
      { outcome: "moved" },
      { outcome: "refused" },
      { outcome: "crossSiteFrame", origin: "https://idp.test" },
    ] as const) {
      expect(keptSignInValues(values, result)).toBe(values);
      expect(afterPlace(result)).toEqual({ next: "again", notice: result });
    }
    const left = { outcome: "siteChanged", origin: "https://other.test", typed: true } as const;
    expect(keptSignInValues(values, left)).toEqual(NO_SIGN_IN_VALUES);
    expect(afterPlace(left)).toEqual({ next: "siteLost", notice: left });
    for (const result of [
      { outcome: "notInControl" },
      { outcome: "notSent" },
      { outcome: "connectionLost" },
      { outcome: "failed" },
    ] as const) {
      expect(afterPlace(result)).toEqual({ next: "back", notice: result });
    }
    expect(afterPlace({ outcome: "noField" })).toEqual({
      next: "back",
      notice: { outcome: "failed" },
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
