import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as WorkflowPictures from "../../../workflows/WorkflowPictures.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  PICTURE_SHOWN_MAX_EDGE,
  PICTURES_SHOWN,
  PictureSlotsToolkit,
  PicturesViewToolkit,
} from "./tools.ts";

const notAStep = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Only a workflow step's agent takes and views a run's pictures.",
  });

/** The run and step the calling thread is an agent of. Another machine keeps its own runs' pictures. */
const callerStep = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const run = scope.thread?.workflowRun;
  if (scope.thread === undefined || run === undefined) return yield* notAStep();
  if (run.environmentId !== scope.environmentId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: WorkflowPictures.RUN_ELSEWHERE,
    });
  }
  return { thread: scope.thread, run, origin: scope.origin };
});

/** The commit the caller's checkout is at, which a box's own checkout started from. */
const commitOf = Effect.fn("PictureHandlers.commitOf")(function* (worktreePath: string | null) {
  if (worktreePath === null) return null;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const head = yield* git
    .execute({
      operation: "mcp.pictureSlots",
      cwd: worktreePath,
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  const sha = head?.exitCode === 0 ? head.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
});

export const layerSlots = McpToolAccess.toLayer(PictureSlotsToolkit, {
  t3_picture_slots: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { thread, run, origin } = yield* callerStep;
      const { caller } = yield* loadCaller();
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const given = yield* pictures.slots({
        runId: run.runId,
        step: run.step,
        threadId: thread.threadId,
        role: thread.workflowRole ?? run.role ?? "agent",
        commit: yield* commitOf(caller?.worktreePath ?? null),
        pictures: input.pictures,
      });
      if (!given.ok) {
        return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: given.why });
      }
      return {
        uploads: given.tokens.map((token, i) => ({
          url: `${origin ?? ""}${WorkflowPictures.PICTURE_UPLOAD_PATH}/${token}`,
          caption: input.pictures[i]!.caption,
        })),
        expiresAt: given.expiresAt,
      };
    }),
  ),
});

export const layerView = McpToolAccess.toLayer(PicturesViewToolkit, {
  t3_pictures_view: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { run } = yield* callerStep;
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const { total, pictures: shown } = yield* pictures.toView({
        runId: run.runId,
        notStep: run.step,
        step: input.step,
        skip: input.skip ?? 0,
        limit: PICTURES_SHOWN,
      });
      const fits = (picture: { readonly width: number; readonly height: number }) =>
        Math.max(picture.width, picture.height) <= PICTURE_SHOWN_MAX_EDGE;
      // A step counts as having looked once it was shown a picture, which the run reads.
      const of = new Set(shown.filter(fits).map((picture) => picture.step));
      if (of.size > 0) yield* pictures.viewed(run.runId, run.step, [...of]);
      return {
        total,
        pictures: shown.map((picture) => ({
          step: picture.step,
          caption: picture.caption,
          view: picture.view,
          role: picture.role,
          commit: picture.commit,
          takenAt: picture.takenAt,
          width: picture.width,
          height: picture.height,
          shown: fits(picture),
        })),
        screenshots: shown.filter(fits).map((picture) => ({
          mimeType: "image/png" as const,
          data: Buffer.from(picture.png).toString("base64"),
          width: picture.width,
          height: picture.height,
        })),
      };
    }),
  ),
});
