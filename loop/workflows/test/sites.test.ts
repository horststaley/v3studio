import { describe, expect, it } from "vite-plus/test";

import { answered, notSites } from "../lib/sites.ts";

describe("a dispatcher's sites in the loop's settings", () => {
  it("names the words that are no site", () => {
    expect(notSites("docs.example.com, *.Example.org\n a.b-c.dev")).toEqual([]);
    expect(notSites(undefined)).toEqual([]);
    const wrong = [
      "https://example.com",
      "example.com:8443",
      "localhost",
      "10.0.0.1",
      "*.com",
      "*",
    ];
    expect(notSites(["ok.example.com", ...wrong].join(" "))).toEqual(wrong);
    // The proxy reads no name over 253 characters.
    const longest = `${"a.".repeat(125)}com`;
    expect(notSites(`${longest} *.${longest} a${longest}`)).toEqual([`a${longest}`]);
  });

  it("moves a site between the lists, whatever it was before", () => {
    const fields = { dispatcher_sites: "a.example.com b.example.com" };
    expect(answered(fields, "b.example.com", "no")).toEqual({
      dispatcher_sites: "a.example.com",
      dispatcher_sites_refused: "b.example.com",
    });
    expect(
      answered({ dispatcher_sites_refused: "c.example.com" }, "c.example.com", "site"),
    ).toEqual({ dispatcher_sites: "c.example.com", dispatcher_sites_refused: "" });
    expect(answered(fields, "c.example.com", "all")).toEqual({ dispatcher_all_sites: true });
  });
});
