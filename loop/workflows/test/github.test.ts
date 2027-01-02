import { describe, expect, it } from "@effect/vitest";

import "./globals.ts";
import { gateDescription } from "../lib/decide.ts";
import {
  ciOn,
  comment,
  labelsAndChecks,
  labelsOn,
  land,
  pullsFrom,
  putLabelOn,
  takeLabelOff,
  withKnownLimits,
} from "../lib/github.ts";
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

const at = { repo: REPO, number: 7, head: HEAD, base: "main", run: RUN } as const;
const allowed = { allow: true, seq: 3, reasons: [] };
const landed = (
  github: { readonly config: Parameters<typeof land>[0] },
  holds: (pr: string) => Effect.Effect<number, Error> = noHolds,
  gate: Parameters<typeof land>[2] = Effect.succeed(allowed),
  outdated?: Effect.Effect<boolean, Error>,
) => land(github.config, { ...at, method: "squash" }, gate, holds, outdated);

describe("the logs of failed checks", () => {
  const failing = (id: number, name = "Test") => ({
    id,
    name,
    status: "completed",
    conclusion: "failure",
    app: { slug: "github-actions" },
  });

  it.live("come with the read that found them failed, however long, and only then", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      expect(yield* ciOn(github.config, REPO, 7)).not.toHaveProperty("logs");
      github.state.checks.set(HEAD, [
        failing(11),
        { ...failing(12, "Lint"), conclusion: "success" },
        { ...failing(13, "Other"), app: { slug: "another-app" } },
      ]);
      const line = `2026-12-16T00:00:00.1234567Z ${"x ".repeat(100)}\n`;
      github.state.logs.set(11, `${line.repeat(50_000)}the error`);
      const { logs } = yield* ciOn(github.config, REPO, 7);
      expect(logs).toEqual([
        { name: "Test", end: expect.stringMatching(/^(x ){100}\n[x \n]*\nthe error$/), cut: true },
        { name: "Other", why: "it isn't a GitHub Actions job" },
      ]);
      const [test] = logs!;
      expect("end" in test! && test.end.length).toBeLessThanOrEqual(10_000);
      expect(github.state.calls.filter((call) => call.includes("/actions/"))).toHaveLength(1);
    }),
  );

  it.live("say why when they can't be read, and CI still reads as failing", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.checks.set(HEAD, [failing(11), failing(12, "Lint")]);
      github.state.logs.set(12, "");
      expect(yield* ciOn(github.config, REPO, 7)).toEqual({
        head: HEAD,
        state: "failing",
        failing: ["Test: failure", "Lint: failure"],
        logs: [
          { name: "Test", why: "GitHub answered HTTP 404 for it" },
          { name: "Lint", why: "it is empty" },
        ],
      });
      github.state.readsActions = false;
      const read = yield* ciOn(github.config, REPO, 7);
      expect(read.state).toBe("failing");
      expect(read.logs?.[0]).toMatchObject({ why: expect.stringContaining("Actions: read-only") });
    }),
  );
});

describe("ciOn while checks run", () => {
  it.live("gives the logs of what failed so far only where they are asked for", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const app = { slug: "github-actions" };
      github.state.checks.set(HEAD, [
        { id: 11, name: "Lint", status: "completed", conclusion: "failure", app },
        { id: 12, name: "Test", status: "in_progress", conclusion: null, app },
      ]);
      github.state.logs.set(11, "a.ts is not formatted\n");
      const read = yield* ciOn(github.config, REPO, 7);
      expect(read).toEqual({ head: HEAD, state: "pending", failing: ["Lint: failure"] });
      expect(yield* ciOn(github.config, REPO, 7, { logsSoFar: true })).toEqual({
        ...read,
        logs: [{ name: "Lint", end: expect.stringContaining("not formatted"), cut: false }],
      });
    }),
  );
});

describe("the last checks", () => {
  const app = { slug: "github-actions" };
  const check = (id: number, name: string, conclusion: string) => ({
    id,
    name,
    status: "completed",
    conclusion,
    app,
  });
  /** GitHub where the run of the last checks came to `jobs`, each with how many steps it began. */
  const after = Effect.fn("after")(function* (
    ...jobs: ReadonlyArray<readonly [name: string, conclusion: string, steps: number]>
  ) {
    const github = yield* gated();
    github.state.jobs.push(
      jobs.map(([, conclusion, steps], at) => ({
        id: 21 + at,
        conclusion,
        steps: Array.from({ length: steps }, () => ({})),
      })),
    );
    github.state.checks.set(
      HEAD,
      jobs.map(([name, conclusion], at) => check(21 + at, name, conclusion)),
    );
    return github;
  });
  const last = { last: { check: "Last checks", due: true } };

  it.live("hold back nothing before their label, though the base requires them", () =>
    Effect.gen(function* () {
      const github = yield* after(["Test", "success", 2]);
      github.state.pulls.get(7)!.requires = "Last checks";
      // No check and no suite of theirs is there yet, and GitHub says "blocked".
      expect(yield* ciOn(github.config, REPO, 7, last)).toMatchObject({
        state: "passing",
        last: "absent",
      });
    }),
  );

  it.live("cancelled before they began read as waiting, and blame no one", () =>
    Effect.gen(function* () {
      const github = yield* after(["Simulator", "cancelled", 0], ["Last checks", "failure", 2]);
      expect(yield* ciOn(github.config, REPO, 7, last)).toMatchObject({
        state: "pending",
        failing: [],
        last: "cancelled",
        waiting: [expect.stringContaining("start them again there")],
      });
      expect((yield* ciOn(github.config, REPO, 7)).state).toBe("failing");
    }),
  );

  it.live("are left out of a round's own checks, whatever became of them", () =>
    Effect.gen(function* () {
      const early = { last: { check: "Last checks", due: false } };
      for (const [costly, reports] of [
        [["Simulator", "cancelled", 0], "failure"],
        [["Simulator", "success", 2], "failure"],
        [["Simulator", "success", 2], "skipped"],
      ] as const) {
        const github = yield* after(["Test", "success", 2], costly, ["Last checks", reports, 2]);
        const read = yield* ciOn(github.config, REPO, 7, early);
        expect(read).toMatchObject({ state: "passing", failing: [] });
        expect(read).not.toHaveProperty("last");
      }
    }),
  );

  it.live("cancelled beside a failure of another check leave the builder that one alone", () =>
    Effect.gen(function* () {
      const github = yield* after(["Simulator", "cancelled", 0], ["Last checks", "failure", 2]);
      github.state.checks.get(HEAD)!.push(check(31, "Lint", "failure"));
      expect(yield* ciOn(github.config, REPO, 7, last)).toMatchObject({
        state: "failing",
        failing: ["Lint: failure"],
        last: "cancelled",
      });
    }),
  );

  it.live("that began, or whose jobs can't be read, fail like any other check", () =>
    Effect.gen(function* () {
      const failing = { state: "failing", last: "failed" };
      const began = yield* after(["Simulator", "cancelled", 3], ["Last checks", "failure", 2]);
      expect(yield* ciOn(began.config, REPO, 7, last)).toMatchObject(failing);
      const unread = yield* after(["Simulator", "cancelled", 0], ["Last checks", "failure", 2]);
      unread.state.readsActions = false;
      expect(yield* ciOn(unread.config, REPO, 7, last)).toMatchObject(failing);
    }),
  );

  it.live("have to stand as passed at the merge, whether or not GitHub requires them", () =>
    Effect.gen(function* () {
      const merging = (conclusion: string) =>
        Effect.gen(function* () {
          const github = yield* after(["Test", "success", 2], ["Last checks", conclusion, 2]);
          const gatedAt = { ...at, method: "squash", lastCheck: "Last checks" } as const;
          const { outcome } = yield* land(github.config, gatedAt, Effect.succeed(allowed), noHolds);
          return [outcome, github.state.merges.length];
        });
      expect(yield* merging("success")).toEqual(["merged", 1]);
      for (const not of ["skipped", "neutral", "failure", "cancelled"]) {
        expect(yield* merging(not)).toEqual(["last", 0]);
      }
    }),
  );

  it.live("have a label that goes on twice and off twice without an error", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const label = "last checks/all";
      const on = Effect.map(labelsOn(github.config, REPO, 7), ({ labels }) => labels);
      yield* putLabelOn(github.config, REPO, 7, label);
      yield* putLabelOn(github.config, REPO, 7, label);
      expect(yield* on).toEqual([label]);
      yield* takeLabelOff(github.config, REPO, 7, label);
      yield* takeLabelOff(github.config, REPO, 7, label);
      expect(yield* on).toEqual([]);
      expect(github.state.labelled).toEqual([`on ${label}`, `off ${label}`]);
    }),
  );

  it.live("are picked from every label, and from the checks seen on pull requests", () =>
    Effect.gen(function* () {
      const github = yield* after(["Simulator", "success", 2], ["Last checks", "success", 2]);
      github.state.status(HEAD, {
        context: "Farm",
        state: "success",
        description: "All passed",
        creator: { login: "farm" },
      });
      const many = Array.from({ length: 120 }, (_, at) => `l${String(at).padStart(3, "0")}`);
      github.state.repoLabels = ["last-checks", "loop-check:iPhone check", ...many];
      expect(yield* labelsAndChecks(github.config, REPO)).toEqual({
        labels: [...many, "last-checks"].toSorted((a, b) => a.localeCompare(b)),
        // Not `loop/gate`, which is the loop's own.
        checks: ["Farm", "Last checks", "Simulator"],
      });
    }),
  );
});

describe("pullsFrom", () => {
  it.live(
    "gives the PRs from the repo's own branch, however the settings spell it, and no fork's",
    () =>
      Effect.gen(function* () {
        const github = yield* gated();
        const mine = github.state.pulls.get(7)!;
        github.state.pulls.set(8, { ...mine, number: 8, headRepo: "owner/fork" });
        github.state.pulls.set(9, { ...mine, number: 9, headRef: "other" });
        const numbers = Effect.map(pullsFrom(github.config, REPO, [BRANCH]), (found) =>
          found.map((pull) => pull.number),
        );
        expect(yield* numbers).toEqual([7]);
        github.state.named = REPO.toUpperCase();
        mine.headRepo = REPO.toUpperCase();
        mine.merged = true;
        expect(yield* pullsFrom(github.config, REPO, [BRANCH])).toMatchObject([
          { number: 7, state: "merged" },
        ]);
        // Renamed or moved, it can't be read under its old name, rather than reading as empty.
        github.state.moved = true;
        const refused = yield* Effect.flip(pullsFrom(github.config, REPO, [BRANCH]));
        expect(refused.message).toContain("HTTP 301: Moved Permanently");
      }),
  );

  it.live("reads past GitHub's first page of 100", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const mine = github.state.pulls.get(7)!;
      for (let number = 8; number < 108; number++)
        github.state.pulls.set(number, { ...mine, number, state: "closed" });
      mine.merged = true;
      const found = yield* pullsFrom(github.config, REPO, [BRANCH]);
      expect(found).toHaveLength(101);
      expect(found.find((pull) => pull.state === "merged")?.number).toBe(7);
    }),
  );
});

describe("ciOn", () => {
  it.live("waits for a run whose later jobs have no check yet, and passes one left out", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const check = (name: string, conclusion: string) => ({
        name,
        status: "completed",
        conclusion,
      });
      github.state.checks.set(HEAD, [check("Changes", "success")]);
      github.state.unfinished.add(HEAD);
      expect((yield* ciOn(github.config, REPO, 7)).state).toBe("pending");
      github.state.checks.set(HEAD, [check("Changes", "success"), check("Loop Box", "skipped")]);
      github.state.unfinished.clear();
      expect((yield* ciOn(github.config, REPO, 7)).state).toBe("passing");
    }),
  );

  it.live("waits for a check of the owner's machine also once every workflow run is done", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const read = ciOn(github.config, REPO, 7, { always: "iPhone check" });
      const posts = (state: string, description: string) =>
        github.state.status(HEAD, {
          context: "iPhone check",
          state,
          description,
          creator: { login: "owner" },
        });
      const passed = { name: "Test", status: "completed", conclusion: "success" };
      github.state.checks.set(HEAD, [passed]);
      expect(yield* read).toMatchObject({
        state: "pending",
        waiting: ["iPhone check: No answer from its machine yet"],
      });
      // It passed within minutes, and a run still goes, which its own status is no part of.
      posts("success", "Nothing to run: no file here changes what this checks");
      github.state.unfinished.add(HEAD);
      expect((yield* read).state).toBe("pending");
      github.state.unfinished.clear();
      expect((yield* read).state).toBe("passing");
    }),
  );

  it.live("has the description's summary once the checks passed, or that there is none", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      github.state.status(HEAD, {
        context: "ci/build",
        state: "success",
        description: null,
        creator: { login: "ci[bot]" },
      });
      const passing = { head: HEAD, state: "passing", failing: [] };
      expect(yield* ciOn(github.config, REPO, 7)).toEqual({ ...passing, summary: null });
      github.state.pulls.get(7)!.body =
        "<!-- loop summary -->\n### What changes\nIt rains.\n<!-- loop summary/end -->";
      expect(yield* ciOn(github.config, REPO, 7)).toEqual({
        ...passing,
        summary: { changes: "It rains.", unsure: null },
      });
    }),
  );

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
      expect(yield* ciOn(github.config, REPO, 7)).toMatchObject({ state: "pending", unsure: true });
      const known = yield* ciOn(github.config, REPO, 7);
      expect([known.state, known.unsure]).toEqual(["conflict", undefined]);
    }),
  );

  it.live("reads a conflict on a head whose checks passed only where that is asked for", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const passed = { context: "ci/build", state: "success", description: null };
      github.state.status(HEAD, { ...passed, creator: { login: "ci[bot]" } });
      github.state.checks.set(HEAD, [{ name: "Test", status: "completed", conclusion: "success" }]);
      github.state.pulls.get(7)!.conflicted = true;
      const states = [];
      for (const conflicts of [false, true]) {
        states.push((yield* ciOn(github.config, REPO, 7, { conflicts })).state);
      }
      github.state.unknown.set(7, 1);
      const unsure = yield* ciOn(github.config, REPO, 7, { conflicts: true });
      expect([...states, unsure.state, unsure.unsure]).toEqual([
        "passing",
        "conflict",
        "passing",
        true,
      ]);
    }),
  );

  it.live("never puts a conflict over checks that failed", () =>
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
        logs: [{ name: "ci/build", why: "it isn't a GitHub Actions job" }],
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

  it.live("doesn't merge what the gate refuses, and gives its reason", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const refused = Effect.succeed({ allow: false, seq: 4, reasons: ["forbid quiet"] });
      expect(yield* landed(github, noHolds, refused)).toEqual({
        outcome: "refused",
        why: "forbid quiet",
        gate: true,
      });
      const unlisted = Effect.succeed({
        allow: false,
        seq: 5,
        reasons: ["another device"],
        unlisted: true as const,
      });
      expect(yield* landed(github, noHolds, unlisted)).toEqual({
        outcome: "refused",
        why: "another device",
        gate: true,
        unlisted: true,
      });
      expect(github.state.merges).toEqual([]);
    }),
  );

  it.live("reports its own merge without asking the gate again", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      yield* landed(github);
      const again = yield* landed(github, noHolds, Effect.fail(new Error("asked again")));
      expect(again.outcome).toBe("merged");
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

  it.live("doesn't merge once the ticket changed, but says when it was merged before that", () =>
    Effect.gen(function* () {
      const github = yield* gated();
      const now = () => landed(github, noHolds, undefined, Effect.succeed(true));
      expect(yield* now()).toEqual({ outcome: "ticket" });
      expect(github.state.merges).toEqual([]);
      expect((yield* landed(github)).outcome).toBe("merged");
      expect((yield* now()).outcome).toBe("merged");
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
  const own = (lines: string) => `<!-- s -->\n## Known limits from review\n\n${lines}\n<!-- e -->`;

  it("adds its own section at the end, beside the author's, and later replaces only that", () => {
    expect(withKnownLimits("", "- a", start, end)).toBe(`${own("- a")}\n`);
    const first = withKnownLimits("Adds it.\n\n## Known limits\n\n- Slow.\n", "- a", start, end);
    expect(first).toBe(`Adds it.\n\n## Known limits\n\n- Slow.\n\n${own("- a")}\n`);
    const again = withKnownLimits(`${first}\nMore.`, "- b", start, end);
    expect(again).toBe(`Adds it.\n\n## Known limits\n\n- Slow.\n\n${own("- b")}\n\nMore.`);
    expect(withKnownLimits(again, "- b", start, end)).toBe(again);
  });

  it("finds its marks in a description saved with CRLF line ends", () => {
    const saved = `Intro\r\n\r\n${own("- a")}\r\n\r\nAfter`.replaceAll(/\r?\n/g, "\r\n");
    expect(withKnownLimits(saved, "- b", start, end)).toBe(
      `Intro\r\n\r\n${own("- b")}\r\n\r\nAfter`,
    );
  });

  it("drops a start mark whose end was removed, and keeps the text after it", () => {
    const first = withKnownLimits("Intro\n\n<!-- s -->\n- old\n\nOwner note", "- a", start, end);
    expect(first).toBe(`Intro\n\n- old\n\nOwner note\n\n${own("- a")}\n`);
    expect(withKnownLimits(first, "- b", start, end)).toBe(first.replace("- a", "- b"));
  });

  it("closes a fence or comment left open before adding its section", () => {
    expect(withKnownLimits("Intro\n\n```ts\nconst x = 1\n", "- a", start, end)).toBe(
      `Intro\n\n\`\`\`ts\nconst x = 1\n\`\`\`\n\n${own("- a")}\n`,
    );
    expect(withKnownLimits("Intro\n\n<!-- draft\nnot yet", "- a", start, end)).toBe(
      `Intro\n\n<!-- draft\nnot yet\n-->\n\n${own("- a")}\n`,
    );
    // Saved with CRLF line ends, as GitHub's editor saves a description.
    expect(withKnownLimits("Intro\r\n\r\n```ts\r\nconst x = 1\r\n", "- a", start, end)).toBe(
      `Intro\r\n\r\n\`\`\`ts\r\nconst x = 1\n\`\`\`\n\n${own("- a")}\n`,
    );
    const closed = "Intro\r\n```ts\r\nconst x = 1\r\n```\r\n";
    expect(withKnownLimits(closed, "- a", start, end)).toBe(
      `${closed.trimEnd()}\n\n${own("- a")}\n`,
    );
    // A shorter or other fence inside a longer one is its text, and the longer one closes it.
    const nested = "Adds it.\n\n````md\n```\n~~~~\n````";
    expect(withKnownLimits(nested, "- a", start, end)).toBe(`${nested}\n\n${own("- a")}\n`);
    // Backticks with a backtick after them are inline code, which opens no fence.
    const inline = "Run:\n```vp`check```";
    expect(withKnownLimits(inline, "- a", start, end)).toBe(`${inline}\n\n${own("- a")}\n`);
  });
});
