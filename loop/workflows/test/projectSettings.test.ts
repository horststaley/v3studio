import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import cards from "../../warden/tests/project-cards.json" with { type: "json" };

// `v3studio-project` runs this program as root, on copies of the server's settings.
const PROGRAM = NodePath.resolve(import.meta.dirname, "../../update/project-settings.mjs");

const image = (digit: string) => `localhost/box@sha256:${digit.repeat(64)}`;
const server = () => ({
  warden: {
    callers: [1001],
    github: { client_id: "x", installations: { Example: 7 }, private_key: "/k" },
    studio: { url: "http://127.0.0.1:3773", token: "/t" },
    daily_floors: { "other-id": 20_000_000 } as Record<string, number>,
    builders_change_ci: ["other-id"],
    gate: {
      confirmed_sessions: ["phone"],
      reviewers: 2,
      repos: { "example/other": { required_checks: ["Check"] } } as Record<string, object>,
    },
  } as Record<string, any>,
  box: {
    homes: "/var/lib/loop-homes",
    projects: [
      {
        worktrees: "/home/demo/.t3/worktrees/other",
        checkout: "/home/demo/other",
        repo: "example/other",
        images: { builder: image("1"), reviewer: image("2") },
      },
    ],
    workspaces: [{ name: "node", images: { builder: image("3"), dispatcher: image("4") } }],
  } as Record<string, any>,
  proxy: {
    projects: { "example/other": "default" } as Record<string, string>,
    routes: { npm: { upstream: "https://registry.npmjs.org" } },
    allowlists: { default: { routes: ["npm"], studio_mcp: "http://127.0.0.1:3773/mcp" } },
  } as Record<string, any>,
  policy: "",
  saved: {} as Record<string, any>,
  built: "",
});
type Server = ReturnType<typeof server>;
const agreed = (change: object = {}) => ({
  settings: { ...cards.settings, ...change },
  app: { id: 1, slug: "loop-app", installation: 7, lacks: [] },
});

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true });
});
const folderOf = (on: Server, said: object) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "project-settings-"));
  folders.push(folder);
  NodeFS.mkdirSync(NodePath.join(folder, "new"));
  for (const [name, value] of Object.entries({ ...on, agreed: said }))
    NodeFS.writeFileSync(
      NodePath.join(folder, name),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  return folder;
};
const run = (...args: Array<string>) => {
  const { status, stdout, stderr } = NodeChildProcess.spawnSync(
    process.execPath,
    [PROGRAM, ...args],
    { encoding: "utf8" },
  );
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
};
/** What `plan` says, and the files it would put in. */
const plan = (on: Server, said: object = agreed()) => {
  const folder = folderOf(on, said);
  const files = NodePath.join(folder, "new");
  return {
    ...run("plan", folder),
    files: Object.fromEntries(
      NodeFS.readdirSync(files).map((name) => {
        const text = NodeFS.readFileSync(NodePath.join(files, name), "utf8");
        return [name, name === "policy" ? text : JSON.parse(text)];
      }),
    ),
  };
};

describe("the server's settings with a project added", () => {
  it("adds the project's own entries and leaves every other value as it was", () => {
    const { settings } = cards;
    const before = server();
    const { status, stdout, files } = plan(before);
    expect({ status, stdout }).toEqual({ status: 0, stdout: "true false example/engine" });
    const { [settings.project]: floor, ...floors } = files.warden.daily_floors;
    const { [settings.repo]: gate, ...repos } = files.warden.gate.repos;
    expect({ floor, gate }).toEqual({
      floor: 20_000_000,
      gate: { required_checks: ["Lint", "Test"] },
    });
    expect({
      ...files.warden,
      daily_floors: floors,
      gate: { ...files.warden.gate, repos },
    }).toEqual(before.warden);
    expect(files.box.projects.at(-1)).toEqual({
      worktrees: settings.worktrees,
      checkout: settings.checkout,
      repo: settings.repo,
      images: before.box.workspaces[0].images,
    });
    expect({ ...files.box, projects: files.box.projects.slice(0, -1) }).toEqual(before.box);
    const { [settings.repo]: sites, ...others } = files.proxy.projects;
    expect(sites).toBe("default");
    expect({ ...files.proxy, projects: others }).toEqual(before.proxy);
    for (const line of files.policy.split("\n").filter((text: string) => text.includes("Repo::")))
      expect(line).toContain('Loop::Repo::"example/engine"');
  });

  it("changes nothing when all of it is there", () => {
    const { files } = plan(server());
    expect(plan({ ...server(), ...files } as Server)).toMatchObject({ status: 0, files: {} });
  });

  it("knows a repository and an account written with capitals", () => {
    const on = server();
    const { files } = plan(on);
    const { [cards.settings.repo]: sites, ...projects } = files.proxy.projects;
    on.proxy = { ...files.proxy, projects: { ...projects, "Example/Engine": sites } };
    expect(plan(on).files).not.toHaveProperty("proxy");
    on.proxy.projects["Example/Engine"] = "wide";
    expect(plan(on)).toMatchObject({ status: 1, files: {} });
  });

  it("adds an account, the builders' right to change checks, and no home without a dispatcher", () => {
    const on = server();
    on.warden.github.installations = { someone: 3 };
    on.warden.builders_change_ci = undefined;
    const done = plan(on, agreed({ buildersChangeChecks: true, workspace: "example/other" }));
    expect(done).toMatchObject({ status: 0, stdout: "null false example/engine" });
    expect(done.files.warden.github.installations).toEqual({ someone: 3, example: 7 });
    expect(done.files.warden.builders_change_ci).toEqual([cards.settings.project]);
    expect(done.files.box.projects.at(-1).images).toEqual(on.box.projects[0].images);
    delete on.box.homes;
    expect(plan(on).stdout).toBe("false false example/engine");
  });

  const { project, repo, checkout, worktrees } = cards.settings;
  it.each<[string, string, (on: Server) => void, object?]>([
    ["another limit", "daily limit", (on) => (on.warden.daily_floors[project] = 1)],
    [
      "other checks",
      "checks of example/engine",
      (on) => (on.warden.gate.repos[repo] = { required_checks: ["Lint"] }),
    ],
    [
      "builders that may change the checks",
      "may change the checks",
      (on) => on.warden.builders_change_ci.push(project),
    ],
    [
      "another installation",
      "installation for example",
      (on) => (on.warden.github.installations.Example = 8),
    ],
    [
      "other folders",
      "folders or the workspace",
      (on) =>
        on.box.projects.push({
          repo,
          checkout,
          worktrees: "/x",
          images: on.box.workspaces[0].images,
        }),
    ],
    [
      "another project in its folder",
      "folder of example/other",
      (on) => (on.box.projects[0].worktrees = worktrees),
    ],
    [
      "another project's worktrees in its folder",
      "folder of example/other",
      (on) => (on.box.projects[0].worktrees = `${checkout}/w`),
    ],
    [
      "its worktrees in another project's folder",
      "folder of example/other",
      (on) => (on.box.projects[0].checkout = NodePath.dirname(worktrees)),
    ],
    [
      "its worktrees in another project's folder, written with two slashes",
      "folder of example/other",
      (on) => (on.box.projects[0].checkout = NodePath.dirname(worktrees).replace("/", "//")),
    ],
    [
      "its folder in that of its worktrees",
      "folder of its own worktrees",
      () => {},
      { checkout: `${worktrees}/engine` },
    ],
    ["another site list", "site list of", (on) => (on.proxy.projects[repo] = "wide")],
    [
      "other rules of its name",
      "other rules",
      (on) => (on.policy = "permit (principal, action, resource);"),
    ],
    ["no gate", "no gate", (on) => delete on.warden.gate],
    ["no such workspace", "no workspace", () => {}, { workspace: "constructor" }],
    ["no such site list", "no site list", () => {}, { sites: "constructor" }],
  ])("refuses, and changes nothing, over %s", (_, why, change, choices) => {
    const on = server();
    change(on);
    const { status, stderr, files } = plan(on, agreed(choices));
    expect(status).toBe(1);
    expect(stderr).toContain(why);
    expect(files).toEqual({});
  });

  it("refuses a folder that a link leads into another project's", () => {
    const on = server();
    const folder = NodeFS.realpathSync(folderOf(on, agreed()));
    NodeFS.mkdirSync(NodePath.join(folder, "theirs"));
    NodeFS.symlinkSync(NodePath.join(folder, "theirs"), NodePath.join(folder, "link"));
    on.box.projects[0].checkout = NodePath.join(folder, "theirs");
    // The last folder isn't there yet.
    const { status, stderr } = plan(on, agreed({ worktrees: NodePath.join(folder, "link/w/new") }));
    expect(status).toBe(1);
    expect(stderr).toContain("folder of example/other");
  });

  it("names the home as the box's settings write the repository", () => {
    const on = server();
    const [{ images }] = on.box.workspaces;
    on.box.projects.push({ repo: "Example/Engine", checkout, worktrees, images });
    const { stdout, files } = plan(on);
    expect(stdout).toBe("true false Example/Engine");
    expect(files).not.toHaveProperty("box");
  });

  it("never quotes settings it can't read", () => {
    const folder = folderOf(server(), agreed());
    NodeFS.writeFileSync(NodePath.join(folder, "warden"), "{ghs_made_up_value");
    expect(run("plan", folder)).toEqual({
      status: 1,
      stdout: "",
      stderr: "The settings on the server can't be read.",
    });
  });

  it("lists a workspace once, so that a project's own is the one that was picked", () => {
    const on = server();
    on.box.workspaces.push({ ...on.box.workspaces[0], name: "twin" });
    on.box.projects[0].images = on.box.workspaces[0].images;
    const folder = folderOf(on, agreed());
    const paths = ["warden", "box", "proxy", "saved"].map((name) => NodePath.join(folder, name));
    expect(JSON.parse(run("list", ...paths).stdout)).toMatchObject({
      workspaces: [{ name: "node" }],
      projects: [{ workspace: "node" }],
    });
  });

  it("takes a repository without checks for one that has none yet, and adds them", () => {
    for (const entry of [{}, { required_checks: [] }]) {
      const on = server();
      on.warden.gate.repos[repo] = entry;
      expect(plan(on).files.warden.gate.repos[repo]).toEqual({ required_checks: ["Lint", "Test"] });
    }
  });

  it("lists also a project that not all of the files have yet", () => {
    const on = server();
    on.warden.gate.repos["example/half"] = { required_checks: ["Old"] };
    on.warden.gate.repos["example/none"] = {};
    on.proxy.projects["Example/Half"] = "default";
    const folder = folderOf(on, agreed());
    const paths = ["warden", "box", "proxy", "saved"].map((name) => NodePath.join(folder, name));
    expect(JSON.parse(run("list", ...paths).stdout).projects.slice(1)).toEqual([
      { repo: "example/half", workspace: null, sites: "default", checks: ["Old"] },
      { repo: "example/none", workspace: null, sites: null, checks: null },
    ]);
  });

  it("lists what a project can pick, and no path, key or image", () => {
    const folder = folderOf(server(), agreed());
    const { stdout } = run(
      "list",
      ...["warden", "box", "proxy", "saved"].map((name) => NodePath.join(folder, name)),
    );
    expect(JSON.parse(stdout)).toEqual({
      workspaces: [
        { name: "node", roles: ["builder", "dispatcher"] },
        { name: "example/other", roles: ["builder", "reviewer"] },
      ],
      sites: [{ name: "default", opens: ["registry.npmjs.org"] }],
      homes: true,
      installations: { example: 7 },
      fewestReviewers: 2,
      confirmed: true,
      dailyUsdMicros: { "other-id": 20_000_000 },
      buildersChangeChecks: ["other-id"],
      projects: [
        {
          repo: "example/other",
          workspace: "example/other",
          packages: [],
          sites: "default",
          checks: ["Check"],
        },
      ],
    });
  });
});

describe("a project's own workspace", () => {
  const { repo } = cards.settings;
  /** What a command does in a folder of these settings, and the settings after it. */
  const change = (on: Server, words: ReadonlyArray<string>, said: object = agreed()) => {
    const folder = folderOf(on, said);
    const [command, ...rest] = words as [string, ...Array<string>];
    const done = run(command, folder, ...rest);
    const at = (name: string) => NodePath.join(folder, "new", name);
    const next = (name: "box" | "saved") =>
      NodeFS.existsSync(at(name)) ? JSON.parse(NodeFS.readFileSync(at(name), "utf8")) : on[name];
    return {
      ...done,
      folder,
      changed: NodeFS.readdirSync(NodePath.join(folder, "new")).toSorted(),
      now: { ...on, box: next("box"), saved: next("saved") } as Server,
    };
  };
  /** Builds all a command wants, as `v3studio-project` does: an image is named by a digit. */
  const build = (on: Server, digit: string, words = ["wanted"], said?: object): Server => {
    const { stdout, folder } = change(on, words, said);
    const lines = stdout.split("\n").filter((line) => line !== "");
    const built = lines.map((line) => {
      const [from, name, file] = line.split(" ") as [string, string, string?];
      if (file === undefined) {
        const list = NodePath.join(folder, "packages", name);
        expect(NodeFS.readFileSync(list, "utf8")).toMatch(/^(?:[a-z0-9.+-]+\n)+$/);
      }
      return `${from} ${name} localhost/${name}@sha256:${digit.repeat(64)}\n`;
    });
    return { ...on, built: built.join("") };
  };
  const setUp = (
    on: Server,
    digit: string,
    packages: ReadonlyArray<string> | undefined,
    more: object = {},
  ) => {
    const said = agreed({ packages, ...more });
    const done = change(build(on, digit, undefined, said), ["plan"], said);
    expect(done).toMatchObject({ status: 0 });
    return done;
  };
  const imagesOf = (on: Server, name = repo) =>
    on.box.projects.find((one: { repo: string }) => one.repo === name).images;
  const digits = (on: Server, name?: string) =>
    Object.values<string>(imagesOf(on, name)).map((image) => image.at(-1));
  const listed = (on: Server) => {
    const folder = folderOf(on, agreed());
    const files = ["warden", "box", "proxy", "saved"].map((name) => NodePath.join(folder, name));
    return JSON.parse(run("list", ...files, "20261220T000000Z").stdout);
  };

  it("is built for each of its standard one's images, and goes to that project alone", () => {
    const said = agreed({ packages: ["xvfb", "g++"] });
    const { stdout, folder } = change(server(), ["wanted"], said);
    const lines = stdout.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^localhost\/box@sha256:3{64} v3studio-project\/example-engine-[0-9a-f]{8}$/,
    );
    const list = NodePath.join(folder, "packages", lines[0]!.split(" ")[1]!);
    expect(NodeFS.readFileSync(list, "utf8")).toBe("g++\nxvfb\n");

    const { now, stdout: says, changed } = setUp(server(), "8", ["xvfb", "g++"]);
    expect(says).toBe("true false example/engine");
    expect(changed).toEqual(["box", "policy", "proxy", "saved", "warden"]);
    expect(digits(now)).toEqual(["8", "8"]);
    expect(imagesOf(now, "example/other")).toEqual(imagesOf(server(), "example/other"));
    expect(now.box.workspaces).toEqual(server().box.workspaces);
    const { workspaces, projects, packages } = listed(now);
    expect(packages).toEqual({ snapshot: "20261220T000000Z" });
    // Nobody else can pick it.
    expect(workspaces.map(({ name }: { name: string }) => name)).toEqual(["node", "example/other"]);
    expect(projects.at(-1)).toMatchObject({ workspace: "node", packages: ["g++", "xvfb"] });
  });

  it("isn't put in unless each of its images was built", () => {
    const said = agreed({ packages: ["xvfb"] });
    const whole = build(server(), "8", undefined, said);
    for (const built of ["", `${whole.built.split("\n")[0]}\n`]) {
      const done = change({ ...whole, built }, ["plan"], said);
      expect(done).toMatchObject({ status: 1, changed: [] });
      expect(done.stderr).toContain("isn't built");
    }
  });

  it.each(["-y", "a b", "a\nb", "a;b", "$(id)", "a/b", "a=1", "A", "a", "", "a".repeat(101)])(
    "takes %j for no package's name",
    (name) => {
      const { status, stderr, folder } = change(
        server(),
        ["wanted"],
        agreed({ packages: ["xvfb", name] }),
      );
      expect({ status, stderr }).toEqual({
        status: 1,
        stderr: "The packages to add aren't a list of packages' names.",
      });
      expect(NodeFS.existsSync(NodePath.join(folder, "packages"))).toBe(false);
    },
  );

  it("changes later, keeps its packages when nothing is said of them, and goes back", () => {
    const first = setUp(server(), "7", ["xvfb"]).now;
    // The other settings are there from the first time on.
    const { files } = plan(first, agreed({ packages: ["xvfb"] }));
    const set = { ...first, ...files, box: first.box, saved: first.saved } as Server;
    expect(change(set, ["wanted"], agreed({ packages: ["xvfb"] })).stdout).toBe("");
    expect(setUp(set, "x", undefined)).toMatchObject({
      stdout: "true false example/engine",
      changed: [],
    });

    const second = setUp(set, "8", ["g++", "xvfb"]);
    expect(second).toMatchObject({ stdout: "true true example/engine", changed: ["box", "saved"] });
    expect(digits(second.now)).toEqual(["8", "8"]);

    const old = change(second.now, ["back", repo]);
    expect(old).toMatchObject({ status: 0, changed: ["box", "saved"] });
    expect(old.stdout).toMatch(/@sha256:7{64}$/);
    expect(digits(old.now)).toEqual(["7", "7"]);
    expect(listed(old.now).projects.at(-1).packages).toEqual(["xvfb"]);
    expect(digits(change(old.now, ["back", repo]).now)).toEqual(["8", "8"]);

    const none = setUp(second.now, "x", []);
    expect(none.stdout).toBe("true true example/engine");
    expect(digits(none.now)).toEqual(["3", "4"]);
    expect(listed(none.now).projects.at(-1)).toMatchObject({ workspace: "node", packages: [] });
    expect(digits(change(none.now, ["back", repo]).now)).toEqual(["8", "8"]);
  });

  describe("from its own image file", () => {
    const text = "FROM $BASE\nRUN true\n";
    const file = (commit: string, change: object = {}) => ({
      image: { path: "loop/Containerfile", commit: commit.repeat(40), text, ...change },
    });
    const sha256 = NodeCrypto.createHash("sha256").update(text).digest("hex");
    const at = (on: Server) => listed(on).projects.at(-1);
    const words = (commit: string) =>
      `${commit.repeat(40)} ${sha256} loop/Containerfile ${cards.settings.checkout}`;

    it("is built from the commit agreed to, and from no later one without another Yes", () => {
      const said = agreed(file("a"));
      const { stdout } = change(server(), ["wanted"], said);
      const [builder, dispatcher] = stdout.split("\n");
      expect(builder).toMatch(/^localhost\/box@sha256:3{64} v3studio-project\/example-engine-/);
      expect(builder!.endsWith(` ${words("a")}`)).toBe(true);
      expect(dispatcher).toMatch(/^localhost\/box@sha256:4{64} /);

      const first = setUp(server(), "7", undefined, file("a")).now;
      expect(digits(first)).toEqual(["7", "7"]);
      expect(at(first)).toMatchObject({
        workspace: "node",
        packages: [],
        image: { path: "loop/Containerfile", commit: "a".repeat(40) },
      });
      // Its text is only the Yes's.
      expect(JSON.stringify([first.saved, listed(first)])).not.toContain("RUN");
      expect(change(first, ["wanted"], said).stdout).toBe("");

      const newer = structuredClone(first);
      newer.box.workspaces[0].images.builder = image("5");
      const again = change(newer, ["wanted", "all"]).stdout.split("\n");
      expect(again.map((line) => line.split(" ").slice(2).join(" "))).toEqual([
        words("a"),
        words("a"),
      ]);
      const switched = change(build(newer, "8", ["wanted", "all"]), ["switch"]);
      expect(switched.stdout).toBe(repo);
      expect(at(switched.now)).toMatchObject({ image: { commit: "a".repeat(40) } });

      const second = setUp(switched.now, "9", undefined, file("b")).now;
      expect(digits(second)).toEqual(["9", "9"]);
      const back = change(second, ["back", repo]).now;
      expect(digits(back)).toEqual(["8", "8"]);
      expect(at(back)).toMatchObject({ image: { commit: "a".repeat(40) } });
    });

    it("stays when nothing is said of it, and goes when there are packages or none", () => {
      const first = setUp(server(), "7", undefined, file("a")).now;
      const same = setUp(first, "x", undefined).now;
      expect(digits(same)).toEqual(["7", "7"]);
      expect(at(same)).toHaveProperty("image");

      const listOnly = setUp(first, "8", ["xvfb"]).now;
      expect(digits(listOnly)).toEqual(["8", "8"]);
      expect(at(listOnly)).toMatchObject({ packages: ["xvfb"] });
      expect(at(listOnly)).not.toHaveProperty("image");
      const back = setUp(listOnly, "9", undefined, file("a")).now;
      expect(at(back)).toMatchObject({ packages: [], image: { commit: "a".repeat(40) } });

      const none = setUp(first, "x", []).now;
      expect(digits(none)).toEqual(["3", "4"]);
      expect(at(none)).not.toHaveProperty("image");
      expect(change(none, ["wanted", "all"]).stdout).toBe("");
    });

    it("isn't put in unless it was built for every role", () => {
      const said = agreed(file("a"));
      const whole = build(server(), "8", undefined, said);
      const done = change({ ...whole, built: whole.built.split("\n")[0]! }, ["plan"], said);
      expect(done).toMatchObject({ status: 1, changed: [] });
      expect(done.stderr).toContain("isn't built");
    });

    it.each<[string, object]>([
      ["an option for its path", file("a", { path: "-f" })],
      ["a path that leads out", file("a", { path: "loop/../../x" })],
      ["a path of two words", file("a", { path: "a b" })],
      ["a branch for its commit", file("a", { commit: "main" })],
      ["packages beside it", { ...file("a"), packages: ["xvfb"] }],
    ])("isn't built with %s", (_, said) => {
      expect(change(server(), ["wanted"], agreed(said))).toMatchObject({ status: 1, stdout: "" });
    });
  });

  it("has nothing to go back to at first, or for a project without one", () => {
    const { now } = setUp(server(), "7", ["xvfb"]);
    for (const name of [repo, "example/other", "example/none", "constructor"]) {
      const done = change(now, ["back", name]);
      expect(done).toMatchObject({ status: 1, changed: [] });
      expect(done.stderr).toContain("no workspace from before");
    }
  });

  it("is built again from its list when the standard one changed, and only then", () => {
    const made = setUp(server(), "7", ["xvfb"]).now;
    expect(change(made, ["wanted", "all"]).stdout).toBe("");
    const newer = structuredClone(made);
    newer.box.workspaces[0].images.builder = image("5");
    const again = change(build(newer, "8", ["wanted", "all"]), ["switch"]);
    expect(again).toMatchObject({ status: 0, stdout: repo, changed: ["box", "saved"] });
    expect(digits(again.now)).toEqual(["8", "8"]);
    expect(change(again.now, ["wanted", "all"]).stdout).toBe("");
    // One that couldn't be built stays.
    expect(change({ ...newer, built: "" }, ["switch"])).toMatchObject({ stdout: "", changed: [] });

    // Gone back, it stays there until there is a newer standard one.
    const old = change(again.now, ["back", repo]).now;
    expect(digits(old)).toEqual(["7", "7"]);
    expect(change(old, ["wanted", "all"]).stdout).toBe("");
    old.box.workspaces[0].images.builder = image("6");
    expect(change(old, ["wanted", "all"]).stdout.split("\n")).toHaveLength(2);
  });

  it("is made anew on images the owner put in by hand, which are its standard ones then", () => {
    const on = server();
    on.box.workspaces = [];
    const said = { workspace: "example/other", packages: ["xvfb"], repo: "example/other" };
    const other = agreed({
      ...said,
      checks: ["Check"],
      worktrees: "/home/demo/.t3/worktrees/other",
      checkout: "/home/demo/other",
    });
    const { now } = change(build(on, "7", undefined, other), ["plan"], other);
    expect(digits(now, "example/other")).toEqual(["7", "7"]);
    expect(change(now, ["wanted", "all"]).stdout).toBe("");
    now.box.projects[0].images = { builder: image("a"), reviewer: image("b") };
    const again = change(build(now, "9", ["wanted", "all"]), ["switch"]);
    expect(again.stdout).toBe("example/other");
    expect(digits(again.now, "example/other")).toEqual(["9", "9"]);
    expect(listed(again.now).projects[0]).toMatchObject({
      workspace: "example/other",
      packages: ["xvfb"],
    });
  });

  it("forgets a list that was taken off, also when its images were put in by hand since", () => {
    const { now } = setUp(server(), "7", ["xvfb"]);
    const byHand = { builder: image("a"), reviewer: image("b") };
    now.box.projects.find((one: { repo: string }) => one.repo === repo).images = byHand;
    const outdated = (on: Server) => change(on, ["wanted", "all"]).stdout;
    expect(outdated(now)).not.toBe("");
    // Until then it keeps the list, and the same choices again build it on those images.
    expect(listed(now).projects.at(-1)).toMatchObject({ workspace: repo, packages: ["xvfb"] });
    const kept = agreed({ workspace: repo, packages: ["xvfb"] });
    const again = change(build(now, "8", undefined, kept), ["plan"], kept).now;
    expect(digits(again)).toEqual(["8", "8"]);
    expect(listed(again).projects.at(-1)).toMatchObject({ workspace: repo, packages: ["xvfb"] });
    const none = agreed({ workspace: repo, packages: [] });
    const off = change(now, ["plan"], none);
    expect(off.status).toBe(0);
    expect(imagesOf(off.now)).toEqual(byHand);
    expect(listed(off.now).projects.at(-1)).toMatchObject({ workspace: repo, packages: [] });
    expect(outdated(off.now)).toBe("");

    // So is one left from when the project was on the server before, with another standard workspace.
    const gone = structuredClone(now);
    gone.box.projects = gone.box.projects.filter((one: { repo: string }) => one.repo !== repo);
    gone.box.workspaces[0].images = { ...gone.box.workspaces[0].images, builder: image("c") };
    const anew = change(gone, ["plan"], agreed({ packages: undefined })).now;
    expect(outdated(anew)).toBe("");
  });

  it("follows the standard one it was made from, also through another project's", () => {
    const on = server();
    on.box.workspaces = [];
    const said = agreed({ workspace: "example/other", packages: ["xvfb"] });
    const { now } = change(build(on, "7", undefined, said), ["plan"], said);
    // The owner names the other project's images, under two names, and that project adds packages too.
    const { images } = now.box.projects[0];
    now.box.workspaces = ["gtk", "twin"].map((name) => ({ name, images }));
    const other = agreed({
      workspace: "gtk",
      packages: ["g++"],
      repo: "example/other",
      checks: ["Check"],
      worktrees: "/home/demo/.t3/worktrees/other",
      checkout: "/home/demo/other",
    });
    const both = change(build(now, "8", undefined, other), ["plan"], other).now;
    expect(digits(both, "example/other")).toEqual(["8", "8"]);
    expect(change(both, ["wanted", "all"]).stdout).toBe("");
    both.box.workspaces[0] = { name: "gtk", images: { ...images, builder: image("5") } };
    expect(listed(both)).toMatchObject({
      workspaces: [{ name: "gtk" }, { name: "twin" }],
      projects: [{ workspace: "gtk" }, { workspace: "gtk" }],
    });
    const again = change(build(both, "9", ["wanted", "all"]), ["switch"]);
    expect(again.stdout.split("\n").toSorted()).toEqual([repo, "example/other"].toSorted());
  });

  it("keeps each image that is in use or can be gone back to, and names the others", () => {
    const first = setUp(server(), "7", ["xvfb"]).now;
    const second = setUp(first, "8", ["g++"]).now;
    const third = setUp(second, "9", ["git"]).now;
    const name = /v3studio-project\/[a-z0-9-]+/.exec(third.saved[repo].images.builder)![0];
    const images = ["7", "8", "9"].map(
      (digit) => `localhost/${name}@sha256:${digit.repeat(64)} 1.2 GB\n`,
    );
    const unused = (on: Server) => {
      const folder = folderOf(on, agreed());
      return NodeChildProcess.spawnSync(
        process.execPath,
        [PROGRAM, "unused", ...["box", "saved"].map((one) => NodePath.join(folder, one))],
        { encoding: "utf8", input: images.join("") },
      ).stdout;
    };
    expect(unused(third)).toBe(images[0]);
    // The owner took the project out of the box's settings by hand.
    third.box.projects = third.box.projects.filter((one: { repo: string }) => one.repo !== repo);
    expect(unused(third)).toBe(images.join(""));
  });
});
