import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { loadSettings } from "../lib/projects.ts";

const example = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "projects.example.json"), "utf8"),
) as { projects: { example: Record<string, unknown> } };

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-projects-"));
afterEach(() => {
  delete process.env["LOOP_PROJECTS"];
});

const settingsWith = (
  entry: Record<string, unknown>,
  more: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => {
  const file = NodePath.join(folder, "projects.json");
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      ...example,
      ...top,
      projects: { example: { ...example.projects.example, ...entry }, ...more },
    }),
  );
  process.env["LOOP_PROJECTS"] = file;
};

describe("loadSettings", () => {
  it("refuses two entries on one repo", () => {
    settingsWith({}, { other: { ...example.projects.example, project: "another" } });
    expect(() => loadSettings()).toThrow("example and other share owner/example");
  });
  it("reads the example as it is", () => {
    settingsWith({});
    expect(loadSettings()?.projects["example"]?.repo).toBe("owner/example");
  });
  it("reads an entry with no started state, which moves nothing at pickup", () => {
    settingsWith({ started: undefined });
    expect(loadSettings()?.projects["example"]?.started).toBeUndefined();
    settingsWith({});
    expect(loadSettings()?.projects["example"]?.started).toBe("In Progress");
  });
  it("refuses a started state that is the done state", () => {
    settingsWith({ started: "Done" });
    expect(() => loadSettings()).toThrow("example: started and done name one state, Done");
  });
  it("refuses a repo not written in lowercase, as the warden names it", () => {
    settingsWith({ repo: "Owner/Example" });
    expect(() => loadSettings()).toThrow("example: write repo in lowercase, owner/example");
  });
  it("proves nothing unless an entry asks, and refuses proving without Aristotle's CLI", () => {
    settingsWith({});
    expect(loadSettings()?.projects["example"]?.prove).toBeUndefined();
    settingsWith({ prove: { wait: "6 hours" } });
    expect(() => loadSettings()).toThrow(
      "example: prove needs aristotle's cli and config at the top of the settings",
    );
    settingsWith(
      { prove: { wait: "6 hours", watch: "20 minutes" } },
      {},
      {
        aristotle: {
          cli: "/usr/local/bin/aristotle",
          config: "/home/OWNER/.config/loop/aristotle",
        },
      },
    );
    expect(loadSettings()?.projects["example"]?.prove).toEqual({
      wait: "6 hours",
      watch: "20 minutes",
    });
  });
  it("refuses a relative path to Aristotle's CLI or login", () => {
    settingsWith(
      { prove: { wait: "6 hours" } },
      {},
      { aristotle: { cli: "/usr/local/bin/aristotle", config: "./aristotle-login" } },
    );
    expect(() => loadSettings()).toThrow();
  });
  it("refuses a proof wait that isn't a span", () => {
    settingsWith(
      { prove: { wait: "soon" } },
      {},
      {
        aristotle: {
          cli: "/usr/local/bin/aristotle",
          config: "/home/OWNER/.config/loop/aristotle",
        },
      },
    );
    expect(() => loadSettings()).toThrow();
  });
});
