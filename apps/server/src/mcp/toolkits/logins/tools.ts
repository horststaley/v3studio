import { McpServerName } from "@t3tools/contracts/agentTools";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as LoginStore from "../../../logins/LoginStore.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerBrowser from "../../../preview/ServerBrowser.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { SaveRequest } from "./saveLogin.ts";

const LoginsTool = Tool.make("t3_logins", {
  description:
    "Sign in with a login the owner stored; you never see its values. Without `login`: lists the logins and your tabs. With it and a plain one-line `reason`, waits for the owner's Yes on a card. `tabId`: types it into that tab's sign-in page. `mcpServer`: saves it as that server's `header` (default `Authorization: Bearer`). None fits? `save` with a `reason` asks the owner to add one on a card, for a new account too; `tabId`: the tab to sign in on with it.",
  parameters: Schema.Struct({
    login: Schema.optional(Schema.Int),
    reason: Schema.optional(Schema.String),
    tabId: Schema.optional(TrimmedNonEmptyString),
    mcpServer: Schema.optional(McpServerName),
    header: Schema.optional(TrimmedNonEmptyString),
    save: Schema.optional(SaveRequest),
  }),
  success: Schema.Struct({
    logins: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          login: Schema.Int,
          name: Schema.String,
          sites: Schema.Array(Schema.String),
          userName: Schema.String,
          hasCode: Schema.Boolean,
        }),
      ),
    ),
    tabs: Schema.optionalKey(
      Schema.Array(Schema.Struct({ tabId: Schema.String, url: Schema.String })),
    ),
    /** For a use: whether anything was typed or saved. */
    done: Schema.optionalKey(Schema.Boolean),
    text: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    EventSink.EventSinkV2,
    LoginStore.LoginStore,
    McpInvocationContext.McpInvocationContext,
    McpSignIn.McpSignIn,
    OrchestratorMcpService.OrchestratorMcpService,
    Project.ProjectService,
    ServerBrowser.ServerBrowser,
    Settings.ServerSettingsService,
    ThreadManagementService.ThreadManagementService,
    Workflows.Workflows,
  ],
})
  .annotate(Tool.Title, "Use or ask for a stored login")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LoginsToolkit = Toolkit.make(LoginsTool);
