// What is so about a project that is to be set up, read by code: from V3 Studio, this server's
// settings, its clone and GitHub. What the repository says of itself is text to show or to quote,
// never to follow.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { appOn } from "./github.ts";
import { projectFirstTicket } from "./keys.ts";
import { showsAsWritten, isBranch, isFile, isRepo } from "./projectCard.ts";
import { folderIsTaken, inList, instructionsIn, othersBriefs } from "./projectFiles.ts";
import * as programs from "./projectPrograms.ts";
import type {
  Choices,
  Facts,
  Held,
  Image,
  Model,
  Note,
  Repository,
  Server,
} from "./projectSchemas.ts";
import { loadMachine, type Loop, type Machine, settingsPath } from "./projects.ts";
import { settings as wardenSettings } from "./warden.ts";

/** The gate's own status, which can't wait for itself. */
const GATE = "loop/gate";
const GUIDE = "https://github.com/horststaley/v3studio/blob/main/loop";
/** Where doing it by hand is told. */
export const BY_HAND = `${GUIDE}/workflows/README.md#what-a-project-needs-on-the-server`;
/** The first check of a repository without any, which the first ticket adds. */
export const FIRST_CHECK = "Test";
/** How many recent pull requests say which checks there are. */
const PULLS = 5;

const lower = (text: string) => text.toLowerCase();
const isSha = (text: unknown): text is string =>
  typeof text === "string" && /^[0-9a-f]{40}$/.test(text);

interface RepoJson {
  readonly id: number;
  readonly full_name: string;
  readonly default_branch: string;
  readonly archived?: boolean;
  readonly permissions?: { readonly admin?: boolean };
  readonly allow_squash_merge?: boolean;
  readonly allow_merge_commit?: boolean;
}
interface BranchJson {
  readonly name: string;
  readonly commit: { readonly sha: string };
}
interface RunsJson {
  readonly check_runs: ReadonlyArray<{
    readonly name: string;
    readonly conclusion: string | null;
    readonly app?: { readonly slug?: string } | null;
  }>;
}

/** The names of the checks that ran on a commit, each with whether GitHub Actions ran it. */
const checksOn = async (repo: string, commit: string) => {
  const at = `repos/${repo}/commits/${commit}`;
  const [runs, status] = await Promise.all([
    programs.read<RunsJson>(`${at}/check-runs?filter=latest&per_page=100`),
    programs.read<{ readonly statuses: ReadonlyArray<{ readonly context: string }> }>(
      `${at}/status?per_page=100`,
    ),
  ]);
  return new Map([
    ...status.statuses.map(({ context }) => [context, false] as const),
    ...runs.check_runs
      .filter((one) => one.conclusion !== "skipped")
      .map((one) => [one.name, one.app?.slug === "github-actions"] as const),
  ]);
};

/** The checks there are: those of the newest pull requests into the branch, else the branch's own. */
const readChecks = async (repo: string, base: string, head: string | null) => {
  const pulls = await programs.read<ReadonlyArray<{ readonly head: { readonly sha: string } }>>(
    `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${PULLS}&base=${encodeURIComponent(base)}`,
  );
  const heads = pulls.map((pull) => pull.head.sha).filter(isSha);
  const onPulls = (await Promise.all(heads.map((sha) => checksOn(repo, sha)))).filter((found) =>
    [...found.keys()].some((name) => name !== GATE),
  );
  const looked = onPulls.length > 0 ? onPulls : isSha(head) ? [await checksOn(repo, head)] : [];
  const names = [...new Set(looked.flatMap((found) => [...found.keys()]))]
    .filter((name) => name !== GATE)
    .toSorted();
  return {
    pulls: onPulls.length,
    unshown: names.filter((name) => !showsAsWritten(name)).length,
    checks: names
      .filter((name) => showsAsWritten(name))
      .map((name) => ({
        name,
        everywhere: looked.every((found) => found.has(name)),
        actions: looked.some((found) => found.get(name) === true),
      })),
  };
};

/** The repository as GitHub has it, for the branch `wanted`, else its default one. */
const readRepository = async (
  repo: string,
  wanted: string | undefined,
): Promise<{ readonly found: Repository } | { readonly problem: Note }> => {
  const answer = await programs.gh("GET", `repos/${repo}`);
  if (answer.status !== 200) {
    if (!programs.refused(answer)) throw programs.failed(answer);
    return {
      problem: {
        text: `GitHub doesn't show ${repo} to this server.`,
        todo: "Check that it is there and that this server's sign-in to GitHub may see it.",
        url: `https://github.com/${repo}`,
      },
    };
  }
  const json = answer.json as RepoJson;
  const listed = await programs.read<ReadonlyArray<BranchJson>>(
    `repos/${repo}/branches?per_page=100`,
  );
  const all = [...listed];
  // A repository with more has the ones that count read by name.
  for (const name of new Set([wanted ?? json.default_branch, json.default_branch])) {
    if (listed.length < 100 || all.some((one) => one.name === name)) continue;
    if (name !== json.default_branch && !isBranch(name)) continue;
    const one = await programs.gh("GET", `repos/${repo}/branches/${encodeURIComponent(name)}`);
    if (one.status === 200) all.push(one.json as BranchJson);
    else if (!programs.refused(one)) throw programs.failed(one);
  }
  // One that is gone is read as none: the default branch says what there is instead.
  const has = (name: string) => all.find((one) => one.name === name);
  const base =
    wanted !== undefined && isBranch(wanted) && has(wanted) ? wanted : json.default_branch;
  const head = has(base)?.commit.sha ?? null;
  const empty = listed.length === 0;
  // Also for a default branch with a name that no card can show: its checks are there all the same.
  const seen = empty ? { checks: [], pulls: 0, unshown: 0 } : await readChecks(repo, base, head);
  return {
    found: {
      id: json.id,
      name: lower(json.full_name),
      admin: json.permissions?.admin === true,
      archived: json.archived === true,
      defaultBranch: json.default_branch,
      empty,
      branches: (empty ? [json.default_branch] : all.map((one) => one.name)).filter(isBranch),
      base,
      head,
      mergeMethod:
        json.allow_squash_merge !== false
          ? "squash"
          : json.allow_merge_commit !== false
            ? "merge"
            : "rebase",
      ...seen,
    },
  };
};

const distinct = (models: ReadonlyArray<Model>) => [
  ...new Map(models.map((model) => [JSON.stringify(model), model])).values(),
];

type Entries = ReturnType<Loop["now"]>["entries"];
interface Fields {
  readonly project?: string;
  readonly repo?: string;
  readonly base?: string;
  readonly labels?: ReadonlyArray<string>;
  readonly started?: string;
  readonly done?: string;
  readonly dispatch?: Model;
  readonly builder?: Model;
  readonly reviewers?: ReadonlyArray<{ readonly model: Model }>;
  readonly brief_builder?: string;
}
const fieldsOf = (entry: Entries[string] | undefined) => (entry?.values ?? {}) as unknown as Fields;

/** The models each role has in the projects set up already, the first project's first. */
const modelsOf = (entries: Entries, machine: Machine | undefined): Facts["models"] => {
  const all = Object.values(entries)
    .toSorted((a, b) => Number(b.on) - Number(a.on))
    .map(fieldsOf);
  const some = (models: ReadonlyArray<Model | undefined>) =>
    distinct(models.filter((model) => model !== undefined));
  return {
    planner: {
      known: some(all.map((fields) => fields.dispatch)),
      allowed: machine?.models?.planner ?? null,
    },
    builder: {
      known: some(all.map((fields) => fields.builder)),
      allowed: machine?.models?.builder ?? null,
    },
    reviewers: {
      known: some(all.flatMap((fields) => (fields.reviewers ?? []).map(({ model }) => model))),
      allowed: machine?.models?.reviewers ?? null,
    },
  };
};

/** Why nothing can be added to the loop's own list of projects; null when it can. */
const listProblem = (machine: Machine | undefined): Note | null => {
  const todo = {
    todo: "Set the workflows up on it first.",
    url: `${GUIDE}/workflows/README.md#setting-it-up`,
  };
  if (machine === undefined)
    return { text: "The workflows aren't set up on this server.", ...todo };
  // Plain HTTP is a stand-in on this machine, never a GitHub (`checkApi` in `github.ts`).
  const api = URL.parse(machine.github.api);
  if (api?.protocol === "https:" && api.host !== "api.github.com") {
    return {
      text: "The workflows here use a GitHub of their own, and a setup only works with github.com.",
      todo: "Set the project up by hand.",
      url: BY_HAND,
    };
  }
  try {
    const file = NodeFS.realpathSync(settingsPath());
    NodeFS.accessSync(file, NodeFS.constants.R_OK | NodeFS.constants.W_OK);
    NodeFS.accessSync(NodePath.dirname(file), NodeFS.constants.W_OK);
    return null;
  } catch {
    return {
      text: "V3 Studio may not change the workflows' list of projects on this server.",
      todo: "Give the file that LOOP_PROJECTS names, and its folder, to the user V3 Studio runs as.",
      url: todo.url,
    };
  }
};

/** A name for the project in the loop's settings that isn't taken. */
const nameFor = (repo: string | null, taken: (name: string) => boolean) => {
  const start =
    lower(repo?.split("/")[1] ?? "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-/, "")
      .slice(0, 36)
      .replace(/-$/, "") || "project";
  if (!taken(start)) return start;
  for (let n = 2; ; n++) if (!taken(`${start}-${n}`)) return `${start}-${n}`;
};

const defined = <A extends object>(record: A) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as {
    [K in keyof A]?: Exclude<A[K], undefined>;
  };

/** What the server's and the loop's settings say of the project already. */
const heldIn = (
  id: string,
  repo: string | null,
  entry: Entries[string] | undefined,
  server: Server | undefined,
): Held => {
  const fields = fieldsOf(entry);
  const at = server?.projects.find((one) => one.repo === repo);
  return defined({
    ...(entry === undefined
      ? {}
      : {
          repo: fields.repo,
          base: fields.base,
          planner: fields.dispatch,
          builder: fields.builder,
          reviewers: fields.reviewers?.map(({ model }) => model),
          labels: fields.labels,
          started: fields.started ?? null,
          done: fields.done,
          instructions: instructionsIn(fields.brief_builder),
        }),
    dailyUsdMicros: server?.dailyUsdMicros[id],
    checks: at?.checks ?? undefined,
    buildersChangeChecks: server?.buildersChangeChecks.includes(id) === true ? true : undefined,
    workspace: at?.workspace ?? undefined,
    sites: at?.sites ?? undefined,
    packages: at?.packages,
    image: at?.image,
  });
};

const noteOf = (error: unknown, todo: string): { readonly problem: Note } => ({
  problem: { text: `${error instanceof Error ? error.message : String(error)}.`, todo },
});
const NO_REPOSITORY: Note = {
  text: "The project's folder on this server has no remote on GitHub.",
  todo: "Publish it there from the project's page. If it is there already, give its clone a remote at github.com.",
};

/** Reads all of it from outside V3 Studio, for the repository and the branch asked for. */
const readOutside = async (
  loop: Loop,
  project: { readonly id: string; readonly root: string; readonly repos: ReadonlyArray<string> },
  wanted: Partial<Pick<Choices, "repo" | "base">>,
) => {
  const machine = loadMachine();
  const { entries } = loop.now();
  const own = Object.entries(entries).filter(([, entry]) => fieldsOf(entry).project === project.id);
  const entryOf = (repo: string | undefined) =>
    own.find(([, entry]) => fieldsOf(entry).repo === repo);
  const asked = wanted.repo !== undefined && isRepo(wanted.repo) ? wanted.repo : undefined;
  const repo =
    asked ??
    own.map(([, entry]) => fieldsOf(entry).repo).find((one) => project.repos.includes(one ?? "")) ??
    project.repos.find(isRepo) ??
    null;
  const [name, entry] = entryOf(repo ?? undefined) ?? [undefined, undefined];
  const base = fieldsOf(entry).base ?? wanted.base;
  const none = Promise.resolve({ problem: NO_REPOSITORY });
  const list = listProblem(machine);
  const [server, github, app, clone] = await Promise.all([
    programs.list(),
    repo === null
      ? none
      : readRepository(repo, base).catch((error: unknown) =>
          noteOf(error, "Look again in a moment. If it stays so, sign this server in to GitHub."),
        ),
    repo === null || machine === undefined
      ? Promise.resolve({ problem: (repo === null ? null : list) ?? NO_REPOSITORY })
      : appOn(machine.github, repo).then(
          (found) => ({ found }),
          () => ({
            problem: {
              text: "GitHub couldn't be asked as the workflows' own GitHub App.",
              todo: "Look again in a moment. If it stays so, check the App's key and installation in the workflows' settings on the server.",
            },
          }),
        ),
    programs.cloneAt(project.root),
  ]);
  const file = Object.keys(machine?.projects ?? {});
  const others = new Set([...Object.keys(entries), ...file]);
  const called =
    name ??
    nameFor(repo, (one) => others.has(one) || (machine !== undefined && folderIsTaken(one)));
  return {
    repo,
    clone,
    server:
      server === undefined
        ? {
            problem: {
              text: "This server can't set a project up by itself yet.",
              todo: "Run sudo loop/update/setup.sh once, in the server's checkout.",
              url: `${GUIDE}/update/README.md#setup`,
            },
          }
        : { found: server },
    list,
    github,
    app,
    name: called,
    already: entry !== undefined,
    ownBriefs:
      entry === undefined
        ? machine !== undefined && !inList(called) && othersBriefs(called)
        : fieldsOf(entry).brief_builder !== undefined &&
          instructionsIn(fieldsOf(entry).brief_builder) === undefined,
    taken:
      Object.entries(entries).find(
        ([, one]) => fieldsOf(one).repo === repo && fieldsOf(one).project !== project.id,
      )?.[0] ?? null,
    held: heldIn(project.id, repo, entry, server),
    models: modelsOf(entries, machine),
  };
};

const listOf = (read: {
  readonly choices: ReadonlyArray<{ readonly value: string }>;
  readonly problem: string | null;
  readonly typed?: boolean;
}) => ({
  values: read.choices.map(({ value }) => value),
  problem: read.problem,
  typed: read.typed === true,
});

/** `call` as an effect that fails with the error's own words. */
export const asked = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

/** What the warden can read on a card besides the first choices there were. One from before can't. */
const wardenKnows = asked(async () => loadMachine()).pipe(
  Effect.flatMap((machine) =>
    machine === undefined ? Effect.undefined : wardenSettings(machine.warden),
  ),
  Effect.orElseSucceed(() => undefined),
  Effect.map((known) => ({
    tickets: known?.project_tickets === true,
    image: known?.project_image === true,
  })),
);

/** All of it, inside a step; null when V3 Studio has no such project. */
export const readFacts = Effect.fn("readFacts")(function* (
  loop: Loop,
  id: string,
  wanted: Partial<Pick<Choices, "repo" | "base">>,
) {
  const project = yield* T3.project(id);
  if (project === null) return null;
  const repos = listOf(project.repos);
  const { tickets } = project;
  const [outside, shown] = yield* Effect.all(
    [
      asked(() => readOutside(loop, { id, root: project.root, repos: repos.values }, wanted)),
      wardenKnows,
    ],
    { concurrency: "unbounded" },
  );
  const { github, held, repo, server } = outside;
  const buildsFiles = shown.image && "found" in server && server.found.imageFiles === true;
  const head = "found" in github ? github.found.head : null;
  const images =
    !buildsFiles || repo === null
      ? undefined
      : yield* asked(() => readImages(repo, head, held.image)).pipe(
          // Then it has what it has, and none is proposed.
          Effect.orElseSucceed(() => ({ commit: null, paths: [], changed: false })),
        );
  const filed = yield* T3.store.entry(projectFirstTicket(id), Schema.Json).get;
  return {
    project: id,
    title: project.title,
    root: project.root,
    worktrees: project.worktrees,
    repos,
    labels: listOf(project.labels),
    states: listOf(project.states),
    ...(tickets === null
      ? {}
      : {
          tickets: {
            now: tickets.now,
            bound: tickets.bound,
            lists: tickets.lists.map(({ labels, states, ...list }) => ({
              ...list,
              labels: listOf(labels),
              states: listOf(states),
            })),
            shown: shown.tickets,
          },
        }),
    ...(images === undefined ? {} : { images }),
    ...outside,
    // A project that is set up keeps its list: its labels and states are in the settings.
    held:
      outside.already && tickets?.now != null
        ? { ...outside.held, tickets: tickets.now }
        : outside.held,
    filed: Option.isSome(filed),
  } satisfies Facts;
});

/** Files that say how a project is built and tested, at its top or one folder down. */
const TELLING =
  /^(?:[^/]+\/)?(?:README(?:\.[a-z]+)?|CONTRIBUTING\.md|AGENTS\.md|CLAUDE\.md|(?:GNU)?Makefile|CMakeLists\.txt|meson\.build|configure\.ac|package\.json|pnpm-workspace\.yaml|deno\.jsonc?|Cargo\.toml|rust-toolchain(?:\.toml)?|go\.mod|pyproject\.toml|setup\.py|requirements\.txt|build\.gradle(?:\.kts)?|pom\.xml|Gemfile|composer\.json|mix\.exs|Package\.swift|Dockerfile|flake\.nix)$/i;
const CI =
  /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|\.circleci\/config\.yml|\.cirrus\.yml)$/;
/** Of each kind: how many files, how much of one, how much in all; and the largest read at all. */
const FILES = { most: 10, each: 8_000, all: 30_000, blob: 200_000 } as const;

export interface QuotedFile {
  readonly path: string;
  readonly text: string;
}
interface Entry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly size?: number;
}
const treeAt = (repo: string, at: string) =>
  programs.read<{ readonly tree: ReadonlyArray<Entry>; readonly truncated?: boolean }>(
    `repos/${repo}/git/trees/${at}`,
  );
/** Links are left out, as their text is a path. */
const isRead = (one: Entry) => one.type === "blob" && one.mode !== "120000" && isSha(one.sha);
/** One file of a commit, found folder by folder. */
const fileAt = async (repo: string, commit: string, path: string): Promise<Entry | undefined> => {
  const parts = path.split("/");
  const name = parts.pop();
  let at = commit;
  for (const part of parts) {
    const { tree } = await treeAt(repo, at);
    const folder = tree.find((one) => one.path === part && one.type === "tree");
    if (folder === undefined || !isSha(folder.sha)) return undefined;
    at = folder.sha;
  }
  const file = (await treeAt(repo, at)).tree.find((one) => one.path === name && isRead(one));
  return file && { ...file, path };
};
/** The files of a commit. GitHub leaves some out of a very large one, but none of those `named`. */
const readTree = async (repo: string, commit: string, named: ReadonlyArray<string> = []) => {
  const { tree, truncated } = await treeAt(repo, `${commit}?recursive=1`);
  const files = tree.filter(isRead);
  if (truncated !== true) return files;
  const left = [...new Set(named)].filter((path) => !files.some((one) => one.path === path));
  const found = await Promise.all(left.map((path) => fileAt(repo, commit, path)));
  return [...files, ...found.filter((one) => one !== undefined)];
};
/** A file by the hash GitHub gave it, so no name in the repository is in a path. */
const readBlob = async (repo: string, sha: string) => {
  const blob = await programs.read<{ readonly content: string }>(`repos/${repo}/git/blobs/${sha}`);
  return Buffer.from(blob.content, "base64").toString("utf8");
};
const depth = (path: string) => path.split("/").length;

/** The image file a setup proposes by itself, and the names of others that can be picked. */
export const IMAGE_FILE = "loop/Containerfile";
const IMAGE_FILES =
  /(?:^|\/)(?:[^/]+\.)?(?:Containerfile|Dockerfile)(?:\.(?!md$|[a-z]*ignore$)[^/]+)?$/;
const IMAGES = 20;

/**
 * The image files at the branch's newest commit, the one for this and the one in use first, and
 * whether the one in use is another there.
 */
const readImages = async (repo: string, head: string | null, held: Image | undefined) => {
  if (head === null) return { commit: null, paths: [], changed: false };
  const inUse = held === undefined ? [] : [held.path];
  const files = (await readTree(repo, head, [IMAGE_FILE, ...inUse])).filter(
    ({ path }) => IMAGE_FILES.test(path) && isFile(path),
  );
  const shaIn = (all: typeof files) => all.find(({ path }) => path === held?.path)?.sha;
  const now = shaIn(files);
  return {
    commit: head,
    paths: files
      .map(({ path }) => path)
      .toSorted(
        (a, b) =>
          Number(b === IMAGE_FILE) - Number(a === IMAGE_FILE) ||
          Number(b === held?.path) - Number(a === held?.path) ||
          depth(a) - depth(b) ||
          (a < b ? -1 : 1),
      )
      .slice(0, IMAGES),
    changed:
      held !== undefined &&
      now !== undefined &&
      now !== shaIn(await readTree(repo, held.commit, inUse).catch(() => [])),
  };
};

/** An image file's text at its commit; undefined when that isn't on the branch, or hasn't the file. */
export const readImage = async (repo: string, base: string, { path, commit }: Image) => {
  if (!isSha(commit)) return undefined;
  // `ahead`: the branch has that commit and newer ones.
  const compared = await programs.gh(
    "GET",
    `repos/${repo}/compare/${commit}...${encodeURIComponent(base)}`,
  );
  if (compared.status !== 200) {
    if (programs.refused(compared)) return undefined;
    throw programs.failed(compared);
  }
  const { status } = compared.json as { readonly status: string };
  if (status !== "ahead" && status !== "identical") return undefined;
  const file = (await readTree(repo, commit, [path])).find((one) => one.path === path);
  return file && readBlob(repo, file.sha);
};

/** The README, build files and CI files of a commit, by kind. */
const readKinds = async (
  repo: string,
  head: string,
): Promise<ReadonlyArray<ReadonlyArray<QuotedFile>>> => {
  const tree = await readTree(repo, head);
  const read = async (kind: RegExp) => {
    const found = tree
      .filter((one) => kind.test(one.path) && (one.size ?? 0) <= FILES.blob)
      .toSorted((a, b) => depth(a.path) - depth(b.path))
      .slice(0, FILES.most);
    const texts = await Promise.all(
      found.map(async ({ path, sha }) => ({ path, text: await readBlob(repo, sha) })),
    );
    return texts.filter(({ text }) => !text.includes("\0"));
  };
  return Promise.all([read(TELLING), read(CI)]);
};

/** Those files whole, for rules to look through. */
export const readWhole = async (repo: string, head: string) => (await readKinds(repo, head)).flat();

/** Those files, each cut short, for a model to read as quoted text. */
export const readFiles = async (repo: string, head: string): Promise<ReadonlyArray<QuotedFile>> =>
  (await readKinds(repo, head)).flatMap((texts) => {
    let left: number = FILES.all;
    return texts.flatMap(({ path, text }) => {
      if (left <= 0) return [];
      const short = text.slice(0, Math.min(FILES.each, left)).toWellFormed();
      left -= short.length;
      return [{ path, text: short.length < text.length ? `${short}\n(cut here)` : short }];
    });
  });
