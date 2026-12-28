import {
  foldedNotes,
  placedFields,
  settingsNames,
} from "@t3tools/client-runtime/workflow-settings";
import type {
  WorkflowSettingsDeclaration,
  WorkflowSettingsField,
} from "@t3tools/contracts/workflowSettings";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowSettingsMore } from "./WorkflowSettingsMore";

const field = (
  key: string,
  title: string,
  more: Partial<WorkflowSettingsField>,
): WorkflowSettingsField => ({
  key,
  kind: "text",
  title,
  optional: false,
  confirm: false,
  more: true,
  ...more,
});
const declaration: WorkflowSettingsDeclaration = {
  name: "loop",
  title: "Loop",
  entryNoun: "project",
  shared: [field("poll", "Look for new tickets every", { default: "15 minutes" })],
  fields: [
    field("repo", "Repository", {}),
    field("method", "Merge method", { default: "Squash" }),
    field("time", "Report time", { default: "09:00" }),
  ],
};
const saved = {
  shared: { poll: "5 minutes" },
  entries: { garden: { on: true, values: { method: "Rebase", time: "09:00" } } },
};

function More({ time }: { readonly time: string }) {
  const [open, setOpen] = useState(false);
  const draft = {
    ...saved,
    entries: { garden: { on: true, values: { method: "Rebase", time } } },
  };
  const { notes, others } = foldedNotes(placedFields(declaration, "garden").more, saved, draft, [
    { entry: "garden", field: "time", message: "Write one time." },
  ]);
  return (
    <WorkflowSettingsMore
      open={open}
      onOpenChange={setOpen}
      groups={["Project", "Merging", "For all projects"]}
      notes={notes}
      others={others}
      sharedTitle="For all projects"
      zoneOf={({ field: { key } }) => (key === "time" ? "Los Angeles time" : null)}
      names={settingsNames({ declaration }, draft.entries, () => undefined)}
    >
      <p>Every setting</p>
    </WorkflowSettingsMore>
  );
}

describe("WorkflowSettingsMore", () => {
  it("says what is missing, wrong, unsaved or changed while folded, and shows all once open", async () => {
    await using screen = await render(<More time="10:00" />);
    const trigger = screen.getByRole("button", { name: "More settings" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Repository: not set yet")).toBeVisible();
    await expect.element(screen.getByText("Report time: 10:00, Los Angeles time")).toBeVisible();
    await expect.element(screen.getByText("Not saved yet")).toBeVisible();
    await expect.element(screen.getByText("Write one time.")).toBeVisible();
    await expect.element(screen.getByText("Merge method: Rebase")).toBeVisible();
    await expect
      .element(screen.getByText("For all projects: Look for new tickets every: 5 minutes"))
      .toBeVisible();
    expect(screen.getByText("Every setting").query()).toBeNull();

    await trigger.click();
    await expect.element(screen.getByText("Every setting")).toBeVisible();
    expect(screen.getByText("Repository: not set yet").query()).toBeNull();
  });
});
