// Stand-ins on one port for GitHub's API as the loop's App sees it, and for V3 Studio: its database,
// its address and its runs' questions. `/srv/loop/` holds what they answer: `step.json`,
// `root-<n>.json` for a root command's run, `phone-keys.json`, and `installation.json` where the App has
// access.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const [port, answers, database] = process.argv.slice(2);
NodeFS.mkdirSync(NodePath.dirname(database), { recursive: true });
new NodeSqlite.DatabaseSync(database).exec(`
  CREATE TABLE IF NOT EXISTS workflow_runs (run_id TEXT, title TEXT, status TEXT, ended_at TEXT);
  CREATE TABLE IF NOT EXISTS workflow_steps (run_id TEXT, name TEXT, kind TEXT, status TEXT);
  CREATE TABLE IF NOT EXISTS workflow_store (key TEXT PRIMARY KEY, value_json TEXT);
  CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (thread_id TEXT, status TEXT);
  CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT, title TEXT);`);

const read = (name) => {
  const file = NodePath.join(answers, name);
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
};
const routes = [
  [/^\/\.well-known\/t3\/environment$/, () => "{}"],
  [/^\/api\/workflows\/runs\/run-1\/steps\/setup$/, () => read("step.json")],
  [/^\/api\/workflows\/runs\/root-\d+\/steps\/root$/, (path) => read(`${path.split("/")[4]}.json`)],
  [/^\/api\/workflows\/phone-keys$/, () => read("phone-keys.json")],
  [/^\/api\/v3\/app$/, () => '{"id":1234,"slug":"loop-app"}'],
  [/^\/api\/v3\/repos\/example\/[^/]+\/installation$/, () => read("installation.json")],
];
NodeHttp.createServer((request, response) => {
  const text = routes.find(([path]) => path.test(request.url))?.[1](request.url);
  response.writeHead(text === undefined ? 404 : 200).end(text ?? "{}");
}).listen(Number(port), "127.0.0.1");
