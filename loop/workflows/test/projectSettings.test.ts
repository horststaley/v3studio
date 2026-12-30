import * as NodeChildProcess from "node:child_process";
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
    expect({ status, stdout }).toEqual({ status: 0, stdout: "true example/engine" });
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
    expect(done).toMatchObject({ status: 0, stdout: "null example/engine" });
    expect(done.files.warden.github.installations).toEqual({ someone: 3, example: 7 });
    expect(done.files.warden.builders_change_ci).toEqual([cards.settings.project]);
    expect(done.files.box.projects.at(-1).images).toEqual(on.box.projects[0].images);
    delete on.box.homes;
    expect(plan(on).stdout).toBe("false example/engine");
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
    expect(stdout).toBe("true Example/Engine");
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
    const paths = ["warden", "box", "proxy"].map((name) => NodePath.join(folder, name));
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
    const paths = ["warden", "box", "proxy"].map((name) => NodePath.join(folder, name));
    expect(JSON.parse(run("list", ...paths).stdout).projects.slice(1)).toEqual([
      { repo: "example/half", workspace: null, sites: "default", checks: ["Old"] },
      { repo: "example/none", workspace: null, sites: null, checks: null },
    ]);
  });

  it("lists what a project can pick, and no path, key or image", () => {
    const folder = folderOf(server(), agreed());
    const { stdout } = run(
      "list",
      ...["warden", "box", "proxy"].map((name) => NodePath.join(folder, name)),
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
        { repo: "example/other", workspace: "example/other", sites: "default", checks: ["Check"] },
      ],
    });
  });
});
