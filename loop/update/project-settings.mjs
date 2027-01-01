// Changes copies of the loop's settings for v3studio-project (README.md): adds a project, and keeps each
// project's own workspace: the standard one it was made from, the Ubuntu packages added or the project's
// own image file, and the one it had before. FOLDER holds the copies, and what changes goes to FOLDER/new.
import * as NodeCrypto from "node:crypto";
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

/** What was saved of a project's own workspace, while its images are still that one's. */
const madeOf = (saved, { repo, images }) => {
  const one = own(saved, repo.toLowerCase());
  return one !== undefined && same(one.images, images) ? one : undefined;
};

/**
 * The standard workspace a project has, without the packages added to it for that project alone. It may be
 * another project's, which may have packages of its own by now. `past` are the ones that led here.
 */
const standardOf = (box, saved, project, past = []) => {
  const made = madeOf(saved, project);
  const images = made?.from ?? project.images;
  if (made === undefined || made.workspace === project.repo) return { name: project.repo, images };
  const named = (box.workspaces ?? []).find(({ name }) => name === made.workspace);
  if (named !== undefined) return { name: named.name, images: named.images };
  const other = box.projects.find(({ repo }) => repo === made.workspace);
  return other === undefined || past.includes(other)
    ? { name: project.repo, images }
    : standardOf(box, saved, other, [...past, project]);
};

/** Every standard workspace once: those the box's settings name, then each project's. */
const workspacesOf = (box, saved) => {
  const found = [];
  const projects = box.projects
    .map((project) => ({ ...standardOf(box, saved, project), repo: project.repo }))
    .filter(({ name, repo }) => name === repo);
  for (const { name, images } of [...(box.workspaces ?? []), ...projects])
    if (!found.some((one) => same(one.images, images))) found.push({ name, images });
  return found;
};
const nameNow = (box, saved, project) => {
  const { name, images } = standardOf(box, saved, project);
  const all = workspacesOf(box, saved);
  return (all.find((one) => one.name === name) ?? all.find((one) => same(one.images, images))).name;
};

/** An image's name for a project, whatever signs its repository's has. */
const imageName = (repo) => {
  const words = repo.slice(0, 60).match(/[a-z0-9]+/g) ?? [];
  const hash = NodeCrypto.createHash("sha256").update(repo).digest("hex").slice(0, 8);
  return `v3studio-project/${[...words, hash].join("-")}`;
};

const PACKAGE = /^[a-z0-9][a-z0-9+.-]{1,99}$/;
const PART = "(?!\\.{1,2}(?:/|$)|-)[A-Za-z0-9._-]+";
const FILE = new RegExp(`^${PART}(?:/${PART})*$`);

/** Whether a workspace is made of more than its standard one. */
const adds = ({ packages, image }) => packages.length > 0 || image !== undefined;

/** An image file as it is kept: where it is, and its text by its digest. */
const imageOf = ({ path, commit, text }) => {
  if (!FILE.test(path) || !/^[0-9a-f]{40}$/.test(commit) || typeof text !== "string")
    throw new Refusal("The image file isn't one in a commit.");
  return { path, commit, sha256: NodeCrypto.createHash("sha256").update(text).digest("hex") };
};

/** What a project's own workspace is to be made of; undefined when it is so already, or needs no build. */
const wantedFor = ({ box, saved }, { repo, workspace, packages = [], image }) => {
  if (!adds({ packages, image })) return undefined;
  if (packages.length > 100 || !packages.every((name) => PACKAGE.test(name)))
    throw new Refusal("The packages to add aren't a list of packages' names.");
  if (packages.length > 0 && image !== undefined)
    throw new Refusal("A workspace has packages added or an image file of its own, not both.");
  const from = workspacesOf(box, saved).find(({ name }) => name === workspace)?.images;
  if (from === undefined) throw new Refusal(`There is no workspace ${workspace} on the server.`);
  const project = box.projects.find((one) => one.repo.toLowerCase() === repo);
  const made = project && madeOf(saved, project);
  const now = {
    repo,
    workspace,
    packages: sorted(new Set(packages)),
    ...(image === undefined ? {} : { image: imageOf(image) }),
    from,
  };
  return made !== undefined &&
    same(made.packages, now.packages) &&
    same(made.image, now.image) &&
    same(made.from, from)
    ? undefined
    : now;
};

/** Every project whose standard workspace is another than the one its own was made from. */
const outdated = ({ box, saved }) =>
  box.projects.flatMap((project) => {
    const repo = project.repo.toLowerCase();
    const last = own(saved, repo);
    if (last === undefined || !adds(last)) return [];
    // Other images than the ones made here were put in by hand: they are its standard ones now.
    const { name, images: from } = standardOf(box, saved, project);
    return same(from, last.from) || same(from, last.not)
      ? []
      : [
          {
            repo,
            workspace: name,
            packages: last.packages,
            ...(last.image === undefined ? {} : { image: last.image }),
            from,
            checkout: project.checkout,
          },
        ];
  });

/** The images built for what was wanted; undefined when one is missing. */
const builtFor = (built, { repo, from }) => {
  const images = Object.entries(from).map(([role, image]) => [
    role,
    built.find((one) => one.image === image && one.name === imageName(repo))?.ref,
  ]);
  return images.every(([, ref]) => ref !== undefined) ? Object.fromEntries(images) : undefined;
};

/** Gives a project other images in copies of the settings, and keeps what it had to go back to. */
const move = (next, project, now) => {
  const { box, saved } = next;
  const { name, images } = standardOf(box, saved, project);
  const { before: _, ...had } = madeOf(saved, project) ?? {
    workspace: name,
    packages: [],
    from: images,
    images,
  };
  saved[project.repo.toLowerCase()] = { ...now, before: had };
  project.images = now.images;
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

const wantedAs = ({ workspace, packages, image, from }, images) => ({
  workspace,
  packages,
  ...(image === undefined ? {} : { image }),
  from,
  images,
});

/** Each file of settings that is another than it was. */
const changedIn = (next, was) =>
  Object.fromEntries(
    Object.keys(was).flatMap((key) =>
      same(next[key], was[key]) ? [] : [[key, `${JSON.stringify(next[key], null, 2)}\n`]],
    ),
  );

/**
 * The settings with the project in them, each only if it changes, for what the warden says the
 * owner agreed to. It only adds: a value that is there and differs is a refusal. But the packages
 * added to its workspace, or its image file, may be others, for which `built` has the images.
 */
const plan = ({
  agreed: { settings, app },
  warden,
  box,
  proxy,
  saved,
  built,
  policy: policyNow,
}) => {
  const { project, repo, name, packages } = settings;
  const next = structuredClone({ warden, box, proxy, saved });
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

  const workspace = workspacesOf(box, saved).find((one) => one.name === settings.workspace);
  if (workspace === undefined)
    throw new Refusal(`There is no workspace ${settings.workspace} on the server.`);
  const wanted = wantedFor({ box, saved }, settings);
  const images = wanted === undefined ? workspace.images : builtFor(built, wanted);
  if (images === undefined) throw new Refusal("The project's workspace isn't built.");
  const folders = { worktrees: settings.worktrees, checkout: settings.checkout, repo };
  const entry = { ...folders, images };
  const known = next.box.projects.find((one) => one.repo.toLowerCase() === repo);
  let changes = false;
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
    if (wanted !== undefined) next.saved[repo] = { ...wantedAs(wanted, images), before: null };
    // Left from when the project was here before.
    else delete next.saved[repo];
  } else {
    const { images: now, ...has } = known;
    if (!same({ ...has, repo }, folders) || nameNow(box, saved, known) !== settings.workspace)
      throw new Refusal(
        `The folders or the workspace of ${repo} are set on the server already, and are others. This only adds, so nothing changed.`,
      );
    // Without a word on packages the project keeps those it has.
    const made = madeOf(saved, known);
    if (wanted !== undefined) move(next, known, wantedAs(wanted, images));
    // Its images were put in by hand since, and stay. The next rebuild mustn't add the old list to them.
    else if (packages?.length === 0 && made === undefined) delete next.saved[repo];
    else if (packages?.length === 0 && adds(made))
      move(next, known, {
        workspace: workspace.name,
        packages: [],
        from: workspace.images,
        images: workspace.images,
      });
    changes = !same(known.images, now);
  }

  if (own(proxy.allowlists, settings.sites) === undefined)
    throw new Refusal(`There is no site list ${settings.sites} on the server.`);
  add(next.proxy.projects, keyOf(proxy.projects, repo), settings.sites, `The site list of ${repo}`);

  const rules = policy(settings);
  if (policyNow !== "" && policyNow !== rules)
    throw new Refusal(`The warden has other rules under the name ${name} already.`);

  const files = changedIn(next, { warden, box, proxy, saved });
  if (policyNow === "") files.policy = rules;
  return {
    files,
    home: own(workspace.images, "dispatcher") === undefined ? null : box.homes === HOMES,
    changes,
    // As the box's settings write it: the launcher looks for the home under that name.
    at: known?.repo ?? repo,
  };
};

/** Every project whose workspace was built again on its new standard one, moved to it. */
const switched = ({ box, saved, built }) => {
  const next = structuredClone({ box, saved });
  const repos = outdated({ box, saved }).flatMap((wanted) => {
    const images = builtFor(built, wanted);
    if (images === undefined) return [];
    const project = next.box.projects.find((one) => one.repo.toLowerCase() === wanted.repo);
    move(next, project, wantedAs(wanted, images));
    return [wanted.repo];
  });
  return { files: changedIn(next, { box, saved }), repos };
};

/** A project moved to the workspace it had before, which then is the one before. */
const back = ({ box, saved }, repo) => {
  const next = structuredClone({ box, saved });
  const project = next.box.projects.find((one) => one.repo.toLowerCase() === repo);
  const made = project && madeOf(saved, project);
  if (made === undefined || made.before === null)
    throw new Refusal(`${repo} has no workspace from before to go back to.`);
  // The standard one it leaves isn't built on again by itself: only a newer one is.
  move(next, project, { ...made.before, not: made.from });
  return { files: changedIn(next, { box, saved }), images: Object.values(project.images) };
};

/** Which of the images built here no project uses, now or to go back to. */
const unused = ({ box, saved }, images) => {
  // What was saved of a project that is gone from the box's settings counts no more.
  const there = new Set(box.projects.map(({ repo }) => repo.toLowerCase()));
  const kept = new Set([
    ...box.projects.flatMap((project) => Object.values(project.images)),
    ...(box.workspaces ?? []).flatMap((one) => Object.values(one.images)),
    ...Object.entries(saved).flatMap(([repo, { images: now, from, before }]) =>
      there.has(repo)
        ? [now, from, before?.images, before?.from].flatMap((all) => Object.values(all ?? {}))
        : [],
    ),
  ]);
  return images.filter((image) => !kept.has(image.split(" ")[0]));
};

/** What a project can pick, and what the ones set up already have. No key, no image, and no path on this server. */
const list = ({ warden, box, proxy, saved, snapshot }) => {
  const workspaces = workspacesOf(box, saved);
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
    // The archive its workspaces' packages come from; without one it can build none. `imageFiles`: it can
    // build one from a project's own image file too.
    ...(snapshot === undefined ? {} : { packages: { snapshot }, imageFiles: true }),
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
      const project = box.projects.find((one) => one.repo.toLowerCase() === repo);
      const image = project && own(saved, repo)?.image;
      return {
        repo,
        // Without a workspace yet, nobody has chosen its packages either.
        ...(project === undefined
          ? { workspace: null }
          : {
              workspace: nameNow(box, saved, project),
              // Also when its images were put in by hand since: the next rebuild adds these to them.
              packages: own(saved, repo)?.packages ?? [],
              ...(image && { image: { path: image.path, commit: image.commit } }),
            }),
        sites: own(proxy.projects, keyOf(proxy.projects, repo)) ?? null,
        checks: checksOf(warden, repo),
      };
    }),
  };
};

const read = (path) => JSON.parse(NodeFS.readFileSync(path, "utf8"));
const lines = (text) => text.split("\n").filter((line) => line !== "");

/** The commands that read files by their paths. */
const READS = {
  /** What a project can pick. SNAPSHOT is left out where no workspace can be built. */
  list: ([warden, box, proxy, saved, snapshot]) => [
    JSON.stringify(
      list({
        warden: read(warden),
        box: read(box),
        proxy: read(proxy),
        saved: read(saved),
        snapshot,
      }),
    ),
  ],
  /** A workspace's standard images. */
  standard: ([box, saved, name]) => {
    const found = workspacesOf(read(box), read(saved)).find((one) => one.name === name);
    if (found === undefined) throw new Refusal("There is no such workspace on the server.");
    return new Set(Object.values(found.images));
  },
  /** The projects `wanted FOLDER all` names images for. */
  outdated: ([box, saved]) =>
    outdated({ box: read(box), saved: read(saved) }).map(({ repo }) => repo),
  /** Of the images on standard input, those no project uses or can go back to. */
  unused: ([box, saved]) =>
    unused({ box: read(box), saved: read(saved) }, lines(NodeFS.readFileSync(0, "utf8"))),
};

const foldersOwn = (folder) => {
  const at = (name) => NodePath.join(folder, name);
  return {
    at,
    now: { box: read(at("box")), saved: read(at("saved")) },
    /** What became of the images wanted: `IMAGE NAME BUILT` a line. */
    built: () =>
      lines(NodeFS.readFileSync(at("built"), "utf8")).map((line) => {
        const [image, name, ref] = line.split(" ");
        return { image, name, ref };
      }),
    write: (files) => {
      for (const [name, text] of Object.entries(files))
        NodeFS.writeFileSync(at(`new/${name}`), text);
    },
  };
};
/** The commands that work in FOLDER. */
const CHANGES = {
  /**
   * The images to build first, `IMAGE NAME` a line, with the packages in FOLDER/packages/NAME: for the
   * setup agreed to, or with `all` for every project whose standard workspace changed. For an image file
   * the line goes on with `COMMIT SHA256 PATH CLONE`.
   */
  wanted: ({ at, now }, word) => {
    const settings = word === "all" ? undefined : read(at("agreed")).settings;
    const one = settings && wantedFor(now, settings);
    const all =
      settings === undefined
        ? outdated(now)
        : one === undefined
          ? []
          : [{ ...one, checkout: settings.checkout }];
    return all.flatMap(({ repo, packages, image: file, from, checkout }) => {
      const name = imageName(repo);
      NodeFS.mkdirSync(NodePath.dirname(at(`packages/${name}`)), { recursive: true });
      NodeFS.writeFileSync(at(`packages/${name}`), `${packages.join("\n")}\n`);
      const how =
        file === undefined ? "" : ` ${file.commit} ${file.sha256} ${file.path} ${checkout}`;
      return [...new Set(Object.values(from))].map((image) => `${image} ${name}${how}`);
    });
  },
  /**
   * The setup agreed to. It says whether the project's dispatcher has a home (null: it can have no
   * dispatcher), whether a project's workspace changes, and the repository as the box's settings write it.
   */
  plan: ({ at, now, built, write }) => {
    const {
      files,
      home,
      changes,
      at: place,
    } = plan({
      ...now,
      agreed: read(at("agreed")),
      warden: read(at("warden")),
      proxy: read(at("proxy")),
      policy: NodeFS.readFileSync(at("policy"), "utf8"),
      built: built(),
    });
    write(files);
    return [`${home} ${changes} ${place}`];
  },
  /** Every project whose workspace was built again, by its repository. */
  switch: ({ now, built, write }) => {
    const { files, repos } = switched({ ...now, built: built() });
    write(files);
    return repos;
  },
  /** A project's workspace from before, by its images. */
  back: ({ now, write }, repo) => {
    const { files, images } = back(now, repo);
    write(files);
    return new Set(images);
  },
};

const main = ([command, ...words]) => {
  const reads = own(READS, command);
  const said = reads ? reads(words) : CHANGES[command](foldersOwn(words[0]), words[1]);
  for (const line of said) console.log(line);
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
