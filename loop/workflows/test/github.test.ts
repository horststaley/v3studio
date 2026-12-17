import { describe, expect, it } from "@effect/vitest";

import "./globals.ts";
import { gateDescription } from "../lib/decide.ts";
import { comment, land } from "../lib/github.ts";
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
