import { describe, expect, it } from "vite-plus/test";

import { linkedPullRequestTarget } from "./issuePresentation";

describe("linkedPullRequestTarget", () => {
  const url = "https://github.com/acme/archimedes/pull/3";

  it("opens a git host's linked pull request on that host, as before", () => {
    expect(linkedPullRequestTarget("github", "github.com", url, undefined)).toEqual({
      host: "github.com",
    });
    expect(linkedPullRequestTarget("github", undefined, url, undefined)).toEqual({});
  });

  it("opens a standalone tracker's linked pull request on the project's own git host only", () => {
    expect(
      linkedPullRequestTarget("v3studio", "v3studio", url, "github.com/acme/archimedes"),
    ).toEqual({ host: "github.com" });
    expect(
      linkedPullRequestTarget(
        "linear",
        "linear.app",
        "https://GitHub.com/acme/app/pull/1",
        "github.com/acme/archimedes",
      ),
    ).toEqual({ host: "github.com" });
    // Another git host, or no project checkout, leaves it to its address.
    expect(
      linkedPullRequestTarget(
        "v3studio",
        "v3studio",
        "https://gitlab.com/acme/app/-/merge_requests/7",
        "github.com/acme/archimedes",
      ),
    ).toBeNull();
    expect(linkedPullRequestTarget("v3studio", "v3studio", url, undefined)).toBeNull();
    expect(
      linkedPullRequestTarget("v3studio", "v3studio", "acme/archimedes#3", "github.com/a/b"),
    ).toBeNull();
  });
});
