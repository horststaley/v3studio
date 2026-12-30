import {
  projectSetupForm,
  type ProjectSetupValues,
  setupValues,
} from "@t3tools/client-runtime/project-setup";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PackageSearchResult, ProjectProposal } from "@t3tools/contracts/projectSetup";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectSetupTools } from "./ProjectSetupTools";

type ToolSearch = Parameters<typeof ProjectSetupTools>[0]["search"];

/** The server's answers, by what was searched for. */
function toolList(answer: () => AsyncResult.AsyncResult<PackageSearchResult, Error>) {
  const asked: string[] = [];
  const search: ToolSearch = Atom.family(({ input }) =>
    Atom.make(() => {
      asked.push(input.query);
      return answer();
    }),
  );
  return { asked, search };
}
const found = AsyncResult.success({
  packages: [{ name: "graphviz", summary: "graph drawing tools" }],
  more: false,
});

const model = { instanceId: "claude", model: "a" };
const picked = <A,>(value: A) => ({ value, why: "Because.", by: "rules" as const });
const list = { known: [], allowed: null };
const proposal: ProjectProposal = {
  project: "p1",
  name: "garden",
  already: false,
  choices: {
    repo: picked("sam/garden"),
    base: picked("main"),
    dailyUsdMicros: picked(20_000_000),
    checks: picked(["Test"]),
    buildersChangeChecks: picked(false),
    planner: picked(model),
    builder: picked(model),
    reviewers: picked([model]),
    workspace: picked("Standard"),
    sites: picked("none"),
    labels: picked(["Build"]),
    started: picked(null),
    done: picked("Done"),
    instructions: picked("A garden planner."),
    firstTicket: picked(null),
    packages: picked(["xvfb"]),
  },
  lists: {
    repos: [],
    branches: [],
    checks: [],
    models: { planner: list, builder: list, reviewers: list },
    fewestReviewers: 1,
    dailyUsdMicros: { min: 1, max: 100_000_000 },
    workspaces: [],
    sites: [],
    labels: [],
    states: [],
    packages: [{ name: "xvfb", why: "Its tests open windows.", by: "model" }],
  },
  blocked: [],
  notYet: [],
};
const environmentId = EnvironmentId.make("local");

function Page({
  search,
  onPackages = () => undefined,
}: {
  readonly search: ToolSearch;
  readonly onPackages?: (names: unknown) => void;
}) {
  const m = useMessages();
  const [values, setValues] = useState<ProjectSetupValues>(() =>
    setupValues(proposal, { edits: {} }),
  );
  const row = projectSetupForm(proposal, values, m).first.at(-1)!;
  return (
    <ProjectSetupTools
      environmentId={environmentId}
      search={search}
      field={row.field}
      proposal={proposal}
      values={values}
      disabled={false}
      notes={[]}
      onEdit={(change) => {
        onPackages(change.packages);
        setValues({ ...values, ...change });
      }}
    >
      {null}
    </ProjectSetupTools>
  );
}

it("switches a proposed tool off and on, and adds one that a search finds", async () => {
  const onPackages = vi.fn();
  const { asked, search } = toolList(() => found);
  await using screen = await render(<Page search={search} onPackages={onPackages} />);
  await expect.element(screen.getByText("Its tests open windows.")).toBeVisible();
  const proposed = screen.getByRole("switch", { name: "xvfb" });
  await proposed.click();
  expect(onPackages).toHaveBeenLastCalledWith([]);
  await expect.element(proposed).not.toBeChecked();
  await proposed.click();

  await screen.getByRole("button", { name: "Add a tool" }).click();
  await userEvent.type(screen.getByRole("searchbox"), "graph");
  await screen.getByRole("switch", { name: "graphviz" }).click();
  expect(onPackages).toHaveBeenLastCalledWith(["xvfb", "graphviz"]);
  await expect.element(screen.getByText("You added it.")).toBeVisible();
  // One search for the whole word, not one for each letter.
  expect(asked).toEqual(["graph"]);
});

it("says when the list can't be read, and searches again", async () => {
  let fails = true;
  const { asked, search } = toolList(() =>
    fails ? AsyncResult.fail(new Error("The list of tools can't be read now.")) : found,
  );
  await using screen = await render(<Page search={search} />);
  await screen.getByRole("button", { name: "Add a tool" }).click();
  await userEvent.type(screen.getByRole("searchbox"), "fonts");
  await expect.element(screen.getByText("The list of tools can't be read now.")).toBeVisible();
  fails = false;
  await screen.getByRole("button", { name: "Search again" }).click();
  await expect.element(screen.getByRole("switch", { name: "graphviz" })).toBeVisible();
  expect(asked).toEqual(["fonts", "fonts"]);
});
