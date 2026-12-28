import { describe, expect, it } from "vite-plus/test";

import { LOG_LIMIT, LOG_READ_BYTES, logEnd, logShare, LOGS_LIMIT } from "../lib/logs.ts";

const TIME = "2026-12-16T00:00:00.1234567Z ";
const letters = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3";
const end = (text: string, limit = LOG_LIMIT) => logEnd(text, true, limit).end;

describe("the end of a job's log", () => {
  it("loses GitHub's times and colours, and keeps the lines", () => {
    expect(
      logEnd(
        `\ufeff${TIME}\u001b[31mFAIL\u001b[0m a.test.ts\r\n${TIME}  expected 1\r\n`,
        true,
        100,
      ),
    ).toEqual({ end: "FAIL a.test.ts\n  expected 1", cut: false });
  });

  it("is cut to the limit from a line's start, and says so", () => {
    const lines = Array.from({ length: 50_000 }, (_, index) => `${TIME}line ${index}`).join("\n");
    const cut = logEnd(lines, true, 1_000);
    expect(cut.cut).toBe(true);
    expect(cut.end.length).toBeLessThanOrEqual(1_000);
    expect(cut.end).toMatch(/^line \d+\n[\s\S]*line 49999$/);
    // What was read began in the middle of a line, which is dropped.
    expect(logEnd("of a line\nwhole", false, 1_000)).toEqual({ end: "whole", cut: true });
    // One line longer than the limit keeps its end, never half of a character.
    expect(end(`${"x".repeat(50)}\u{1f600}${"y".repeat(9)}`, 10)).toBe("y".repeat(9));
  });

  it("leaves out a line whose start wasn't read, also when it is the only one", () => {
    const rest = "A".repeat(LOG_LIMIT * 2);
    expect(logEnd(rest, false, LOG_LIMIT)).toEqual({ end: "", cut: true });
    expect(logEnd(`${rest}\n`, false, LOG_LIMIT)).toEqual({ end: "", cut: true });
    expect(logEnd(`${rest}\nafter`, false, LOG_LIMIT)).toEqual({ end: "after", cut: true });
  });

  it("gives every failed job a share of what a brief takes", () => {
    expect(logShare(1)).toBe(LOG_LIMIT);
    expect(logShare(100) * 100).toBeLessThanOrEqual(LOGS_LIMIT);
  });

  // Each is built from parts, so no whole key's shape is in the source.
  it.each([
    ["a GitHub token", `token is ${["ghs", letters].join("_")}`],
    ["one with a colour inside", `${["ghs", letters.slice(0, 9)].join("_")}\u001b[1m${letters}`],
    ["an npm token", ["npm", letters].join("_")],
    ["an authorization header", `Authorization: Basic ${letters}==`],
    ["a bearer token", `curl -H 'x: Bearer ${letters}'`],
    ["a password in an address", `https://bot:${letters}@example.com/x`],
    ["a named secret", `DEPLOY_TOKEN=${letters}`],
    ["a quoted one", `"api_key": "${letters}"`],
  ])("leaves out %s", (_, line) => {
    const kept = end(`before\n${line}\nafter`);
    expect(kept).toContain("[removed]");
    expect(kept).not.toContain(letters.slice(12));
    expect(kept).toMatch(/^before\n[\s\S]*\nafter$/);
  });

  it("leaves out a private key, also one whose first line came before what was read", () => {
    const close = ["-----END RSA", "PRIVATE KEY-----"].join(" ");
    const open = ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ");
    const body = Array.from({ length: 5 }, () => `${TIME}${letters}`).join("\n");
    expect(end(`x\n${TIME}${open}\n${body}\n${TIME}${close}\nafter`)).toBe("x\n[removed]\nafter");
    expect(logEnd(`cut\n${body}\n${TIME}${close}\nafter`, false, LOG_LIMIT).end).toBe(
      "[removed]\nafter",
    );
    // A test that only prints a key's last line hides nothing before it.
    expect(end(`failed\n${close}\nafter`)).toBe(`failed\n${close}\nafter`);
  });

  it("leaves out every line that is only long base64, wherever it stands", () => {
    const long = letters.repeat(2).slice(0, 64);
    // A key whose first line wasn't read and whose last was never printed.
    const body = Array.from({ length: 5 }, () => `${TIME}${long}`).join("\n");
    const blank = `${TIME}\n`.repeat(100);
    expect(logEnd(`cut\n${body}\n${blank}${TIME}after`, false, LOG_LIMIT).end).toMatch(
      /^(\[removed\]\n){5}\n+after$/,
    );
    // One whose line holds the shape of another secret.
    const shaped = `${["AK", "IAABCDEFGHIJKLMNOP"].join("")}+${letters}`;
    expect(logEnd(`cut\n${shaped}\n${long}\nafter`, false, LOG_LIMIT).end).toBe(
      "[removed]\n[removed]\nafter",
    );
    expect(end(`before\n  "${long}==",\nbetween\n+ ${long}\nafter`)).toBe(
      "before\n[removed]\nbetween\n[removed]\nafter",
    );
  });

  it("keeps a commit, a path in an error and a line of marks", () => {
    const kept = [
      "a9".repeat(20),
      "    at run (/home/runner/work/studio/studio/packages/server/src/workflows/engine.ts:50:3)",
      "    at /home/runner/work/studio/studio/packages/server/src/workflows/engine.ts:50:3",
      "=".repeat(80),
    ].join("\n");
    expect(end(kept)).toBe(kept);
  });

  it("removes a secret before it cuts, so the cut never leaves half of one", () => {
    const secret = ["ghs", letters].join("_");
    for (let limit = 1; limit < secret.length + 10; limit++) {
      expect(end(`x ${secret} y`, limit)).not.toMatch(/[A-Za-z0-9]{10}/);
    }
  });

  it("leaves out what a variable for a secret is set to, also without a digit", () => {
    expect(end("DB_PASSWORD=correcthorsebattery\nexport API_TOKEN='onlylettershere'")).toBe(
      "DB_PASSWORD=[removed]\nexport API_TOKEN='[removed]'",
    );
    expect(end("APIKEY=correcthorsebattery\nMY_PRIVATEKEY=correcthorsebattery")).toBe(
      "APIKEY=[removed]\nMY_PRIVATEKEY=[removed]",
    );
  });

  it("keeps a type or a name in an error, which is no secret", () => {
    const error = "Type '{ token: string; password: undefined }' is not assignable";
    expect(end(error)).toBe(error);
  });

  it.each([
    "eyJaaaaaaaa-",
    "token=",
    "a.a-",
    "://a:",
    "bearer ",
    "authorization: ",
    "-----END ",
    "aB3dE5gH7jK9mN1p\n",
    "aB3d",
  ])("reads a log that repeats %j, written to make it slow, within the test's time", (part) => {
    const log = part.repeat(Math.ceil(LOG_READ_BYTES / part.length));
    expect(end(log).length).toBeLessThanOrEqual(LOG_LIMIT);
    expect(logEnd(`\n${log}`, false, LOG_LIMIT).end.length).toBeLessThanOrEqual(LOG_LIMIT);
  });
});
