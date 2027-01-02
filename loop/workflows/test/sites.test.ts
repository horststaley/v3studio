import { describe, expect, it } from "vite-plus/test";

import { afterAnswer, notSites, notSshSites } from "../lib/sites.ts";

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
      "docs.localhost",
      "*.loop.internal",
    ];
    expect(notSites(["ok.example.com", ...wrong].join(" "))).toEqual(wrong);
    // The proxy reads no name over 253 characters.
    const longest = `${"a.".repeat(125)}com`;
    expect(notSites(`${longest} *.${longest} a${longest}`)).toEqual([`a${longest}`]);
  });

  it("takes one whole name for SSH, and never GitHub's", () => {
    expect(notSshSites("git.example.com, notgithub.com github.com.example.org")).toEqual([]);
    const wrong = ["*.example.com", "git.example.com:22", "github.com", "ssh.github.com"];
    expect(notSshSites(["git.example.com", ...wrong].join(" "))).toEqual(wrong);
  });

  /** An entry of project `p-1` after an answer about `site`, without its project. */
  const after = (
    fields: Record<string, string>,
    site: string,
    answer: Parameters<typeof afterAnswer>[3],
    ssh?: boolean,
  ) => {
    const made = afterAnswer({ values: { project: "p-1", ...fields } }, "p-1", site, answer, ssh);
    const { project, ...values } = made!.values;
    expect(project).toBe("p-1");
    return { values, shut: made!.shut };
  };

  it("moves a site between the lists, whatever it was before", () => {
    const fields = { dispatcher_sites: "a.example.com b.example.com" };
    expect(after(fields, "b.example.com", "no")).toEqual({
      values: { dispatcher_sites: "a.example.com", dispatcher_sites_refused: "b.example.com" },
      shut: null,
    });
    expect(after({ dispatcher_sites_refused: "c.example.com" }, "c.example.com", "site")).toEqual({
      values: { dispatcher_sites: "c.example.com", dispatcher_sites_refused: "" },
      shut: null,
    });
    expect(after(fields, "c.example.com", "all")).toEqual({
      values: { ...fields, dispatcher_all_sites: true },
      shut: null,
    });
  });

  it("keeps an answer about SSH apart from the sites over https", () => {
    const site = "git.example.com";
    const fields = { dispatcher_sites: site };
    const open = { dispatcher_ssh_sites: site, dispatcher_ssh_sites_refused: "" };
    expect(after(fields, site, "site", true)).toEqual({
      values: { ...fields, ...open },
      shut: null,
    });
    expect(after({ ...fields, ...open }, site, "no", true).values).toEqual({
      ...fields,
      dispatcher_ssh_sites: "",
      dispatcher_ssh_sites_refused: site,
    });
    expect(after({ dispatcher_ssh_sites_refused: site }, site, "site", true).values).toEqual(open);
    expect(after({ dispatcher_sites_refused: "*.example.com" }, site, "site", true).shut).toBe(
      "*.example.com",
    );
  });

  it("names the No that keeps a site closed after a Yes", () => {
    const shut = (refused: string, site: string, answer: "site" | "all") =>
      after({ dispatcher_sites_refused: refused }, site, answer).shut;
    expect(shut("x.dev *.example.com", "docs.example.com", "site")).toBe("*.example.com");
    expect(shut("*.example.com", "example.com", "site")).toBe("*.example.com");
    expect(shut("docs.example.com", "docs.example.com", "all")).toBe("docs.example.com");
    expect(shut("*.example.com", "badexample.com", "site")).toBeNull();
    expect(shut("docs.example.com", "docs.example.com", "site")).toBeNull();
  });

  it("answers nothing in an entry that is another project's by now, or gone", () => {
    const moved = { values: { project: "p-2" } };
    expect(afterAnswer(moved, "p-1", "docs.example.com", "site")).toBeUndefined();
    expect(afterAnswer(undefined, "p-1", "docs.example.com", "no")).toBeUndefined();
  });
});
