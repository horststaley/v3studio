// A project's part of the loop's own files on this server: its briefs, the folder of its worktrees,
// and its entry in `projects.json`. The names that go into a path were checked first. Each looks
// first and adds only what is missing. Used only inside steps.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { ProjectSettings } from "./projectCard.ts";
import type { Repository } from "./projectSchemas.ts";
import { decodeMachine, loadMachine, type Loop, settingsPath } from "./projects.ts";

const ROLES = ["dispatch", "builder", "reviewer"] as const;
type Briefs = Readonly<Record<(typeof ROLES)[number], string>>;
const EXAMPLE = NodeURL.fileURLToPath(new URL("../briefs.example", import.meta.url));

/** Where a brief from here on holds what the project's own instructions are. */
const OWN = "\n\nWhat this project's owner says about it, for every agent:\n\n";
const withInstructions = (brief: string, instructions: string) =>
  `${brief.trimEnd()}${OWN}${instructions}\n`;
export const instructionsIn = (brief: unknown) => {
  if (typeof brief !== "string") return undefined;
  // The first: the instructions may have the same words in them.
  const at = brief.indexOf(OWN);
  return at < 0 ? undefined : brief.slice(at + OWN.length).replace(/\n$/, "");
};

/** The briefs a project starts with: the examples, each with the project's own instructions. */
const briefsFor = (instructions: string) =>
  Object.fromEntries(
    ROLES.map((role) => [
      role,
      withInstructions(
        NodeFS.readFileSync(NodePath.join(EXAMPLE, `${role}.md`), "utf8"),
        instructions,
      ),
    ]),
  ) as Briefs;

/** The folder of its briefs: beside the other projects', else beside the list of projects. */
const briefsFolder = (name: string) => {
  const projects = loadMachine()?.projects ?? {};
  if (Object.hasOwn(projects, name)) return projects[name]!.briefs;
  const other = Object.values(projects)[0]?.briefs;
  return NodePath.join(
    other === undefined
      ? NodePath.join(NodePath.dirname(NodeFS.realpathSync(settingsPath())), "briefs")
      : NodePath.dirname(other),
    name,
  );
};

const placeOf = (folder: string) =>
  NodeFS.existsSync(folder) ? NodeFS.realpathSync(folder) : NodePath.resolve(folder);
/** Whether another project in the list has its briefs where this one's would go. */
export const folderIsTaken = (name: string) => {
  const folder = placeOf(briefsFolder(name));
  return Object.entries(loadMachine()?.projects ?? {}).some(
    ([one, { briefs }]) => one !== name && placeOf(briefs) === folder,
  );
};

/** Puts a whole file in place at once, so nobody reads half of one, also after a power cut. */
const put = (path: string, text: string, mode?: number) => {
  const next = `${path}.new`;
  NodeFS.writeFileSync(next, text, { flush: true, ...(mode === undefined ? {} : { mode }) });
  NodeFS.renameSync(next, path);
  const folder = NodeFS.openSync(NodePath.dirname(path), "r");
  try {
    NodeFS.fsyncSync(folder);
  } finally {
    NodeFS.closeSync(folder);
  }
};

const briefsAt = (name: string) => {
  const folder = briefsFolder(name);
  return ROLES.map((role) => {
    const path = NodePath.join(folder, `${role}.md`);
    return { role, path, text: NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null };
  });
};
/** Whether the folder for its briefs has one that no setup wrote. */
export const othersBriefs = (name: string) =>
  briefsAt(name).some(({ text }) => text !== null && instructionsIn(text) === undefined);

/**
 * Makes the worktrees' folder and the briefs; false when others are in its folder. Those of
 * a project in the list stay. Of one that isn't they are an unfinished setup's, which nobody reads
 * yet: other ones are put aside.
 */
export const addFiles = (settings: ProjectSettings) => {
  NodeFS.mkdirSync(settings.worktrees, { recursive: true });
  const listed = inList(settings.name);
  if (!listed && (folderIsTaken(settings.name) || othersBriefs(settings.name))) return false;
  const wanted = briefsFor(settings.instructions);
  NodeFS.mkdirSync(briefsFolder(settings.name), { recursive: true });
  for (const { role, path, text } of briefsAt(settings.name)) {
    if (text === wanted[role] || (text !== null && listed)) continue;
    if (text !== null) NodeFS.renameSync(path, `${path}.old`);
    put(path, wanted[role]);
  }
  return true;
};

export const filesThere = (settings: ProjectSettings) =>
  [settings.worktrees, ...briefsAt(settings.name).map(({ path }) => path)].every((path) =>
    NodeFS.existsSync(path),
  );

const reviewersOf = ({ reviewers }: ProjectSettings) =>
  reviewers.map((model, at) => ({ name: `reviewer-${at + 1}`, model }));

/** Its entry in `projects.json`: off, and whole, so that it is right if the server reads it now. */
const entryOf = (settings: ProjectSettings, merge: Repository["mergeMethod"]) => ({
  on: false,
  project: settings.project,
  repo: settings.repo,
  base: settings.base,
  labels: settings.labels,
  done: settings.done,
  ...(settings.started === null ? {} : { started: settings.started }),
  briefs: briefsFolder(settings.name),
  dispatch: settings.planner,
  builder: settings.builder,
  reviewers: reviewersOf(settings),
  rounds: 3,
  merge_method: merge,
  timeouts: { dispatch: "30 minutes", build: "4 hours", review: "1 hour", question: "7 days" },
  ci: { poll: "2 minutes", polls: 60 },
  checkout: settings.checkout,
  worktrees: settings.worktrees,
});

/** `projects.json` as it is, and a way to change it that no other setup here comes between. */
const listFile = () => {
  const path = NodeFS.realpathSync(settingsPath());
  const text = NodeFS.readFileSync(path, "utf8");
  return { path, text, mode: NodeFS.statSync(path).mode & 0o777 };
};

/**
 * Adds the project to `projects.json`. Gives what takes that back; null when it was there already.
 * Read and written in one go, so two setups at once each keep the other's.
 */
export const addToList = (settings: ProjectSettings, merge: Repository["mergeMethod"]) => {
  const { path, text, mode } = listFile();
  const file = JSON.parse(text) as { projects?: Record<string, unknown> };
  const projects = file.projects ?? {};
  if (Object.hasOwn(projects, settings.name)) return null;
  const next = `${JSON.stringify(
    { ...file, projects: { ...projects, [settings.name]: entryOf(settings, merge) } },
    null,
    2,
  )}\n`;
  // Read as the server will: one it can't read would stop every project's workflows.
  decodeMachine(JSON.parse(next));
  put(path, next, mode);
  return () => {
    const now = listFile();
    // Someone changed it since: theirs stays, without this entry.
    const read = JSON.parse(now.text) as { projects?: Record<string, unknown> };
    delete read.projects?.[settings.name];
    put(now.path, now.text === next ? text : `${JSON.stringify(read, null, 2)}\n`, mode);
  };
};

export const inList = (name: string) => Object.hasOwn(loadMachine()?.projects ?? {}, name);

type Values = Parameters<Parameters<Loop["save"]>[0]>[0];
/** The loop's settings in the app with the project in them, off. What it has already stays. */
export const withProject = (
  now: Values,
  settings: ProjectSettings,
  merge: Repository["mergeMethod"],
) => {
  const briefs = briefsFor(settings.instructions);
  const has = Object.hasOwn(now.entries, settings.name) ? now.entries[settings.name] : undefined;
  // The reviewers' brief comes from the file alone, so it isn't said here.
  const values = {
    project: settings.project,
    repo: settings.repo,
    base: settings.base,
    labels: settings.labels,
    done: settings.done,
    ...(settings.started === null ? {} : { started: settings.started }),
    dispatch: settings.planner,
    builder: settings.builder,
    reviewers: reviewersOf(settings).map((one) => ({ ...one, images: false })),
    merge_method: merge,
    brief_dispatch: briefs.dispatch,
    brief_builder: briefs.builder,
  };
  return {
    shared: now.shared,
    entries: {
      ...now.entries,
      [settings.name]: {
        on: has?.on ?? false,
        values: { ...values, ...has?.values } as (typeof now.entries)[string]["values"],
      },
    },
  };
};
