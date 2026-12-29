// A stand-in for the server, which each made-up commit builds as its apps/server/dist/bin.mjs.
// `behave.json` beside it is that commit's own: its database steps, and what goes wrong.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";
import { version } from "dep";

const behave = JSON.parse(NodeFS.readFileSync(new URL("behave.json", import.meta.url), "utf8"));
const [command] = process.argv.slice(2);
if (command === "--version") {
  console.log(`stand-in, dep ${version}`);
  process.exit(0);
}
const db = new NodeSqlite.DatabaseSync(`${process.env.HOME}/.v3studio/userdata/statev2.sqlite`);
if (command === "workflow") {
  const runs = behave.emptyList ? [] : db.prepare("SELECT run_id FROM workflow_runs").all();
  console.log(JSON.stringify(runs));
  process.exit(0);
}
db.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE IF NOT EXISTS workflow_runs (run_id TEXT, title TEXT, status TEXT, ended_at TEXT);
  CREATE TABLE IF NOT EXISTS workflow_steps (run_id TEXT, name TEXT, kind TEXT, status TEXT);
  CREATE TABLE IF NOT EXISTS workflow_store (key TEXT PRIMARY KEY, value_json TEXT);
  CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (thread_id TEXT, status TEXT);
  CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT, title TEXT);
  CREATE TABLE IF NOT EXISTS notes (note TEXT);`);
for (let id = 1; id <= behave.migrations; id += 1)
  db.prepare("INSERT OR IGNORE INTO effect_sql_migrations VALUES (?, ?)").run(id, `step-${id}`);
if (behave.crash) {
  db.exec("DELETE FROM notes");
  console.error("MigrationError: this version can't start");
  process.exit(1);
}
const listen = () =>
  NodeHttp.createServer((request, response) => {
    response.writeHead(request.url === "/.well-known/t3/environment" ? 200 : 404);
    response.end(JSON.stringify({ dep: version, workflows: process.env.T3CODE_WORKFLOWS }));
  }).listen(3774, "127.0.0.1");
// Answers a moment, and dies.
if (behave.brief) setTimeout(() => process.exit(1), 2000);
if (behave.hang) setInterval(() => {}, 1000);
else listen();
