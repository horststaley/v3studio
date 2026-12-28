// What the loop's settings page shows as set outside the app: the warden's config, read-only, and
// for each project what still needs a hand on the server before it can run.
import type {
  WorkflowSettingsCheckItem,
  WorkflowSettingsOutside,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";

import type { Machine } from "./projects.ts";
import type { WardenSettings } from "./warden.ts";

const TITLE = "Set at the warden";
const CHANGE = "Change these in the warden's config, as root, then restart the warden.";

/** What the warden answered: its settings, null from one too old to say, or why it couldn't. */
export type WardenRead =
  | { readonly settings: WardenSettings | null }
  | { readonly problem: string };

const OLD_WARDEN =
  "Update the warden: the installed one takes reviews only by the names in its config";

const dollars = (millionths: number) => `$${(millionths / 1_000_000).toFixed(2)}`;
const listed = (items: ReadonlyArray<string>) => (items.length === 0 ? "None" : items.join(", "));

/** The warden's part of the page, and each project's checklist, for the values saved now. */
export const wardenView = (input: {
  readonly values: WorkflowSettingsValues;
  readonly machine: Machine | undefined;
  /** The machine file's path, as its checklist names it. */
  readonly from: string;
  readonly warden: WardenRead;
  readonly exists: (path: string) => boolean;
}): WorkflowSettingsOutside => {
  const { machine, from } = input;
  const read = "settings" in input.warden ? input.warden.settings : null;
  const problem =
    machine === undefined
      ? `${from} is not on the server, so the warden's address isn't known.`
      : "problem" in input.warden
        ? `The warden couldn't be read: ${input.warden.problem}`
        : read === null
          ? "The warden installed on the server doesn't show its settings yet. They show here once it is updated."
          : null;
  const gate = read?.gate ?? null;
  const floors = read?.daily_floors ?? null;
  const shared =
    read === null
      ? []
      : [
          {
            label: "Fewest reviewers the gate merges with",
            value:
              gate === null
                ? "The gate isn't set up"
                : typeof gate.reviewers === "number"
                  ? String(gate.reviewers)
                  : OLD_WARDEN,
          },
          {
            label: "Your confirmed devices",
            value: gate === null ? "None" : String(gate.confirmed_sessions),
          },
          { label: "Policy files", value: listed(read.policies) },
        ];
  const entries = Object.fromEntries(
    Object.entries(input.values.entries).map(([name, entry]) => {
      const fields = entry.values;
      const project = typeof fields["project"] === "string" ? fields["project"] : undefined;
      const repo = typeof fields["repo"] === "string" ? fields["repo"].toLowerCase() : undefined;
      const base = typeof fields["base"] === "string" ? fields["base"] : undefined;
      const gated = repo === undefined || gate === null ? undefined : gate.repos[repo];
      const floor = project === undefined || floors === null ? undefined : floors[project];
      const items =
        read === null
          ? []
          : [
              {
                label: "Daily spending limit",
                value: floor === undefined ? "None set" : dollars(floor),
              },
              {
                label: "Required checks",
                value: gated === undefined ? "Not gated" : listed(gated.required_checks),
              },
              {
                label: "Builders may change CI files",
                value:
                  project !== undefined && (read.builders_change_ci ?? []).includes(project)
                    ? "Yes"
                    : "No",
              },
            ];
      const file =
        machine !== undefined && Object.hasOwn(machine.projects, name)
          ? machine.projects[name]
          : undefined;
      const reviewers = Array.isArray(fields["reviewers"]) ? fields["reviewers"].length : 0;
      const checklist: Array<WorkflowSettingsCheckItem> = [
        {
          label: `${repo ?? "Its repo"} is in the warden's gate config`,
          done: read === null ? null : gated !== undefined,
          how: "Add it under gate.repos with its required checks, and its owner's installation under github.installations, as root, then restart the warden.",
        },
        {
          label: "It has a daily spending limit at the warden",
          done: read === null ? null : floor !== undefined,
          how: "Add the V3 Studio project's id under daily_floors in the warden's config, as root, then restart the warden.",
        },
        {
          label: `${from} has an entry for ${name}`,
          done: machine === undefined ? null : file !== undefined,
          how: "With its briefs folder, as projects.example.json shows. Until it has one, the project stays off.",
        },
        ...(gate === null
          ? []
          : [
              typeof gate.reviewers === "number"
                ? {
                    label: "It has as many reviewers as the gate asks for",
                    done: reviewers >= gate.reviewers,
                    how: `The gate merges only what at least ${gate.reviewers} reviewers approved: add a reviewer above.`,
                  }
                : {
                    label: "The warden takes reviews from any reviewer set here",
                    done: false,
                    how: `${OLD_WARDEN}, so it refuses to merge what new runs build.`,
                  },
            ]),
        {
          label: "Its checkout and worktree folders",
          done:
            file === undefined
              ? null
              : file.checkout !== undefined &&
                file.worktrees !== undefined &&
                input.exists(file.checkout) &&
                input.exists(file.worktrees),
          how: `Name them as checkout and worktrees in its entry in ${from}, and make them on the server. Boxes work from the checkout, and the run's cleanup removes only what is in them.`,
        },
        {
          label: `GitHub's rules for ${base ?? "its base"} require loop/gate from the warden's App`,
          done: null,
          how: "Only GitHub can show this: see \u201cThe rules the owner sets on GitHub\u201d in the warden's README. The gate refuses to merge until it holds.",
        },
        {
          label: `The egress proxy's config lists ${repo ?? "its repo"}`,
          done: null,
          how: "Only the proxy's user can read that config: see \u201cThe proxy's config\u201d in loop/boxes/README.md.",
        },
      ];
      return [name, { items, checklist }];
    }),
  );
  return { title: TITLE, change: CHANGE, problem, shared, entries };
};
