import { McpServerName } from "@t3tools/contracts/agentTools";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as LoginStore from "../../../logins/LoginStore.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerBrowser from "../../../preview/ServerBrowser.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const LoginsTool = Tool.make("t3_logins", {
  description:
    "Sign in with a login the owner stored, without ever seeing its password or code. list: the logins, and your open browser tabs. use: ask the owner, on a card their phone signs, to use `login`, saying why in `reason`; the call waits for the answer. With `tabId`, V3 Studio types the login into that tab's page, whose site must be one of the login's; you then press the page's button. When the next page asks for the password or code, call again with the same tab: the same Yes goes on. With `mcpServer`, it saves the login's password as that server's header (default `Authorization: Bearer`), if its address is https on one of the login's sites. Load the page fresh and run no script in it first.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "use"]),
    login: Schema.optional(Schema.Int).annotate({ description: "Its `login` from list." }),
    reason: Schema.optional(Schema.String).annotate({
      description: "One plain line, at most 300 characters. The owner reads it.",
    }),
    tabId: Schema.optional(TrimmedNonEmptyString),
    mcpServer: Schema.optional(
      Schema.Struct({ name: McpServerName, header: Schema.optional(TrimmedNonEmptyString) }),
    ),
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
    /** For use: whether anything was typed or saved. */
    done: Schema.optionalKey(Schema.Boolean),
    text: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    LoginStore.LoginStore,
    McpInvocationContext.McpInvocationContext,
    McpSignIn.McpSignIn,
    Project.ProjectService,
    ServerBrowser.ServerBrowser,
    Settings.ServerSettingsService,
    ThreadManagementService.ThreadManagementService,
    Workflows.Workflows,
  ],
})
  .annotate(Tool.Title, "Use a stored login")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LoginsToolkit = Toolkit.make(LoginsTool);
