import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as WorkflowPictures from "../../../workflows/WorkflowPictures.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Picture = Schema.Struct({
  caption: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: "What it shows, one line.",
  }),
  view: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)).annotate({
    description: "Which view: wide, narrow, light, dark, full.",
  }),
});

/**
 * The longest side of a picture sent to an agent. Anthropic refuses a request holding an image over
 * 2000 px on a side once it holds more than 20 images, and a turn that gathered them could not go
 * on; the owner still sees the picture whole.
 */
export const PICTURE_SHOWN_MAX_EDGE = 2000;

const ShownPicture = Schema.Struct({
  step: Schema.String,
  caption: Schema.String,
  view: Schema.String,
  role: Schema.String,
  commit: Schema.NullOr(Schema.String),
  takenAt: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  shown: Schema.Boolean.annotate({
    description: `Whether it is among the images; one over ${PICTURE_SHOWN_MAX_EDGE} px on a side is not.`,
  }),
});

const PictureSlotsTool = Tool.make("t3_picture_slots", {
  description: `Upload addresses for pictures this workflow step took, one for each, used once, within 10 minutes and before the step ends. Send each PNG with \`curl -sS --fail-with-body --data-binary @FILE URL\`; it answers what it kept or refused. A step keeps ${WorkflowPictures.PICTURES_A_STEP}, a run ${WorkflowPictures.PICTURES_A_RUN}.`,
  parameters: Schema.Struct({
    pictures: Schema.Array(Picture).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(WorkflowPictures.PICTURES_A_STEP),
    ),
  }),
  success: Schema.Struct({
    uploads: Schema.Array(Schema.Struct({ url: Schema.String, caption: Schema.String })),
    expiresAt: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    GitVcsDriver.GitVcsDriver,
    WorkflowPictures.WorkflowPictures,
  ],
})
  // It writes only the caller's own step's pictures, so a read-only agent may take them too.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PICTURES_SHOWN = 4;

export const PicturesViewTool = Tool.make("t3_pictures_view", {
  description: `The pictures other steps of this workflow run took, newest first, ${PICTURES_SHOWN} at a time, with who took each, the commit its checkout started at and when. One over ${PICTURE_SHOWN_MAX_EDGE} px on a side is listed but not shown. \`step\` narrows to one step; \`skip\` pages on.`,
  parameters: Schema.Struct({
    step: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    skip: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  success: Schema.Struct({
    total: Schema.Int,
    pictures: Schema.Array(ShownPicture),
    screenshots: Schema.Array(
      Schema.Struct({
        mimeType: Schema.Literal("image/png"),
        data: Schema.String,
        width: Schema.Int,
        height: Schema.Int,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [McpInvocationContext.McpInvocationContext, WorkflowPictures.WorkflowPictures],
})
  .annotate(Tool.Title, "View pictures")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PictureSlotsToolkit = Toolkit.make(PictureSlotsTool);
export const PicturesViewToolkit = Toolkit.make(PicturesViewTool);
