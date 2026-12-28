import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

import {
  dispatcherEntryIn,
  isSiteName,
  sitesOf,
  standingOf,
  USUAL_SITES,
} from "./dispatcherSites.ts";

const standing = (values: Parameters<typeof sitesOf>[0], site: string) =>
  standingOf(sitesOf(values), site);

describe("a dispatcher's sites", () => {
  it("opens GitHub and the package registries from the start, and nothing else", () => {
    for (const site of [
      "github.com",
      "codeload.github.com",
      "raw.githubusercontent.com",
      "results-receiver.actions.githubusercontent.com",
      "productionresultssa12.blob.core.windows.net",
      "registry.npmjs.org",
      "files.pythonhosted.org",
      "static.crates.io",
    ]) {
      expect(standing({}, site), site).toBe("allowed");
    }
    for (const site of [
      "docs.example.com",
      "notgithub.com",
      "someone.github.io",
      // A number GitHub doesn't name, which anyone could take.
      "productionresultssa20.blob.core.windows.net",
      "example.blob.core.windows.net",
    ]) {
      expect(standing({}, site), site).toBe("unasked");
    }
    // Every one is a name the settings would take.
    expect(USUAL_SITES.filter((site) => !isSiteName(site.replace(/^\*\./, "")))).toEqual([]);
  });

  it("lets a No win over a Yes, the usual sites and all sites", () => {
    const refused = { dispatcher_sites_refused: "docs.example.com *.github.com" };
    for (const values of [
      refused,
      { ...refused, dispatcher_sites: "docs.example.com" },
      { ...refused, dispatcher_sites: "*.example.com", dispatcher_all_sites: true },
    ]) {
      expect(standing(values, "docs.example.com")).toBe("refused");
      expect(standing(values, "api.github.com")).toBe("refused");
    }
    expect(standing({ ...refused, dispatcher_all_sites: true }, "other.example.com")).toBe(
      "allowed",
    );
  });

  it("reads `*.` as the site and all under it, and never as part of another name", () => {
    const values = { dispatcher_sites: "*.Example.com, plain.example.org" };
    expect(standing(values, "example.com")).toBe("allowed");
    expect(standing(values, "a.b.example.com")).toBe("allowed");
    expect(standing(values, "badexample.com")).toBe("unasked");
    expect(standing(values, "sub.plain.example.org")).toBe("unasked");
  });

  it("allows nothing by a word that is no site, and keeps one among the refused", () => {
    const sites = sitesOf({
      dispatcher_sites: "https://a.example.com * *.com",
      dispatcher_sites_refused: "https://b.example.com",
      dispatcher_all_sites: "true",
    });
    expect(sites).toEqual({
      all: false,
      allowed: USUAL_SITES,
      refused: ["https://b.example.com"],
    });
  });

  it("takes one site's whole name to ask for", () => {
    expect(isSiteName("docs.example.com")).toBe(true);
    for (const text of [
      "*.example.com",
      "example",
      "10.0.0.1",
      "a.example.com:8443",
      "a..b.com",
      "docs.localhost",
      "loop.internal",
      "npm.loop.internal",
    ]) {
      expect(isSiteName(text), text).toBe(false);
    }
    expect(isSiteName("localhost.example.com")).toBe(true);
  });
});

describe("dispatcherEntryIn", () => {
  const project = ProjectId.make("project-1");
  const now = 10 * 60_000;
  const entry = (sites: string, fields: Record<string, unknown> = {}, on = true) => ({
    on,
    values: { project: "project-1", dispatcher: true, dispatcher_sites: sites, ...fields },
  });
  const read = (
    entries: Record<string, unknown>,
    watched: Record<string, { project?: string; looked?: number }>,
  ) =>
    dispatcherEntryIn(
      new Map([["loop", { version: 1, values: { shared: {}, entries } }]]) as never,
      Object.entries(watched).map(([name, value]) => ({
        key: `loop/dispatcher/${name}/watched/`,
        value: { project: "project-1", looked: now, ...value },
      })),
      project,
      now,
    )?.["dispatcher_sites"];

  it("is the entry the loop watches, not the first by name", () => {
    // Saved with two on; the first runs in a linked environment, so the loop has only the second.
    const entries = { a: entry("a.example.com"), b: entry("b.example.com") };
    expect(read(entries, { b: {} })).toBe("b.example.com");
    expect(read(entries, { a: { looked: now - 9 }, b: { looked: now - 5 } })).toBe("b.example.com");
  });

  it("is none for an entry turned off, moved, unwatched or without a dispatcher", () => {
    expect(read({ a: entry("a.example.com", {}, false) }, { a: {} })).toBeUndefined();
    expect(read({ a: entry("a.example.com", { dispatcher: false }) }, { a: {} })).toBeUndefined();
    expect(read({ a: entry("a.example.com", { project: "project-2" }) }, { a: {} })).toBe(
      undefined,
    );
    expect(read({ a: entry("a.example.com") }, { a: { project: "project-2" } })).toBeUndefined();
    expect(read({ a: entry("a.example.com") }, {})).toBeUndefined();
    // Not looked at lately: gone from the machine file, or no watcher runs.
    for (const [looked, on] of [
      [now - 60_000, true],
      [now - 4 * 60_000, false],
      [now + 60_000, false],
    ] as const) {
      expect(read({ a: entry("a.example.com") }, { a: { looked } })).toBe(
        on ? "a.example.com" : undefined,
      );
    }
  });
});
