// A workflow step tried again asks for the branch its last try made. Only that try's leftover is
// moved aside or removed, so the new try gets a fresh checkout; anything else stops the step.
import {
  CommandId,
  type OrchestrationV2WorkflowOrigin,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
   * what it did. Returns where the new branch starts, which is what the last try pushed when there
   * is that, or nothing when the branch was not there. Fails, changing nothing, when any of it may
   * be someone else's.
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
    const others = yield* Effect.forEach(
      (yield* projections.getThreadCheckouts({
        projectId: input.projectId,
        branch,
        worktreePaths: checkouts.map((worktree) => worktree.path),
      })).filter((thread) => thread.threadId !== input.threadId),
      (thread) => Effect.map(realPathOrNull(thread.worktreePath), (real) => ({ ...thread, real })),
    );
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
    const pushed =
      input.remoteName === null
        ? null
        : yield* git.fetchWorktreeBaseCommit({
            cwd,
            refName: branch,
            remote: { remoteName: input.remoteName, branchName: branch },
          });
    const start = pushed?.commitSha ?? input.start;
    const startsFrom =
      pushed === null ? "the base" : `what the last try pushed to ${pushed.remoteRefName}`;
    // `git rev-list` reads a lone - as an option, not the previous checkout.
    const since = start === "-" ? "@{-1}" : start;
    const ahead = Number(
      (yield* read(cwd, "countAhead", [
        "rev-list",
        "--count",
        `${since}..${ref}`,
        "--",
      ])).stdout.trim(),
    );
    const changed = new Set<string>();
    for (const worktree of checkouts) {
      if (yield* holdsChanges(worktree.path)) changed.add(worktree.real);
    }

    // Checked as late as can be: an earlier try started again once it lets go of its checkout,
    // below, no longer reuses that checkout.
    for (const thread of others) {
      const { runs } = yield* threads.getThreadRecords(thread.threadId, ["runs"]);
      if (runs.some((run) => !ThreadManagement.isTerminalRunStatus(run.status))) {
        return yield* taken(
          `the earlier try's thread ${thread.threadId} still has a turn queued or running. The step did not start.`,
        );
      }
    }

    // Nothing can stop this between a checkout going and the branch moving, which would leave a
    // branch no try can show is its own, nor before the threads and the run are told.
    yield* Effect.gen(function* () {
      // A checkout with changes stays where it is, on the kept branch; the rest go first, so a
      // removal that fails leaves the branch as it was.
      for (const worktree of checkouts) {
        if (changed.has(worktree.real)) continue;
        // Its try lets go of it first, so it can't take up whatever is made at its path next.
        const holders = others.filter(
          (thread) => thread.worktreePath !== null && thread.real === worktree.real,
        );
        yield* Effect.forEach(holders, (thread) =>
          bind(thread, "release", {
            worktreePath: null,
            branch: null,
            expectedWorktreePath: thread.worktreePath,
          }),
        );
        yield* git.removeWorktree({ cwd, path: worktree.path, force: true }).pipe(
          Effect.tapError(() =>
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
            ),
          ),
        );
      }
      const kept =
        ahead > 0 || changed.size > 0
          ? (yield* git.renameBranch({ cwd, oldBranch: branch, newBranch: `${branch}-kept` }))
              .branch
          : null;
      if (kept === null) yield* git.deleteLocalBranch({ cwd, refName: branch, force: true });

      // The earlier tries whose checkout stayed follow it to the kept branch.
      if (kept !== null) {
        for (const thread of others) {
          if (thread.worktreePath === null || thread.real === null) continue;
          if (!changed.has(thread.real)) continue;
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

      const left = [
        ...(ahead > 0 ? [`${ahead} commit${ahead === 1 ? "" : "s"}`] : []),
        ...(changed.size > 0
          ? [
              `changes or untracked files in ${checkouts
                .filter((worktree) => changed.has(worktree.real))
                .map((worktree) => worktree.path)
                .join(", ")}`,
            ]
          : []),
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
