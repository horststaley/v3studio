import { describe, expect, it } from "@effect/vitest";

import "./globals.ts";
import { gateDescription } from "../lib/decide.ts";
import { ciOn, comment, land, withKnownLimits } from "../lib/github.ts";
import { BRANCH, fakeGitHub, GATE_APP, REPO, sha } from "./harness.ts";

const HEAD = sha("head");
const RUN = "run-1";
const noHolds = () => Effect.succeed(0);

/** GitHub with PR 7 open at HEAD on main, and `loop/gate` for it posted by the warden's App. */
const gated = Effect.fn("gated")(function* (
  statuses: ReadonlyArray<{ description: string; login?: string }> = [],
) {
  const github = yield* Effect.acquireRelease(Effect.promise(fakeGitHub), (made) =>
    Effect.sync(made.close),
  );
  github.state.pulls.set(7, {
    number: 7,
    state: "open",
    merged: false,
    head: HEAD,
    headRef: BRANCH,
    headRepo: REPO,
    base: "main",
  });
  for (const status of [
    { description: gateDescription({ seq: 3, pr: `${REPO}#7`, base: "main", run: RUN }) },
    ...statuses,
  ]) {
    github.state.status(HEAD, {
      context: "loop/gate",
      state: "success",
      description: status.description,
      creator: { login: status.login ?? GATE_APP },
    });
  }
  return github;
});

const at = { repo: REPO, number: 7, head: HEAD, base: "main", run: RUN, seq: 3 } as const;
const landed = (
  github: { readonly config: Parameters<typeof land>[0] },
  holds: (pr: string) => Effect.Effect<number, Error> = noHolds,
) => land(github.config, { ...at, method: "squash" }, holds);

describe("ciOn", () => {
  it.live("reads pending CI on a PR that conflicts with its base as the conflict", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.conflicted = true;
      expect(yield* ciOn(github.config, REPO, 7)).toEqual({
        head: HEAD,
        state: "conflict",
        failing: [],
      });
    }),
  );

  it.live("reads it as pending while GitHub hasn't worked the conflict out yet", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.conflicted = true;
      github.state.unknown.set(7, 1);
      expect((yield* ciOn(github.config, REPO, 7)).state).toBe("pending");
      expect((yield* ciOn(github.config, REPO, 7)).state).toBe("conflict");
    }),
  );

  it.live("never puts a conflict over checks that finished", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.conflicted = true;
      github.state.status(HEAD, {
        context: "ci/build",
        state: "failure",
        description: null,
        creator: { login: "ci[bot]" },
      });
      expect(yield* ciOn(github.config, REPO, 7)).toEqual({
        head: HEAD,
        state: "failing",
        failing: ["ci/build: failure"],
      });
    }),
  );
});

describe("land", () => {
  it.live("merges the gated head, naming that head to GitHub", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      expect(yield* landed(github)).toEqual({ outcome: "merged", sha: sha(`merged ${HEAD}`) });
      expect(github.state.merges).toEqual([{ number: 7, sha: HEAD, method: "squash" }]);
    }),
  );

  it.live("run again after its merge, reports the merge and asks GitHub for no other", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      yield* landed(github);
      expect(yield* landed(github)).toEqual({ outcome: "merged", sha: sha(`merged ${HEAD}`) });
      expect(github.state.merges).toHaveLength(1);
    }),
  );

  it.live("doesn't merge when the head's newest gate status names another PR", () =>
    Effect.gen(function* () {
      const github = yield* gated([
        { description: gateDescription({ seq: 4, pr: `${REPO}#8`, base: "main", run: "run-2" }) },
      ]);
      const result = yield* landed(github);
      expect(result.outcome).toBe("refused");
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't merge on a gate status someone else posted", () =>
    Effect.gen(function* () {
      const github = yield* gated([
        {
          description: gateDescription({ seq: 3, pr: `${REPO}#7`, base: "main", run: RUN }),
          login: "someone",
        },
      ]);
      expect((yield* landed(github)).outcome).toBe("refused");
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't merge a head that moved after the gate", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.push(7, sha("later"));
      expect(yield* landed(github)).toEqual({ outcome: "moved", head: sha("later") });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't merge when the base changed after the gate", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.base = "release";
      expect((yield* landed(github)).outcome).toBe("refused");
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't merge while the owner holds the PR", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const result = yield* landed(github, () => Effect.succeed(1));
      expect(result).toEqual({
        outcome: "refused",
        why: `${REPO}#7 has 1 of the owner's holds on it`,
      });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("reads the PR again after the holds, and doesn't merge a base changed meanwhile", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const result = yield* landed(github, () =>
        Effect.sync(() => {
          github.state.pulls.get(7)!.base = "release";
          return 0;
        }),
      );
      expect(result).toEqual({
        outcome: "refused",
        why: `${REPO}#7 now merges into release, not main`,
      });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't count a merge at the gated head into another base as its own", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      Object.assign(github.state.pulls.get(7)!, { base: "release", merged: true, state: "closed" });
      expect((yield* landed(github)).outcome).toBe("refused");
    }),
  );

  it.live("hands a conflict with the base to the builder", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.conflicted = true;
      expect(yield* landed(github)).toEqual({ outcome: "conflict" });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("doesn't count a merge done at another head as its own", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const pull = github.state.pulls.get(7)!;
      Object.assign(pull, { head: sha("other"), merged: true, state: "closed" });
      expect((yield* landed(github)).outcome).toBe("refused");
    }),
  );
});

describe("land, on a draft", () => {
  /** The gated PR, opened as a draft. */
  const drafted = Effect.fn("drafted")(function* () {
    const github = yield* gated();
    github.state.pulls.get(7)!.draft = true;
    return github;
  });

  it.live("takes it out of draft as the App, then merges the gated head", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      expect(yield* landed(github)).toEqual({ outcome: "merged", sha: sha(`merged ${HEAD}`) });
      expect(github.state.readies).toEqual([7]);
      expect(github.state.merges).toEqual([{ number: 7, sha: HEAD, method: "squash" }]);
      // Out of draft only just before the merge, after every other check.
      const calls = github.state.calls;
      expect(calls.indexOf("POST /graphql")).toBeGreaterThan(
        calls.indexOf(`GET /repos/${REPO}/commits/${HEAD}/statuses`),
      );
      expect(calls.indexOf("POST /graphql")).toBeLessThan(
        calls.indexOf(`PUT /repos/${REPO}/pulls/7/merge`),
      );
    }),
  );

  it.live("leaves a PR that is ready already as it is, and merges it as before", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      expect((yield* landed(github)).outcome).toBe("merged");
      expect(github.state.calls).not.toContain("POST /graphql");
    }),
  );

  it.live("leaves a held draft a draft", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      expect((yield* landed(github, () => Effect.succeed(1))).outcome).toBe("refused");
      expect(github.state.readies).toEqual([]);
      expect(github.state.pulls.get(7)!.draft).toBe(true);
    }),
  );

  it.live("doesn't merge a head pushed once it left draft", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      github.state.afterReady = (number) => github.state.push(number, sha("later"));
      expect(yield* landed(github)).toEqual({ outcome: "moved", head: sha("later") });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("reads the holds again once it left draft, and doesn't merge one set meanwhile", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      let held = 0;
      github.state.afterReady = () => void (held = 1);
      const result = yield* landed(github, () => Effect.sync(() => held));
      expect(result).toEqual({
        outcome: "refused",
        why: `${REPO}#7 has 1 of the owner's holds on it`,
      });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("says, when GitHub won't take it out of draft, why and what the owner can do", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      github.state.refuseReady = "Resource not accessible by integration";
      const result = yield* landed(github);
      expect(result).toEqual({
        outcome: "refused",
        why: `GitHub wouldn't take ${REPO}#7 out of draft, so it can't be merged: Resource not accessible by integration. Mark it ready for review on GitHub, or give the loop's GitHub App write access to pull requests, then gate again.`,
      });
      expect(github.state.pulls.get(7)!.draft).toBe(true);
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("run again after a crash once it left draft, finds it ready and merges", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      let reads = 0;
      // The first try dies between leaving draft and the merge.
      const crashing = () =>
        ++reads === 2 ? Effect.fail(new Error("the warden went away")) : Effect.succeed(0);
      yield* Effect.flip(landed(github, crashing));
      expect(github.state.pulls.get(7)!.draft).toBe(false);
      expect(github.state.merges).toEqual([]);
      expect(yield* landed(github, crashing)).toEqual({
        outcome: "merged",
        sha: sha(`merged ${HEAD}`),
      });
      expect(github.state.readies).toEqual([7]);
    }),
  );

  it.live("hands back checks that leaving draft started, rather than a refusal", () =>
    Effect.gen(function* () {
      const github = yield* drafted();
      github.state.afterReady = () => void github.state.running.set(HEAD, 1);
      expect(yield* landed(github)).toEqual({
        outcome: "checks",
        why: `GitHub answered PUT /pulls/7/merge with HTTP 405: Required status check "Test" is in progress.`,
      });
      expect(github.state.merges).toEqual([]);
    }),
  );
});

describe("land, refused while checks run", () => {
  it.live("waits on a draft it took out of draft, whatever GitHub's reason", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.pulls.get(7)!.draft = true;
      github.state.refuseMerge = "Pull Request is not mergeable";
      github.state.afterReady = () => void github.state.running.set(HEAD, 5);
      expect((yield* landed(github)).outcome).toBe("checks");
    }),
  );

  it.live("hands a ready PR refused for another reason to the owner at once", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.running.set(HEAD, 5);
      github.state.refuseMerge = "Pull Request is not mergeable";
      expect(yield* landed(github)).toEqual({
        outcome: "refused",
        why: "GitHub answered PUT /pulls/7/merge with HTTP 405: Pull Request is not mergeable",
      });
    }),
  );
});

describe("comment", () => {
  it.live("posts once, however often its step runs", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const post = comment(github.config, REPO, 7, "Merged.", "<!-- loop run-1 said -->");
      yield* post;
      yield* post;
      expect(github.state.comments.get(7)).toEqual([
        { body: "Merged.\n\n<!-- loop run-1 said -->" },
      ]);
    }),
  );

  it.live("refuses a plain http address that isn't this machine", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const config = { ...github.config, api: "http://example.com" };
      const failed = yield* Effect.flip(comment(config, REPO, 7, "x", "y"));
      expect(failed.message).toContain("github.api must be an https:// address");
    }),
  );
});

describe("withKnownLimits", () => {
  const [start, end] = ["<!-- s -->", "<!-- e -->"];
  it("adds a Known limits heading at the end of a description without one", () => {
    expect(withKnownLimits("Adds it.\n", "- a", start, end)).toBe(
      "Adds it.\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n",
    );
    expect(withKnownLimits("", "- a", start, end)).toBe(
      "\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n",
    );
  });

  it("goes under the description's own heading, and replaces only its own lines later", () => {
    const first = withKnownLimits("Adds it.\n\n### Known limits\n\n- Slow.", "- a", start, end);
    expect(first).toBe("Adds it.\n\n### Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n\n- Slow.");
    const again = withKnownLimits(first, "- b", start, end);
    expect(again).toBe("Adds it.\n\n### Known limits\n\n<!-- s -->\n- b\n<!-- e -->\n\n- Slow.");
    expect(withKnownLimits(again, "- b", start, end)).toBe(again);
  });

  it("finds its heading in a description saved with CRLF line ends", () => {
    const description = "Intro\r\n\r\n## Known limits\r\n\r\n- Owner note";
    const first = withKnownLimits(description, "- a", start, end);
    expect(first).toBe(
      "Intro\r\n\r\n## Known limits\r\n\n<!-- s -->\n- a\n<!-- e -->\n\r\n- Owner note",
    );
    // Saved again in the editor, the whole description has CRLF line ends; the block is replaced.
    const saved = first.replaceAll(/\r?\n/g, "\r\n");
    expect(withKnownLimits(saved, "- b", start, end)).toBe(
      "Intro\r\n\r\n## Known limits\r\n\r\n<!-- s -->\n- b\n<!-- e -->\r\n\r\n- Owner note",
    );
  });

  it("drops a start mark whose end was removed, and keeps the text after it", () => {
    const description = "Intro\n\n<!-- s -->\n- old\n\n## Known limits\n\n- Owner note";
    const first = withKnownLimits(description, "- a", start, end);
    expect(first).toBe(
      "Intro\n\n- old\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n\n- Owner note",
    );
    expect(withKnownLimits(first, "- b", start, end)).toBe(first.replace("- a", "- b"));
  });

  it("takes a line of inline code in triple backticks for no fence", () => {
    const description = "Run ```vp`check``` first.\n```vp`check```\n\n## Known limits\n\n- Slow.";
    expect(withKnownLimits(description, "- a", start, end)).toBe(
      "Run ```vp`check``` first.\n```vp`check```\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n\n- Slow.",
    );
  });

  it("closes a fence or comment left open before adding its heading", () => {
    expect(withKnownLimits("Intro\n\n```ts\nconst x = 1\n", "- a", start, end)).toBe(
      "Intro\n\n```ts\nconst x = 1\n```\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n",
    );
    expect(withKnownLimits("Intro\n\n<!-- draft\nnot yet", "- a", start, end)).toBe(
      "Intro\n\n<!-- draft\nnot yet\n-->\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n",
    );
  });

  it("passes over a Known limits heading in an HTML comment", () => {
    const description =
      "<!--\n## Known limits\nprivate note\n-->\nAfter\n\n## Known limits ##\n\n- Slow.";
    expect(withKnownLimits(description, "- a", start, end)).toBe(
      "<!--\n## Known limits\nprivate note\n-->\nAfter\n\n## Known limits ##\n\n<!-- s -->\n- a\n<!-- e -->\n\n- Slow.",
    );
  });

  it("finds a Known limits heading underlined on the next line", () => {
    expect(withKnownLimits("Intro\n\nKnown limits\n---\n\n- Slow.", "- a", start, end)).toBe(
      "Intro\n\nKnown limits\n---\n\n<!-- s -->\n- a\n<!-- e -->\n\n- Slow.",
    );
    expect(withKnownLimits("Intro\nKnown limits\n---", "- a", start, end)).toBe(
      "Intro\nKnown limits\n---\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n",
    );
  });

  it("passes over a Known limits heading in a fenced example", () => {
    const description = "Adds it.\n\n```md\n## Known limits\n```";
    expect(withKnownLimits(description, "- a", start, end)).toBe(
      `${description}\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n`,
    );
    // A shorter or other fence inside a longer one is the example's text.
    const nested = "Adds it.\n\n````md\n```\n~~~~\n## Known limits\n````";
    expect(withKnownLimits(nested, "- a", start, end)).toBe(
      `${nested}\n\n## Known limits\n\n<!-- s -->\n- a\n<!-- e -->\n`,
    );
  });
});
