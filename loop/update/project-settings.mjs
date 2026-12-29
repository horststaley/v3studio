// Adds a project to copies of the warden's, the launcher's and the proxy's settings (README.md).
// `plan FOLDER` reads them there, writes what changes to FOLDER/new and prints whether its dispatcher
// has a home (null: it can have no dispatcher), then the repository as the box's settings write it.
// `list WARDEN BOX PROXY` prints what a project can pick.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

/** Where `loop/boxes/home.sh` makes the dispatchers' homes. */
const HOMES = "/var/lib/loop-homes";

/** A reason the owner reads. Nothing is changed. */
class Refusal extends Error {}

const same = (a, b) => NodeUtil.isDeepStrictEqual(a, b);
const sorted = (texts) => [...texts].toSorted();
const own = (record, key) => (Object.hasOwn(record ?? {}, key) ? record[key] : undefined);
/** The key a record has for a GitHub name, whose letters' case says nothing; else the name. */
const keyOf = (record, name) =>
  Object.keys(record).find((key) => key.toLowerCase() === name.toLowerCase()) ?? name;

/** The checks the gate wants of a repository; null for none, also when it is there without any. */
const checksOf = (warden, repo) => {
  const checks = own(warden.gate?.repos, repo)?.required_checks ?? [];
  return checks.length === 0 ? null : checks;
};

/** A folder's own path, however it was written; of one that isn't there yet, by the ones above it. */
const realPath = (path) => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    const up = NodePath.dirname(path);
    return up === path ? path : NodePath.join(realPath(up), NodePath.basename(path));
  }
};
/** Whether a folder is the other, or lies in it. */
const within = (folder, other) =>
  NodePath.join(realPath(folder), "/").startsWith(NodePath.join(realPath(other), "/"));
const overlap = (a, b) => within(a, b) || within(b, a);

/** Every workspace once: those the box's settings name, then each project's images. */
const workspacesOf = (box) => {
  const found = [];
  const projects = box.projects.map(({ repo, images }) => ({ name: repo, images }));
  for (const { name, images } of [...(box.workspaces ?? []), ...projects])
    if (!found.some((one) => same(one.images, images))) found.push({ name, images });
  return found;
};

/** The warden's permits for one project: its agents' tokens, branches and PRs, never its base. */
const policy = ({ name, repo, base }) => `// Written by v3studio-project for ${name}.
@reason("sessions work in ${repo}")
permit (
  principal,
  action == Loop::Action::"credentials",
  resource == Loop::Repo::"${repo}"
);

@reason("agents push their branches")
permit (
  principal,
  action == Loop::Action::"push",
  resource in Loop::Repo::"${repo}"
);

@reason("agents open and discuss PRs")
permit (
  principal,
  action in [Loop::Action::"open_pr", Loop::Action::"comment"],
  resource in Loop::Repo::"${repo}"
);

@reason("${base} is the owner's")
forbid (
  principal,
  action == Loop::Action::"push",
  resource in Loop::Repo::"${repo}"
)
when { resource == Loop::Branch::"${base}" };
`;

/**
 * The settings with the project in them, each only if it changes, for what the warden says the
 * owner agreed to. It only adds: a value that is there and differs is a refusal.
 */
const plan = ({ agreed: { settings, app }, warden, box, proxy, policy: policyNow }) => {
  const { project, repo, name } = settings;
  const next = structuredClone({ warden, box, proxy });
  const add = (record, key, value, what) => {
    const now = own(record, key);
    if (now === undefined) record[key] = value;
    else if (!same(now, value))
      throw new Refusal(
        `${what} is set on the server already, and to something else. This only adds, so nothing changed.`,
      );
  };

  if (warden.gate === undefined) throw new Refusal("The warden's settings have no gate.");
  const owner = repo.split("/")[0];
  add(
    next.warden.github.installations,
    keyOf(warden.github.installations, owner),
    app.installation,
    `The App's installation for ${owner}`,
  );
  const checks = sorted(settings.checks);
  const gate = checksOf(warden, repo);
  if (gate === null) next.warden.gate.repos[repo] = { required_checks: checks };
  else if (!same(sorted(gate), checks))
    throw new Refusal(
      `The checks of ${repo} are set on the server already, and are others. This only adds, so nothing changed.`,
    );
  next.warden.daily_floors ??= {};
  add(
    next.warden.daily_floors,
    project,
    settings.dailyUsdMicros,
    `The daily limit of project ${project}`,
  );
  const changing = warden.builders_change_ci ?? [];
  if (settings.buildersChangeChecks && !changing.includes(project))
    next.warden.builders_change_ci = [...changing, project];
  if (!settings.buildersChangeChecks && changing.includes(project))
    throw new Refusal(
      `The builders of project ${project} may change the checks already. This only adds, so nothing changed.`,
    );

  const workspace = workspacesOf(box).find((one) => one.name === settings.workspace);
  if (workspace === undefined)
    throw new Refusal(`There is no workspace ${settings.workspace} on the server.`);
  const entry = {
    worktrees: settings.worktrees,
    checkout: settings.checkout,
    repo,
    images: workspace.images,
  };
  const known = box.projects.find((one) => one.repo.toLowerCase() === repo);
  if (known === undefined) {
    // The launcher finds a project by its worktrees' folder, so none may reach into another's.
    if (within(entry.checkout, entry.worktrees))
      throw new Refusal("The project's folder lies in the folder of its own worktrees.");
    const taken = box.projects.find((one) =>
      [one.worktrees, one.checkout].some((theirs) =>
        [entry.worktrees, entry.checkout].some((ours) => overlap(theirs, ours)),
      ),
    );
    if (taken !== undefined)
      throw new Refusal(
        `One of the project's folders is a folder of ${taken.repo} on the server, or lies in one, or holds one.`,
      );
    next.box.projects.push(entry);
  } else if (!same({ ...known, repo }, entry))
    throw new Refusal(
      `The folders or the workspace of ${repo} are set on the server already, and are others. This only adds, so nothing changed.`,
    );

  if (own(proxy.allowlists, settings.sites) === undefined)
    throw new Refusal(`There is no site list ${settings.sites} on the server.`);
  add(next.proxy.projects, keyOf(proxy.projects, repo), settings.sites, `The site list of ${repo}`);

  const wanted = policy(settings);
  if (policyNow !== "" && policyNow !== wanted)
    throw new Refusal(`The warden has other rules under the name ${name} already.`);

  const files = {};
  for (const key of ["warden", "box", "proxy"])
    if (!same(next[key], { warden, box, proxy }[key]))
      files[key] = `${JSON.stringify(next[key], null, 2)}\n`;
  if (policyNow === "") files.policy = wanted;
  return {
    files,
    home: own(workspace.images, "dispatcher") === undefined ? null : box.homes === HOMES,
    // As the box's settings write it: the launcher looks for the home under that name.
    at: known?.repo ?? repo,
  };
};

/** What a project can pick, and what the ones set up already have. No path, key or image. */
const list = ({ warden, box, proxy }) => {
  const workspaces = workspacesOf(box);
  const reach = (allowlist) => [
    ...new Set(
      (allowlist.routes ?? []).flatMap((route) => {
        const upstream = own(proxy.routes, route)?.upstream;
        return upstream === undefined ? [] : [new URL(upstream).host];
      }),
    ),
  ];
  return {
    workspaces: workspaces.map(({ name, images }) => ({
      name,
      roles: sorted(Object.keys(images)),
    })),
    sites: Object.entries(proxy.allowlists).map(([name, allowlist]) => ({
      name,
      opens: reach(allowlist),
    })),
    homes: box.homes === HOMES,
    installations: Object.fromEntries(
      Object.entries(warden.github.installations).map(([account, id]) => [
        account.toLowerCase(),
        id,
      ]),
    ),
    fewestReviewers: warden.gate?.reviewers?.length ?? warden.gate?.reviewers ?? null,
    confirmed: (warden.gate?.confirmed_sessions ?? []).length > 0,
    dailyUsdMicros: warden.daily_floors ?? {},
    buildersChangeChecks: warden.builders_change_ci ?? [],
    // Each that any of the files has: one set up by hand may not be in all of them yet.
    projects: [
      ...new Set(
        [
          ...box.projects.map(({ repo }) => repo),
          ...Object.keys(warden.gate?.repos ?? {}),
          ...Object.keys(proxy.projects),
        ].map((repo) => repo.toLowerCase()),
      ),
    ].map((repo) => {
      const images = box.projects.find((one) => one.repo.toLowerCase() === repo)?.images;
      return {
        repo,
        workspace: workspaces.find((one) => same(one.images, images))?.name ?? null,
        sites: own(proxy.projects, keyOf(proxy.projects, repo)) ?? null,
        checks: checksOf(warden, repo),
      };
    }),
  };
};

const read = (path) => JSON.parse(NodeFS.readFileSync(path, "utf8"));

const main = ([command, ...paths]) => {
  if (command === "list" && paths.length === 3) {
    const [warden, box, proxy] = paths.map(read);
    console.log(JSON.stringify(list({ warden, box, proxy })));
    return;
  }
  if (command !== "plan" || paths.length !== 1) throw new Error("plan FOLDER, or list 3 FILES");
  const at = (name) => NodePath.join(paths[0], name);
  const {
    files,
    home,
    at: place,
  } = plan({
    agreed: read(at("agreed")),
    warden: read(at("warden")),
    box: read(at("box")),
    proxy: read(at("proxy")),
    policy: NodeFS.readFileSync(at("policy"), "utf8"),
  });
  for (const [name, text] of Object.entries(files)) NodeFS.writeFileSync(at(`new/${name}`), text);
  console.log(`${home} ${place}`);
};

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // A parser's words quote the file, which may hold a value pasted in the wrong place.
    console.error(
      error instanceof Refusal ? error.message : "The settings on the server can't be read.",
    );
    process.exitCode = 1;
  }
}
