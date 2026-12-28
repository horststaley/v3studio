// A workflow step tried again asks for the branch its last try made. Only that try's leftover is
// moved aside or removed, so the new try gets a fresh checkout; anything else stops the step.
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export class StepBranchTakenError extends Schema.TaggedError<StepBranchTakenError>()(
  "StepBranchTakenError",
  { branch: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Branch "${this.branch}" already exists, and ${this.detail}`;
  }
}

export class StepBranchUntoldError extends Schema.TaggedError<StepBranchUntoldError>()(
  "StepBranchUntoldError",
  { notice: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.notice} The run could not be told this as a notice, so the step did not start.`;
  }
}

interface ListedWorktree {
  readonly path: string;
  readonly branch: string | null;
}

// `git worktree list --porcelain -z`: NUL-ended fields, one empty field after each worktree.
const parseWorktrees = (stdout: string): ReadonlyArray<ListedWorktree> => {
  const listed: Array<ListedWorktree> = [];
  let path: string | null = null;
  let branch: string | null = null;
  for (const field of [...stdout.split("\0"), ""]) {
    if (field === "") {
      if (path !== null) listed.push({ path, branch });
      path = null;
      branch = null;
    } else if (field.startsWith("worktree ")) {
      path = field.slice("worktree ".length);
    } else if (field.startsWith("branch ")) {
      branch = field.slice("branch ".length);
    }
  }
  return listed;
};

export const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const git = yield* GitWorkflow.GitWorkflowService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const fileSystem = yield* FileSystem.FileSystem;
  const { sep } = yield* Path.Path;

  const read = (cwd: string, operation: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation: `workflowStepBranch.${operation}`, cwd, args });

  const listWorktrees = Effect.fn("workflowStepBranch.listWorktrees")(function* (cwd: string) {
    const args = ["worktree", "list", "--porcelain"];
    const nul = yield* driver.execute({
      operation: "workflowStepBranch.listWorktrees",
      cwd,
      args: [...args, "-z"],
      allowNonZeroExit: true,
    });
    if (nul.exitCode === 0) return parseWorktrees(nul.stdout);
    // Git before 2.36 has no -z.
    const lines = yield* read(cwd, "listWorktrees", args);
    return parseWorktrees(lines.stdout.replaceAll("\n", "\0"));
  });

  /** Whether the checkout holds changes or untracked files; a folder that is gone holds none. */
  const holdsChanges = Effect.fn("workflowStepBranch.holdsChanges")(function* (path: string) {
    if (!(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => true)))) return false;
    const status = yield* read(path, "status", [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    return status.stdout.trim() !== "";
  });

  // Git lists a checkout by its real path; a thread keeps the one it was made at.
  const realPathOf = (path: string) =>
    fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const realPathOrNull = (path: string | null): Effect.Effect<string | null> =>
    path === null ? Effect.succeed(null) : realPathOf(path);

  /**
   * Clears `branch` for a new try of the step `origin`, on `thread`, and has `say` tell the run
   * what it did. Returns where the new branch starts, which is what the last try pushed when that
   * holds more than the base, or nothing when the branch was not there. Fails, changing nothing,
   * when any of it may be someone else's.
   */
  const reclaim = Effect.fn("workflowStepBranch.reclaim")(function* (input: {
    readonly commandId: CommandId;
    readonly cwd: string;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly origin: OrchestrationV2WorkflowOrigin;
    readonly branch: string;
    readonly start: string;
    readonly remoteName: string | null;
    readonly say: (notice: string) => Effect.Effect<void, Error>;
  }) {
    const { branch, cwd } = input;
    const ref = `refs/heads/${branch}`;
    if (!(yield* git.hasCommit({ cwd, refName: ref }))) return null;
    const taken = (detail: string) => new StepBranchTakenError({ branch, detail });
    const bind = (
      thread: ProjectionStore.ProjectionThreadCheckout,
      step: string,
      update: {
        readonly worktreePath?: string | null;
        readonly branch?: string | null;
        readonly expectedWorktreePath?: string | null;
      },
    ) =>
      threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${input.commandId}:step-branch:${step}:${thread.threadId}`),
        threadId: thread.threadId,
        ...update,
      });

    const checkouts = yield* Effect.forEach(
      (yield* listWorktrees(cwd)).filter((worktree) => worktree.branch === ref),
      (worktree) => Effect.map(realPathOf(worktree.path), (real) => ({ ...worktree, real })),
    );
    // This try is among them: preparing again, it can hold a checkout of its own on the branch.
    // A thread can name a checkout by another path, so every bound one is matched by real path,
    // and one bound to a folder inside a checkout uses that checkout too.
    const homeOf = (real: string | null) =>
      real === null
        ? null
        : (checkouts.find(
            (worktree) => real === worktree.real || real.startsWith(`${worktree.real}${sep}`),
          )?.real ?? null);
    const lookUp = Effect.map(
      Effect.flatMap(
        projections.getThreadCheckouts({ projectId: input.projectId, branch }),
        (rows) =>
          Effect.forEach(
            rows,
            (thread) =>
              Effect.map(realPathOrNull(thread.worktreePath), (real) => ({
                ...thread,
                real,
                home: homeOf(real),
              })),
            { concurrency: 16 },
          ),
      ),
      (rows) =>
        rows.filter(
          (thread) =>
            thread.home !== null ||
            (thread.projectId === input.projectId && thread.branch === branch),
        ),
    );
    const others = yield* lookUp;
    const ours = (thread: ProjectionStore.ProjectionThreadCheckout) =>
      thread.workflowRun?.environmentId === input.origin.environmentId &&
      thread.workflowRun.runId === input.origin.runId &&
      thread.workflowRun.step === input.origin.step;
    const stranger = others.find((thread) => !ours(thread));
    if (stranger !== undefined) {
      return yield* taken(
        `thread ${stranger.threadId} uses it, which is not an earlier try of step "${input.origin.step}". The step did not start.`,
      );
    }
    // A thread names its branch from its launch, before it made it. Only a checkout still on the
    // branch, which an earlier try made with it, shows the branch is that try's.
    if (checkouts.length === 0) {
      return yield* taken(
        `no earlier try of step "${input.origin.step}" has a checkout on it, so whose it is can't be told. The step did not start: rename or delete the branch to run it again.`,
      );
    }
    const unknown = checkouts.find(
      (worktree) => !others.some((thread) => thread.real === worktree.real),
    );
    if (unknown !== undefined) {
      return yield* taken(
        `it is checked out at ${unknown.path}, which no earlier try of step "${input.origin.step}" has as its checkout, so whose it is can't be told. The step did not start: remove that checkout and rename or delete the branch to run it again.`,
      );
    }
    const remote =
      input.remoteName === null
        ? null
        : yield* git.fetchWorktreeBaseCommit({
            cwd,
            refName: branch,
            remote: { remoteName: input.remoteName, branchName: branch },
          });
    // `git rev-list` reads a lone - as an option, not the previous checkout.
    const commit = (name: string) => (name === "-" ? "@{-1}" : name);
    const count = (range: string) =>
      Effect.map(read(cwd, "count", ["rev-list", "--count", range, "--"]), (result) =>
        Number(result.stdout.trim()),
      );
    const probe = (operation: string, args: ReadonlyArray<string>) =>
      driver.execute({
        operation: `workflowStepBranch.${operation}`,
        cwd,
        args,
        allowNonZeroExit: true,
      });
    const contains = (ancestor: string, descendant: string) =>
      Effect.map(
        probe("isAncestor", ["merge-base", "--is-ancestor", ancestor, descendant]),
        (result) => result.exitCode === 0,
      );
    // A pushed branch holding nothing past the base is no one's work: the try starts from the base.
    // One holding more is the last try's only when it builds on a push made from here (git logs
    // each against the remote's branch) of a commit the leftover has and the base lacks.
    const pushed =
      remote === null || (yield* contains(remote.commitSha, commit(input.start))) ? null : remote;
    if (pushed !== null) {
      const log = yield* probe("pushes", [
        "log",
        "--walk-reflogs",
        "--format=%H %gs",
        `refs/remotes/${pushed.remoteRefName}`,
        "--",
      ]);
      const pushes =
        log.exitCode === 0
          ? log.stdout.split("\n").flatMap((line) => {
              const [sha, ...subject] = line.split(" ");
              return sha !== undefined && subject.join(" ").startsWith("update by push")
                ? [sha]
                : [];
            })
          : [];
      let ownPushed = false;
      for (const sha of new Set(pushes)) {
        if (
          (yield* contains(sha, pushed.commitSha)) &&
          (yield* contains(sha, ref)) &&
          !(yield* contains(sha, commit(input.start)))
        ) {
          ownPushed = true;
          break;
        }
      }
      if (!ownPushed) {
        return yield* taken(
          `${pushed.remoteRefName} has commits that no push from this clone shows an earlier try of step "${input.origin.step}" made, so whose they are can't be told. The step did not start: rename or delete the branch here to run it from the base.`,
        );
      }
    }
    const start = pushed?.commitSha ?? input.start;
    const startsFrom =
      pushed === null ? "the base" : `what the last try pushed to ${pushed.remoteRefName}`;
    // The branch is deleted only if it still ends here, so nothing committed since goes with it.
    const tip = (yield* read(cwd, "tip", [
      "rev-parse",
      "--verify",
      `${ref}^{commit}`,
    ])).stdout.trim();
    const ahead = yield* count(`${commit(start)}..${tip}`);
    const changed = new Set<string>();
    for (const worktree of checkouts) {
      if (yield* holdsChanges(worktree.path)) changed.add(worktree.real);
    }

    // This try's own run is the preparation under way.
    const busy = (thread: ProjectionStore.ProjectionThreadCheckout) =>
      thread.threadId === input.threadId
        ? Effect.succeed(false)
        : Effect.map(threads.getThreadRecords(thread.threadId, ["runs"]), ({ runs }) =>
            runs.some((run) => !ThreadManagement.isTerminalRunStatus(run.status)),
          );
    const stillRuns = (thread: ProjectionStore.ProjectionThreadCheckout) =>
      taken(
        `the earlier try's thread ${thread.threadId} still has a turn queued or running. The step did not start.`,
      );
    for (const thread of others) {
      if (yield* busy(thread)) return yield* stillRuns(thread);
    }

    // Nothing can stop this between a checkout going and the branch moving, which would leave a
    // branch no try can show is its own, nor before the threads and the run are told.
    yield* Effect.gen(function* () {
      const giveBack = (holders: ReadonlyArray<ProjectionStore.ProjectionThreadCheckout>) =>
        Effect.forEach(holders, (thread) =>
          bind(thread, "restore", {
            worktreePath: thread.worktreePath,
            branch: thread.branch,
            expectedWorktreePath: null,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not give an earlier try its checkout back", {
                threadId: thread.threadId,
                cause,
              }),
            ),
          ),
        );
      // A clean checkout's try lets go of it first, so the try can't take up whatever is made at
      // its path next. One its try won't let go of stays where it is, as one with changes does.
      const held = new Set<string>();
      const leaving: Array<{
        readonly worktree: (typeof checkouts)[number];
        readonly holders: ReadonlyArray<ProjectionStore.ProjectionThreadCheckout>;
      }> = [];
      for (const worktree of checkouts) {
        if (changed.has(worktree.real)) continue;
        const holders = others.filter(
          (thread) => thread.worktreePath !== null && thread.home === worktree.real,
        );
        const released: Array<ProjectionStore.ProjectionThreadCheckout> = [];
        for (const thread of holders) {
          const freed = yield* bind(thread, "release", {
            worktreePath: null,
            branch: null,
            expectedWorktreePath: thread.worktreePath,
          }).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.as(
                Effect.logWarning("An earlier try could not let go of its checkout", {
                  threadId: thread.threadId,
                  cause,
                }),
                false,
              ),
            ),
          );
          if (!freed) break;
          released.push(thread);
        }
        if (released.length < holders.length) {
          yield* giveBack(released);
          held.add(worktree.real);
        } else {
          leaving.push({ worktree, holders });
        }
      }
      // A try started again before it let go has its turn by now; after, it no longer reuses the
      // checkout. Every earlier try is checked, and so is every thread bound to a checkout since
      // the first look, whether new, known, or one that let go of its checkout and took it back.
      const letGo = leaving.flatMap((entry) => entry.holders);
      const binding = (thread: { readonly threadId: ThreadId; readonly home: string | null }) =>
        `${thread.threadId}\0${thread.home}`;
      const bound = new Set(
        others.filter((thread) => thread.home !== null && !letGo.includes(thread)).map(binding),
      );
      yield* Effect.gen(function* () {
        for (const thread of others) {
          if (yield* busy(thread)) return yield* stillRuns(thread);
        }
        const late = (yield* lookUp).find(
          (thread) => thread.home !== null && !bound.has(binding(thread)),
        );
        if (late !== undefined) {
          return yield* taken(
            `thread ${late.threadId} took up a checkout on it while the step cleared it. The step did not start.`,
          );
        }
      }).pipe(Effect.tapError(() => giveBack(letGo)));
      // A checkout is looked at once more just before it goes. A removal that fails, or one held
      // back by what was written there since, leaves the branch as it was.
      for (const [index, { worktree }] of leaving.entries()) {
        yield* Effect.gen(function* () {
          if (yield* holdsChanges(worktree.path)) {
            return yield* taken(
              `changes or untracked files were written to ${worktree.path} while the step cleared it. The step did not start.`,
            );
          }
          yield* git.removeWorktree({ cwd, path: worktree.path, force: true });
        }).pipe(
          Effect.tapError(() => giveBack(leaving.slice(index).flatMap((entry) => entry.holders))),
        );
      }
      const stays = (home: string | null) => home !== null && (changed.has(home) || held.has(home));
      const kept =
        ahead > 0 || changed.size > 0 || held.size > 0
          ? (yield* git.renameBranch({ cwd, oldBranch: branch, newBranch: `${branch}-kept` }))
              .branch
          : null;
      if (
        kept === null &&
        (yield* probe("delete", ["update-ref", "-d", ref, tip])).exitCode !== 0
      ) {
        return yield* taken(
          `it moved while the step cleared it, so it was left as it is. The step did not start: rename or delete the branch to run it again.`,
        );
      }

      // The earlier tries whose checkout stayed follow it to the kept branch.
      if (kept !== null) {
        for (const thread of others) {
          if (thread.worktreePath === null || !stays(thread.home)) continue;
          yield* bind(thread, "kept", { branch: kept }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not update an earlier try's thread", {
                threadId: thread.threadId,
                cause,
              }),
            ),
          );
        }
      }

      const pathsIn = (reals: ReadonlySet<string>) =>
        checkouts
          .filter((worktree) => reals.has(worktree.real))
          .map((worktree) => worktree.path)
          .join(", ");
      const left = [
        ...(ahead > 0 ? [`${ahead} commit${ahead === 1 ? "" : "s"}`] : []),
        ...(changed.size > 0 ? [`changes or untracked files in ${pathsIn(changed)}`] : []),
        ...(held.size > 0 ? [`the checkout ${pathsIn(held)}, which its try still holds`] : []),
      ].join(" and ");
      const notice =
        kept === null
          ? `The last try of this step left branch ${branch} with nothing the new start lacks, so it was replaced. This try starts from ${startsFrom}.`
          : `The last try of this step left ${left} on branch ${branch}. They are kept on branch ${kept}. This try starts from ${startsFrom}.`;
      // What was kept and where is said in the run, as the step's failure if not as a notice.
      yield* input
        .say(notice)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.fail(new StepBranchUntoldError({ notice, cause: Cause.squash(cause) })),
          ),
        );
    }).pipe(Effect.uninterruptible);
    return { start };
  });

  return { reclaim };
});
