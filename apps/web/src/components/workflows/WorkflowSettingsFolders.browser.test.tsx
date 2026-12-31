import type { WorkflowSettingsJson as Json } from "@t3tools/client-runtime/workflow-settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSettingsChoices } from "@t3tools/contracts/workflowSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FoldersControl } from "./WorkflowSettingsFolders";

type List = Parameters<typeof FoldersControl>[0]["list"];

const FOLDERS: WorkflowSettingsChoices = {
  problem: null,
  choices: [
    { value: ".", label: "The whole repository" },
    { value: "firmware/pump", label: "firmware/pump" },
    { value: "planner", label: "planner" },
  ],
};
const PROJECTS: WorkflowSettingsChoices = {
  problem: null,
  more: true,
  choices: [
    { value: "id-pump", label: "Pump timing", usedAt: "2026-01-02T00:00:00Z" },
    { value: "id-season", label: "Season planner" },
  ],
};

function setup(
  answers: { readonly folders?: WorkflowSettingsChoices; readonly first?: string } = {},
) {
  const asked: unknown[] = [];
  const list: List = Atom.family(({ input }) =>
    Atom.make(() => {
      asked.push(input);
      return AsyncResult.success(
        "from" in input && input.from === "folders" ? (answers.folders ?? FOLDERS) : PROJECTS,
      );
    }),
  );
  const saved: Array<Json | undefined> = [];
  function Control() {
    const [value, setValue] = useState<Json | undefined>([
      { folder: "firmware/pump", id: "id-pump", name: "Pump timing" },
    ]);
    return (
      <FoldersControl
        environmentId={EnvironmentId.make("e1")}
        list={list}
        field={{
          key: "prove_folders",
          kind: "choices",
          title: "Aristotle projects",
          folders: "Aristotle project",
          optional: true,
          confirm: false,
        }}
        asks={{ settings: "loop", entry: "garden", first: answers.first ?? null }}
        value={value}
        disabled={false}
        onChange={(next) => {
          saved.push(next);
          setValue(next);
        }}
      />
    );
  }
  return { asked, saved, Control };
}

describe("FoldersControl", () => {
  it("adds a folder only once a project is picked for it, and changes and removes one", async () => {
    const { asked, saved, Control } = setup();
    await using screen = await render(<Control />);
    await expect.element(screen.getByText("Pump timing")).toBeVisible();
    expect(asked).toEqual([]);

    await userEvent.click(screen.getByRole("combobox", { name: "Add a folder" }));
    await expect
      .element(screen.getByRole("option", { name: "The whole repository" }))
      .toBeVisible();
    // The one that has its project already isn't offered again.
    expect(screen.getByRole("option", { name: "firmware/pump" }).query()).toBeNull();
    await userEvent.click(screen.getByRole("option", { name: "planner" }));
    expect(saved).toEqual([]);

    await userEvent.click(screen.getByRole("combobox", { name: "Aristotle project for planner" }));
    await expect.element(screen.getByText("There are more. Search to find them.")).toBeVisible();
    await userEvent.click(screen.getByRole("option", { name: "Season planner" }));
    const pump = { folder: "firmware/pump", id: "id-pump", name: "Pump timing" };
    const planner = { folder: "planner", id: "id-season", name: "Season planner" };
    expect(saved).toEqual([[pump, planner]]);
    expect(asked).toEqual([
      { settings: "loop", entry: "garden", field: "prove_folders", from: "folders", search: "" },
      { settings: "loop", entry: "garden", field: "prove_folders", from: "linked", search: "" },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Remove firmware/pump" }));
    expect(saved.at(-1)).toEqual([planner]);
  });

  it("says why there is nothing to pick", async () => {
    const { Control } = setup({
      folders: { choices: [], problem: "GitHub didn't list the files of demo/garden just now." },
    });
    await using screen = await render(<Control />);
    await userEvent.click(screen.getByRole("combobox", { name: "Add a folder" }));
    await expect
      .element(screen.getByText("GitHub didn't list the files of demo/garden just now."))
      .toBeVisible();
  });

  it("asks to save a changed repository before a folder is picked, and lists none", async () => {
    const { asked, Control } = setup({ first: "Repository" });
    await using screen = await render(<Control />);
    await userEvent.click(screen.getByRole("combobox", { name: "Add a folder" }));
    await expect
      .element(screen.getByText("Save the change to “Repository” first, then pick a folder."))
      .toBeVisible();
    expect(screen.getByRole("option", { name: "planner" }).query()).toBeNull();
    expect(asked).toEqual([]);
  });
});
