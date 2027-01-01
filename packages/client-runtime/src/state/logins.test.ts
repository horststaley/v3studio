import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LoginFailureReason, LoginStoreError, type LoginSummary } from "@t3tools/contracts/login";
import * as Redacted from "effect/Redacted";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { recordServerClock } from "../clock.ts";
import {
  type LoginDraft,
  loginDraft,
  loginFailureText,
  loginLine,
  loginNow,
  loginProblem,
  loginSaveInput,
  loginUseLine,
  loginYesRow,
} from "./logins.ts";

const saved: LoginSummary = {
  id: 7,
  name: "Shop",
  sites: ["shop.example.com", "pay.example.com:8443"],
  userName: "ana@example.com",
  hasCode: true,
};
const typed = (patch: Partial<LoginDraft>): LoginDraft => ({
  ...loginDraft(null),
  name: "Shop",
  sites: "shop.example.com",
  password: "kettle",
  ...patch,
});
const sitesOf = (sites: string) => loginSaveInput(typed({ sites }), null).input?.sites;

describe("loginSaveInput", () => {
  it("takes a site as people type or paste it", () => {
    expect(sitesOf("https://ana:x@Shop.Example.com/login?next=/#top")).toEqual([
      "shop.example.com",
    ]);
    expect(sitesOf("a.example, b.example:8080\nhttp://a.example/  c.example.")).toEqual([
      "a.example",
      "b.example:8080",
      "c.example",
    ]);
    expect(sitesOf("router")).toEqual(["router"]);
    // As a page's address has it: without its scheme's usual port.
    expect(sitesOf("https://a.example:443/x a.example:443 http://b.example:80")).toEqual([
      "a.example",
      "b.example",
    ]);
    expect(sitesOf("http://a.example:443 https://b.example:80 c.example:4430")).toEqual([
      "a.example:443",
      "b.example:80",
      "c.example:4430",
    ]);
  });

  it("refuses what no site is", () => {
    for (const sites of [
      "",
      " , ",
      "shop..example",
      "-shop.example",
      "*.example.com",
      "shop_1.example",
      "a.example:0",
      "a.example:70000",
      "a.example, not/a site!",
      "[::1]",
      `${"a".repeat(64)}.example`,
      Array.from({ length: 11 }, (_, i) => `s${i}.example`).join(" "),
    ]) {
      expect(loginSaveInput(typed({ sites }), null).problem, sites).toBe("invalid_sites");
    }
  });

  it("needs a name and, for a new login, a password", () => {
    expect(loginSaveInput(typed({ name: "  " }), null).problem).toBe("invalid_name");
    expect(loginSaveInput(typed({ name: "é".repeat(101) }), null).problem).toBe("invalid_name");
    expect(loginSaveInput(typed({ password: "" }), null).problem).toBe("invalid_password");
  });

  it("sends a new login's password and key as they are, spaces around a key aside", () => {
    const { input } = loginSaveInput(typed({ password: " a b ", setupKey: " JBSW Y3DP " }), null);
    expect(input).toMatchObject({ name: "Shop", sites: ["shop.example.com"], userName: "" });
    expect(input).not.toHaveProperty("id");
    expect(Redacted.value(input!.password!)).toBe(" a b ");
    expect(Redacted.value(input!.setupKey as Redacted.Redacted<string>)).toBe("JBSW Y3DP");
    // Neither shows up where the input is printed.
    expect(JSON.stringify(input)).not.toContain("JBSW");
  });

  it("leaves out what a saved login keeps, and takes its 2-factor key away only when told", () => {
    const kept = loginSaveInput(loginDraft(saved), saved).input;
    expect(kept).toEqual({
      id: 7,
      name: "Shop",
      sites: ["shop.example.com", "pay.example.com:8443"],
      userName: "ana@example.com",
    });
    const removed = loginSaveInput({ ...loginDraft(saved), removeCode: true }, saved).input;
    expect(removed).toEqual({ ...kept, setupKey: null });
  });
});

describe("what the pages say", () => {
  it("has the server's sentence for each reason, and the field it is about", () => {
    for (const reason of LoginFailureReason.literals) {
      const error = new LoginStoreError({ reason });
      expect(loginFailureText(error)).toBe(error.message);
      expect(loginProblem(error)).toEqual(loginProblem(reason));
    }
    expect(loginProblem("invalid_setup_key").field).toBe("setupKey");
    expect(loginProblem("full")).not.toHaveProperty("field");
    expect(loginProblem(new Error("Offline."))).toEqual({ text: "Offline." });
  });

  it("puts a login's user name before its sites, and leaves out a key's", () => {
    expect(loginLine(saved)).toBe("ana@example.com · shop.example.com, pay.example.com:8443");
    expect(loginLine({ ...saved, userName: "" })).toBe("shop.example.com, pay.example.com:8443");
  });
});

it("tells which Yes still holds, for whom, and how long yet in whole minutes", () => {
  const yes = {
    loginId: 7,
    site: "shop.example.com",
    thread: "Sort the open orders",
    project: "Garden tools",
    until: "2026-12-30T10:04:01.000Z",
  };
  const now = Date.parse("2026-12-30T10:00:00.000Z");
  expect(loginYesRow(yes, [saved], mSource, now)).toEqual({
    label: "Shop · shop.example.com",
    description: "Sort the open orders · Garden tools · Expires in 5m",
  });
  // Deleted meanwhile: its Yes gives nothing out, but it is still there to end.
  expect(loginYesRow(yes, [], mSource, now).label).toBe("shop.example.com");
});

it("goes by the server's clock, in whole minutes", () => {
  const environmentId = EnvironmentId.make("logins-clock");
  const now = Date.parse("2026-12-30T10:04:00.000Z");
  expect(loginNow(environmentId, now)).toBe(now);
  // This device is four minutes ahead of the server.
  recordServerClock(environmentId, {
    serverTimeMs: now - 4 * 60_000 + 500,
    requestedAtMs: now,
    receivedAtMs: now,
  });
  expect(loginNow(environmentId, now)).toBe(Date.parse("2026-12-30T10:00:00.000Z"));
});

it("tells a login's last use", () => {
  const now = Date.parse("2026-12-30T10:00:00.000Z");
  const said = (at: string) =>
    loginUseLine({ at, thread: "Sort the open orders", project: "Garden tools" }, mSource, now);
  expect(said("2026-12-30T09:55:00.000Z")).toBe(
    "Last used 5m ago · Sort the open orders · Garden tools",
  );
  expect(said("2026-12-30T10:00:30.000Z")).toBe(
    "Last used just now · Sort the open orders · Garden tools",
  );
});
