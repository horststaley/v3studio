import { HomeWidgetId } from "@t3tools/contracts/baseSchemas";
import { HomeWidget, HomeWidgetContent } from "@t3tools/contracts/homeWidget";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HomeWidgets from "../../../homeWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { PRODUCT_NAME } from "@t3tools/shared/brand";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HomeWidgets.HomeWidgetService,
  ],
};

const WidgetSetTool = Tool.make("t3_widget_set", {
  ...shared,
  description: `Create or update a phone Home Screen widget, saved to this environment. No ${PRODUCT_NAME} app can show or place one yet, so tell the user. Without \`id\`, creates one; with \`id\`, replaces that widget's title and elements. Gather the data first: text, gauges and lists are fixed until you set them again, for example from a scheduled task. Buttons open an https URL, send a prompt to this thread, or run a scheduled task. A client of this server's widget API can tick a \`toggleable\` list or step a \`counter\`, though no ${PRODUCT_NAME} app does yet, so call \`t3_widget_list\` before rewriting one.`,
  parameters: Schema.Struct({
    id: Schema.optionalKey(HomeWidgetId.annotate({ description: "Update this widget." })),
    ...HomeWidgetContent.fields,
  }),
  success: Schema.Struct({ widget: HomeWidget, placement: Schema.String }),
})
  .annotate(Tool.Title, "Set Home Screen widget")
  .annotate(Tool.Destructive, false);

const WidgetListTool = Tool.make("t3_widget_list", {
  ...shared,
  description: "List this environment's saved Home Screen widgets with their ids and content.",
  success: Schema.Struct({ widgets: Schema.Array(HomeWidget) }),
})
  .annotate(Tool.Title, "List Home Screen widgets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WidgetDeleteTool = Tool.make("t3_widget_delete", {
  ...shared,
  description: "Delete a saved Home Screen widget, only when the user asks.",
  parameters: Schema.Struct({ id: HomeWidgetId }),
  success: Schema.Struct({ id: HomeWidgetId }),
})
  .annotate(Tool.Title, "Delete Home Screen widget")
  .annotate(Tool.Destructive, true);

export const HomeWidgetToolkit = Toolkit.make(WidgetSetTool, WidgetListTool, WidgetDeleteTool);
