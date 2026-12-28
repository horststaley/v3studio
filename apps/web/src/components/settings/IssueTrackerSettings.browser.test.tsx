import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueTrackerConnection } from "@t3tools/contracts/issue";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { ProjectPickers } from "./IssueTrackerSettings";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("archimedes");

const connection = (fields: Partial<IssueTrackerConnection>): IssueTrackerConnection =>
  ({
    connected: true,
    account: "Sam",
    scopes: [],
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
    ...fields,
  }) as IssueTrackerConnection;

const studio = connection({
  tracker: IssueTrackerKind.make("v3studio"),
  displayName: "V3 Studio",
  builtIn: true,
  account: "owner",
  scopeNoun: "prefix",
  scopes: [{ key: "GEN", name: "GEN" }],
});
const linear = connection({
  tracker: IssueTrackerKind.make("linear"),
  displayName: "Linear",
  scopes: [{ key: "MOB", name: "Mobile" }],
});

describe("ProjectPickers", () => {
  it("closes its menu for the move question, so one click answers it", async () => {
    const bind = vi.fn(async () => ({ _tag: "Success" }));
    await using screen = await render(
      <>
        <ProjectPickers
          environmentId={environmentId}
          tracker={studio}
          bindings={{ [projectId]: { tracker: linear.tracker, scope: "MOB" } }}
          accounts={[studio, linear]}
          refreshing={false}
          refreshFailed={false}
          projects={[{ id: projectId, title: "Archimedes" }]}
          bind={bind}
        />
        <ConfirmDialogHost />
      </>,
    );
    const trigger = screen.getByRole("combobox", { name: "V3 Studio prefix for Archimedes" });
    await expect.element(trigger).toHaveTextContent("Uses Linear");

    // Cancel, once: the question goes, the menu stays shut, and the Linear link stays.
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "Use V3 Studio tickets (GEN)" }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await expect.element(trigger).toHaveTextContent("Uses Linear");
    expect(bind).not.toHaveBeenCalled();

    // Move, once: the project moves to V3 Studio tickets.
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "Use V3 Studio tickets (GEN)" }));
    await userEvent.click(page.getByRole("button", { name: "Move", exact: true }));
    await vi.waitFor(() =>
      expect(bind).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { projectId, binding: { tracker: studio.tracker, scope: "GEN" } },
      }),
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  });
});
