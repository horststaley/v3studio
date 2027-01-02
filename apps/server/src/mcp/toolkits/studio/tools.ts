import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as StudioSettings from "../../../studio/StudioSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { callerIsStudio } from "../../workflowRoles.ts";

/** The most settings of a project one card may change: the owner reads all of them. */
const ASKED_MOST = 12;

const StudioTool = Tool.make("t3_studio", {
  description:
    'Read and change the settings of V3 Studio on this server, for its owner. settings: every setting of the app by its page, those on no page, those each device keeps for itself, the pages of what is no setting, such as server updates, and the names of the projects. project: one project\'s workflow settings, by its `name` in `project`: who plans, builds and reviews, rounds, waiting times, digests, and what is set on the server itself, such as spending limits. Of a long text, such as a brief, it gives the start and says so; with `setting` too, it gives that one setting whole. history: what changed, when and by whom, of one `project` or of all. models: the accounts that are on, their models and each model\'s options, such as its reasoning. change: set `setting` to `value` at once, for a setting marked "at once"; with `project` for a project\'s. The chat shows the change with an Undo. ask: put `changes` of one `project`\'s settings marked "on the owner\'s Yes" on a card, each a `setting` and its new `value`; they change only when the owner says yes, and a message tells you how the card ended. cards: your cards that wait for the owner. Call a project by its `called` to the owner. A setting\'s `now` is its value in the form `value` takes. A model is { "instanceId", "model", "options": [{ "id", "value" }] }; reviewers are a list of { "name", "model", "images" }, where `images` says whether it looks at pictures and a reviewer that stays keeps its `name`. A length of time is written as in "30 minutes". Every other setting is refused, whatever you ask: link to its page instead.',
  parameters: Schema.Struct({
    action: Schema.Literals(["settings", "project", "history", "models", "change", "ask", "cards"]),
    project: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    setting: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
    value: Schema.optional(Schema.Json),
    changes: Schema.optional(
      Schema.Array(
        Schema.Struct({
          setting: Schema.String.check(Schema.isMaxLength(100)),
          value: Schema.Json,
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(ASKED_MOST)),
    ),
  }),
  success: Schema.Struct({
    /** What a read found. */
    read: Schema.optional(Schema.Json),
    /** What a change or a card came to, in words. */
    text: Schema.optional(Schema.String),
    /** The change made, which the chat shows as a row with its Undo. */
    studioChangeId: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    StudioSettings.StudioSettings,
    Workflows.Workflows,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Read and change settings")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, callerIsStudio);

export const StudioToolkit = Toolkit.make(StudioTool);
