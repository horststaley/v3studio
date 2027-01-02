// A stand-in for GitHub's API, on api.github.com's address inside the test's container. It knows the
// commits of /srv/repo.git, and each one's checks from /srv/checks/<commit>, green if there is none.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";

const git = (...args) =>
  NodeChildProcess.spawnSync("git", ["-C", "/srv/repo.git", ...args]).status === 0;
const answer = (path) => {
  const compared = /^\/repos\/owner\/studio\/compare\/([0-9a-z]+)\.\.\.([0-9a-f]{40})$/.exec(path);
  if (compared) {
    const [, base, head] = compared;
    if (base !== "main" && NodeFS.existsSync("/srv/checks/no-compare")) return "trouble";
    if (!git("cat-file", "-e", `${base}^{commit}`) || !git("cat-file", "-e", head))
      return undefined;
    if (base === head) return { status: "identical" };
    if (git("merge-base", "--is-ancestor", head, base)) return { status: "behind" };
    return { status: git("merge-base", "--is-ancestor", base, head) ? "ahead" : "diverged" };
  }
  const [, commit, what] =
    /^\/repos\/owner\/studio\/commits\/([0-9a-f]{40})\/([a-z-]+)$/.exec(path) ?? [];
  if (!commit) return undefined;
  const file = `/srv/checks/${commit}`;
  const said = NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
  const { suite = "success", runs = [["Build", "success"]], state = "pending" } = said;
  const done = (conclusion) => ({
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
  });
  if (what === "check-suites")
    return {
      total_count: 2,
      check_suites: [
        { app: { slug: "github-actions" }, latest_check_runs_count: runs.length, ...done(suite) },
        {
          app: { slug: "idle-app" },
          latest_check_runs_count: 0,
          status: "queued",
          conclusion: null,
        },
      ],
    };
  if (what === "check-runs")
    return { check_runs: runs.map(([name, conclusion]) => ({ name, ...done(conclusion) })) };
  if (what === "status") return { state, total_count: state === "pending" ? 0 : 1 };
  return undefined;
};

NodeHttps.createServer(
  { key: NodeFS.readFileSync("/srv/tls/key.pem"), cert: NodeFS.readFileSync("/srv/tls/cert.pem") },
  (request, response) => {
    const url = new URL(request.url, "https://api.github.com");
    const page = Number(url.searchParams.get("page") ?? 1);
    const body = answer(url.pathname);
    if (body?.check_runs) body.check_runs = body.check_runs.slice(page * 100 - 100, page * 100);
    response.writeHead(body === "trouble" ? 500 : body ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify(body ?? { message: "Not Found" }));
  },
).listen(443, "127.0.0.1");
