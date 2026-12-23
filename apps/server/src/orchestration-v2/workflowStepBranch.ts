// A workflow step tried again asks for the branch its last try made. Only that try's leftover is
// moved aside or removed, so the new try gets a fresh checkout; anything else stops the step.
import {
  CommandId,
  type OrchestrationV2WorkflowOrigin,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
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

  /**
   * Clears `branch` for a new try of the step `origin`, on `thread`. Returns where the new branch
   * starts, which is what the last try pushed when there is that, and what to tell the run, or
   * nothing when the branch was not there. Fails, changing nothing, when any of it may be
   * someone else's.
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
  }) {
    const { branch, cwd } = input;
    const ref = `refs/heads/${branch}`;
    if (!(yield* git.hasCommit({ cwd, refName: ref }))) return null;
    const taken = (detail: string) => new StepBranchTakenError({ branch, detail });

    const checkouts = (yield* listWorktrees(cwd)).filter((worktree) => worktree.branch === ref);
    const others = (yield* projections.getThreadCheckouts({
      projectId: input.projectId,
      branch,
      worktreePaths: checkouts.map((worktree) => worktree.path),
    })).filter((thread) => thread.threadId !== input.threadId);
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
    // A thread names its branch from its launch, but its checkout only once it made the branch.
    if (
      !others.some(
        (thread) => ours(thread) && thread.branch === branch && thread.worktreePath !== null,
      )
    ) {
      return yield* taken(
        `no earlier try of step "${input.origin.step}" made it. The step did not start: rename or delete the branch to run it again.`,
      );
    }
    const unknown = checkouts.find(
      (worktree) => !others.some((thread) => thread.worktreePath === worktree.path),
    );
    if (unknown !== undefined) {
      return yield* taken(
        `it is checked out at ${unknown.path}, which no earlier try of step "${input.origin.step}" made. The step did not start.`,
      );
    }
    for (const thread of others) {
      const { runs } = yield* threads.getThreadRecords(thread.threadId, ["runs"]);
      if (runs.some((run) => !ThreadManagement.isTerminalRunStatus(run.status))) {
        return yield* taken(
          `the earlier try's thread ${thread.threadId} still has a turn queued or running. The step did not start.`,
        );
      }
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
    const ahead = Number(
      (yield* read(cwd, "countAhead", [
        "rev-list",
        "--count",
        `${start}..${ref}`,
        "--",
      ])).stdout.trim(),
    );
    const changed: Array<string> = [];
    for (const worktree of checkouts) {
      if (yield* holdsChanges(worktree.path)) changed.push(worktree.path);
    }

    let kept: string | null = null;
    if (ahead > 0 || changed.length > 0) {
      kept = (yield* git.renameBranch({ cwd, oldBranch: branch, newBranch: `${branch}-kept` }))
        .branch;
    }
    // A checkout with changes stays where it is, on the kept branch; the rest go.
    const removed = checkouts.filter((worktree) => !changed.includes(worktree.path));
    for (const worktree of removed) {
      yield* git.removeWorktree({ cwd, path: worktree.path, force: true });
    }
    if (kept === null) yield* git.deleteLocalBranch({ cwd, refName: branch, force: true });

    // The earlier tries' threads no longer name a checkout that is gone or a branch that moved.
    for (const thread of others) {
      const at = thread.worktreePath;
      if (at === null) continue;
      const gone = removed.some((worktree) => worktree.path === at);
      if (!gone && (kept === null || !changed.includes(at))) continue;
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${input.commandId}:step-branch:${thread.threadId}`),
          threadId: thread.threadId,
          ...(gone
            ? { worktreePath: null, branch: null, expectedWorktreePath: at }
            : { branch: kept }),
        })
        .pipe(Effect.ignore);
    }

    const left = [
      ...(ahead > 0 ? [`${ahead} commit${ahead === 1 ? "" : "s"}`] : []),
      ...(changed.length > 0 ? [`changes or untracked files in ${changed.join(", ")}`] : []),
    ].join(" and ");
    const notice =
      kept === null
        ? `The last try of this step left branch ${branch} with nothing the new start lacks, so it was replaced. This try starts from ${startsFrom}.`
        : `The last try of this step left ${left} on branch ${branch}. They are kept on branch ${kept}. This try starts from ${startsFrom}.`;
    return { start, notice };
  });

  return { reclaim };
});
