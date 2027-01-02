// What the loop's settings page shows as set on the server: the warden's config, read-only, and
// for each project what still needs a hand there before it can run. The texts are for a person who
// never read the loop's code, so they name no part of it; `test/settingsWords.test.ts` holds them to that.
import type {
  WorkflowSettingsCheckItem,
  WorkflowSettingsFound,
  WorkflowSettingsOutside,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";

import type { Machine } from "./projects.ts";
import type { WardenSettings } from "./warden.ts";

const TITLE = "Set on the server";
const GUIDE = {
  title: "What a project needs on the server",
  url: "https://github.com/horststaley/v3studio/blob/main/loop/workflows/README.md#what-a-project-needs-on-the-server",
};
/** The same for an app from before `guide`, which shows this text instead. */
const CHANGE =
  "What is on the server is changed there, not here. “What a project needs on the server” in the loop's guide (loop/workflows/README.md) has the steps.";

/** What the warden answered: its settings, null from one too old to say, or why it couldn't. */
export type WardenRead =
  | { readonly settings: WardenSettings | null }
  | { readonly problem: string };

/** What the server's records say of one project. */
export interface ProjectRecord {
  /** It merged a ticket as it is set now, so what it needs to run is there: see `mergedHere`. */
  readonly merged: boolean;
  /** The dispatcher's earlier chats, newest first. */
  readonly chats: ReadonlyArray<WorkflowSettingsFound>;
}

const MergedRun = Schema.Struct({
  input: Schema.Struct({ issue: Schema.Struct({ projectId: Schema.String }) }),
  // Runs that ended before `base` was kept have none.
  result: Schema.Struct({ pr: Schema.String, base: Schema.optionalKey(Schema.String) }),
});
const isMergedRun = Schema.is(MergedRun);

/**
 * Whether a completed ticket run of an entry merged into the project, repository and branch that
 * the entry has now. One from before any of them changed says nothing of what the new one needs.
 */
export const mergedHere = (run: unknown, fields: WorkflowSettingsValues["shared"]): boolean =>
  isMergedRun(run) &&
  run.input.issue.projectId === fields["project"] &&
  run.result.pr.toLowerCase().startsWith(`${String(fields["repo"]).toLowerCase()}#`) &&
  (run.result.base === undefined || run.result.base === fields["base"]);

const dollars = (millionths: number) => `$${(millionths / 1_000_000).toFixed(2)}`;
const listed = (items: ReadonlyArray<string>) => (items.length === 0 ? "None" : items.join(", "));

/** Why the warden gave nothing, without the path or code its error holds. */
const whyUnread = (problem: string) =>
  /ENOENT|ECONNREFUSED|ENOTSOCK/.test(problem)
    ? "isn't running"
    : /EACCES|EPERM/.test(problem)
      ? "doesn't let V3 Studio ask it"
      : /didn't answer within/.test(problem)
        ? "didn't answer in time"
        : "gave no answer that V3 Studio could read";

/** The warden's part of the page, and each project's checklist, for the values saved now. */
export const wardenView = (input: {
  readonly values: WorkflowSettingsValues;
  readonly machine: Machine | undefined;
  readonly warden: WardenRead;
  readonly exists: (path: string) => boolean;
  readonly records?: Readonly<Record<string, ProjectRecord>>;
  /** Whether a repository and branch are the ones this server is updated from. */
  readonly updates?: (at: { readonly repo: string; readonly base: string }) => boolean;
}): WorkflowSettingsOutside => {
  const { machine } = input;
  const read = "settings" in input.warden ? input.warden.settings : null;
  const what = "The daily spending limit and what else is set on the server couldn't be read";
  const problem =
    machine === undefined
      ? `${what}: the server has no list of the loop's projects yet.`
      : "problem" in input.warden
        ? `${what}: the service there that keeps it ${whyUnread(input.warden.problem)}.`
        : read === null
          ? `${what}: the service there that keeps it is too old to show it. Update it to see it here.`
          : null;
  const gate = read?.gate ?? null;
  const floors = read?.daily_floors ?? null;
  const shared =
    read === null
      ? []
      : [
          {
            label: "Fewest reviewers to merge",
            value:
              gate === null
                ? "Merging isn't set up"
                : typeof gate.reviewers === "number"
                  ? String(gate.reviewers)
                  : "Update needed on the server",
          },
          {
            label: "Your devices that can confirm",
            value: gate === null ? "None" : String(gate.confirmed_sessions),
          },
          { label: "Rule files", value: listed(read.policies) },
        ];
  const entries = Object.fromEntries(
    Object.entries(input.values.entries).map(([name, entry]) => {
      const fields = entry.values;
      const project = typeof fields["project"] === "string" ? fields["project"] : undefined;
      const repo = typeof fields["repo"] === "string" ? fields["repo"].toLowerCase() : undefined;
      const base = typeof fields["base"] === "string" ? fields["base"] : undefined;
      const gated = repo === undefined || gate === null ? undefined : gate.repos[repo];
      const floor = project === undefined || floors === null ? undefined : floors[project];
      const file =
        machine !== undefined && Object.hasOwn(machine.projects, name)
          ? machine.projects[name]
          : undefined;
      const experiments = file?.experiments ?? [];
      const items = [
        // Unread, `problem` says so.
        ...(read === null
          ? []
          : [
              {
                label: "Daily spending limit",
                value: floor === undefined ? "None set" : dollars(floor),
              },
              {
                label: "Checks that must pass",
                value: gated === undefined ? "Merging isn't set up" : listed(gated.required_checks),
              },
              {
                label: "The builder may change the checks",
                value:
                  project !== undefined && (read.builders_change_ci ?? []).includes(project)
                    ? "Yes"
                    : "No",
              },
            ]),
        ...(experiments.length === 0
          ? []
          : [{ label: "Experiments it may start", value: listed(experiments) }]),
      ];
      const reviewers = Array.isArray(fields["reviewers"]) ? fields["reviewers"].length : 0;
      const all: Array<WorkflowSettingsCheckItem> = [
        {
          label: `Merging is set up for ${repo ?? "its repository"}`,
          done: read === null ? null : gated !== undefined,
          how: "Add the repository on the server, with the checks that must pass.",
        },
        {
          label: "It has a daily spending limit",
          done: read === null ? null : floor !== undefined,
          how: "Without one it may spend nothing. Set it on the server.",
        },
        {
          label: "The server has this project on its list",
          done: machine === undefined ? null : file !== undefined,
          how: `Until then the project stays off. Add it on the server under the name “${name}”.`,
        },
        ...(gate === null
          ? []
          : [
              typeof gate.reviewers === "number"
                ? {
                    label: `It has enough reviewers: at least ${gate.reviewers} must approve`,
                    done: reviewers >= gate.reviewers,
                    how: "Add a reviewer.",
                  }
                : {
                    label: "The server accepts these reviewers",
                    done: false,
                    how: "Nothing they approve merges until the server is updated.",
                  },
            ]),
        {
          label: "Its folders are on the server",
          done:
            file === undefined
              ? null
              : file.checkout !== undefined &&
                file.worktrees !== undefined &&
                input.exists(file.checkout) &&
                input.exists(file.worktrees),
          how: "One holds the code and one the work under way. Make both on the server and name them there.",
        },
        {
          label: `GitHub lets only approved changes into ${base ?? "its branch"}`,
          done: null,
          how: "Only GitHub shows this. Nothing merges until the rule for it is set there.",
        },
        {
          label: `Its agents can reach ${repo ?? "its repository"}`,
          done: null,
          how: "Only the server shows this. Allow the repository there.",
        },
      ];
      const record = input.records?.[name];
      // After a merge, what no one can tell from here was evidently right; what is known to be
      // missing still stops the next one.
      const checklist = all.filter(
        (item) => item.done === false || (item.done === null && record?.merged !== true),
      );
      return [
        name,
        {
          items,
          checklist,
          ...(record === undefined ? {} : { choices: { dispatcher_thread: record.chats } }),
          ...(repo !== undefined && base !== undefined && input.updates?.({ repo, base }) === true
            ? { some: ["dispatcher_server_updates"] }
            : {}),
        },
      ];
    }),
  );
  return { title: TITLE, change: CHANGE, guide: GUIDE, problem, shared, entries };
};
