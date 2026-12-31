// Stand-ins for `gh`, as someone signed in to GitHub, and for `sudo` running `v3studio-project`. The
// first word says which. Both read and change one file, the world a test gives them, and note each
// call. A call the test holds waits until it lets go, as one does that a stop of the server cuts off.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const [folder, program, ...args] = process.argv.slice(2);
const at = (name) => NodePath.join(folder, name);
const world = () => JSON.parse(NodeFS.readFileSync(at("world.json"), "utf8"));
const change = (next) => {
  const now = world();
  next(now);
  NodeFS.writeFileSync(at(`world.${process.pid}`), JSON.stringify(now));
  NodeFS.renameSync(at(`world.${process.pid}`), at("world.json"));
};
const input = program === "gh" && args.includes("--input=-") ? NodeFS.readFileSync(0, "utf8") : "";
const writes =
  program === "gh"
    ? !args.includes("--method=GET")
    : args.includes("add") || args.includes("build");
NodeFS.appendFileSync(at("calls.jsonl"), `${JSON.stringify({ program, args, input, writes })}\n`);
/** The number of the call to hold. The test takes the file away at any time, so it's read in one step. */
const hold = () => {
  try {
    return NodeFS.readFileSync(at("hold"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
};
if (writes) {
  const nth = NodeFS.readFileSync(at("calls.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "" && JSON.parse(line).writes).length;
  // Its own mark, so a test can tell when a call nobody hears of any more has ended.
  if (hold() === String(nth)) {
    NodeFS.writeFileSync(at("held"), "");
    process.on("exit", () => NodeFS.rmSync(at("held")));
  }
  while (hold() === String(nth)) {
    await NodeTimersPromises.setTimeout(10);
  }
}

const end = (code, out = "", error = "") => {
  // Whole before the exit, which would cut off what the console still has to write.
  if (out !== "") NodeFS.writeFileSync(1, `${out}\n`);
  if (error !== "") console.error(error);
  process.exit(code);
};

const { github, server, asked } = world();
if (program === "sudo") {
  if (args[0] !== "-n" || args[1] !== "/usr/local/sbin/v3studio-project") end(1, "", "sudo: no");
  if (args[2] === "list") end(server.list === null ? 1 : 0, JSON.stringify(server.list));
  if (args[2] === "packages") end(0, (server.installed[args[3]] ?? []).join("\n"));
  if (args[2] === "rebuild") {
    const [code, out] = server.rebuild.length > 1 ? server.rebuild[0] : server.rebuild.at(-1);
    if (server.rebuild.length > 1) change((now) => void now.server.rebuild.shift());
    end(code, out);
  }
  if (args[2] === "build") {
    const says = server.build[0] ?? "done";
    change((now) => void now.server.build.shift());
    if (says === "busy")
      end(4, "v3studio-project: another update is at work; its log is the newest");
    if (says === "no yes") end(1, "loop-warden: it isn't one of the owner's confirmed sessions");
    // More than the workflow keeps of it. This process would end before it had written all that.
    if (says === "a long log") {
      const log = "yes '  | cc -c one.c' | head -n 2500000";
      NodeChildProcess.execFileSync("sh", ["-c", log], { stdio: ["ignore", "inherit", "inherit"] });
    } else if (says !== "done") {
      end(
        1,
        `  | packages.sh: Ubuntu has no package called fake\npackages.sh: ${says}\nIt is built already\nv3studio-project: the workspace of ${asked.repo} couldn't be built; nothing changed`,
      );
    }
    const { image } = asked;
    const built = image === undefined ? asked.packages : { path: image.path, commit: image.commit };
    change((now) => void now.server.built.push(built));
    end(0, `Done: the workspace of ${asked.repo} is ready`);
  }
  const app = { id: 77, slug: "gate-app", installation: 9, lacks: server.lacks ?? [] };
  const says = server.add.length > 1 ? server.add[0] : (server.add[0] ?? "done");
  if (server.add.length > 0) change((now) => void now.server.add.shift());
  if (says === "busy") {
    end(4, "v3studio-project: nothing changed, since that would cut into these:\nbox demo");
  }
  if (says === "no yes") {
    end(
      1,
      `loop-warden: question "setup" was answered from session "x", which isn't one of the owner's confirmed sessions\nv3studio-project: nothing changed`,
    );
  }
  if (says === "no GitHub") {
    end(1, "loop-warden: GitHub answered HTTP 500 for the App\nv3studio-project: nothing changed");
  }
  if (says === "broken") {
    end(
      1,
      "Restarting loop-proxy\nv3studio-project: a service of the loop didn't start with its new settings\nThe server's settings are as they were",
    );
  }
  if (!github.gateIn) {
    end(
      3,
      `RESULT ${JSON.stringify({ app: { ...app, installation: null, lacks: [] }, home: null })}`,
    );
  }
  change((now) => {
    const { list } = now.server;
    list.dailyUsdMicros[asked.project] = asked.dailyUsdMicros;
    if (asked.buildersChangeChecks && !list.buildersChangeChecks.includes(asked.project)) {
      list.buildersChangeChecks.push(asked.project);
    }
    const was = list.projects.find(({ repo }) => repo === asked.repo);
    const { image, packages } = asked;
    const made =
      image !== undefined
        ? { packages: [], image: { path: image.path, commit: image.commit } }
        : packages !== undefined
          ? { packages }
          : { packages: was?.packages ?? [], ...(was?.image && { image: was.image }) };
    list.projects = [
      ...list.projects.filter(({ repo }) => repo !== asked.repo),
      {
        repo: asked.repo,
        workspace: asked.workspace,
        sites: asked.sites,
        checks: asked.checks,
        ...made,
      },
    ];
  });
  end(0, `Done\nRESULT ${JSON.stringify({ app, home: true })}`);
}

const method = args.find((arg) => arg.startsWith("--method="))?.slice("--method=".length);
const path = args.at(-1);
const answer = (json) => end(0, JSON.stringify(json));
const refuse = (status, message) =>
  end(1, JSON.stringify({ message }), `gh: ${message} (HTTP ${status})`);
if (github.signedOut) end(4, "", "To get started with GitHub CLI, please run: gh auth login");
const repo = `repos/${github.was ?? github.repo.full_name}`;
const [where, query = ""] = path.split("?");
if (method === "PUT" && where.startsWith("user/installations/")) {
  if (!github.letsIn) refuse(403, "Resource not accessible");
  change((now) => {
    now.github[where.startsWith("user/installations/42/") ? "loopIn" : "gateIn"] = true;
  });
  end(0);
}
if (github.fails === 403) refuse(403, "API rate limit exceeded");
if (github.fails !== 0) refuse(github.fails, "Server Error");
if (where === repo) answer(github.repo);
if (!where.startsWith(`${repo}/`)) refuse(404, "Not Found");
const rest = where.slice(repo.length + 1);
if (rest === "branches") {
  answer(
    github.branches.map((name) => ({ name, commit: { sha: github.heads[name] ?? github.head } })),
  );
}
if (rest === "pulls") answer(github.pulls.map((sha) => ({ head: { sha } })));
const checks = /^commits\/([0-9a-f]{40})\/(check-runs|status)$/.exec(rest);
if (checks !== null) {
  const on = github.checks[checks[1]] ?? { runs: [], statuses: [] };
  answer(
    checks[2] === "status"
      ? { statuses: on.statuses.map((context) => ({ context })) }
      : {
          check_runs: on.runs.map((name) => ({
            name,
            conclusion: "success",
            app: { slug: "github-actions" },
          })),
        },
  );
}
const compared = /^compare\/([0-9a-f]{40})\.\.\.(\w+)$/.exec(rest);
if (compared !== null) {
  const [, commit, branch] = compared;
  const status =
    github.compared[commit] ??
    (commit === (github.heads[branch] ?? github.head)
      ? "identical"
      : branch === "main"
        ? undefined
        : "diverged");
  if (status === "fails") refuse(502, "Bad Gateway");
  if (status !== undefined) answer({ status });
}
const tree = /^git\/trees\/([0-9a-f]{40})$/.exec(rest);
const entry = ([path, { sha, mode, text }]) => ({
  path,
  size: Buffer.byteLength(text),
  mode: mode ?? "100644",
  type: "blob",
  sha,
});
if (tree !== null && query === "recursive=1") {
  if (github.noTrees > 0) {
    change((now) => void now.github.noTrees--);
    refuse(502, "Bad Gateway");
  }
  answer({
    tree: Object.entries(github.older[tree[1]] ?? github.files)
      .filter(([name]) => !github.cut.includes(name))
      .map(entry),
    truncated: github.cut.length > 0,
  });
}
if (tree !== null) {
  // One folder of a commit, by a hash of both.
  const folderSha = (commit, folder) =>
    folder === ""
      ? commit
      : NodeCrypto.createHash("sha1").update(`${commit}:${folder}`).digest("hex");
  for (const [commit, files] of Object.entries({ [github.head]: github.files, ...github.older })) {
    const folders = Object.keys(files).flatMap((name) =>
      name.split("/").map((_, nth, parts) => parts.slice(0, nth).join("/")),
    );
    const folder = folders.find((one) => folderSha(commit, one) === tree[1]);
    if (folder === undefined) continue;
    const start = folder === "" ? "" : `${folder}/`;
    const inIt = Object.entries(files)
      .filter(([name]) => name.startsWith(start))
      .map(([name, file]) => [name.slice(start.length), file]);
    const below = new Set(
      inIt.filter(([name]) => name.includes("/")).map(([name]) => name.split("/")[0]),
    );
    answer({
      tree: [
        ...inIt.filter(([name]) => !name.includes("/")).map(entry),
        ...[...below].map((path) => ({
          path,
          mode: "040000",
          type: "tree",
          sha: folderSha(commit, `${start}${path}`),
        })),
      ],
      truncated: false,
    });
  }
}
const blob = /^git\/blobs\/([0-9a-f]{40})$/.exec(rest);
if (blob !== null) {
  const { text } = [github.files, ...Object.values(github.older)]
    .flatMap((files) => Object.values(files))
    .find(({ sha }) => sha === blob[1]);
  answer({ content: Buffer.from(text).toString("base64") });
}
if (method === "PUT" && rest === "contents/README.md") {
  change((now) => {
    now.github.branches = [now.github.repo.default_branch];
  });
  answer({});
}
if (rest === "rulesets" || rest.startsWith("rules")) {
  if (github.noRules) refuse(403, "Upgrade to GitHub Pro or make this repository public");
  if (method === "POST") {
    change((now) => {
      now.github.rulesets.push({ ...JSON.parse(input), id: now.github.rulesets.length + 1 });
    });
    answer({});
  }
  const one = /^rulesets\/(\d+)$/.exec(rest);
  if (one !== null) answer(github.rulesets.find(({ id }) => id === Number(one[1])));
  if (rest === "rulesets") answer(github.rulesets.map(({ id, name }) => ({ id, name })));
  answer(github.rulesets.flatMap(({ rules }) => rules));
}
refuse(404, "Not Found");
