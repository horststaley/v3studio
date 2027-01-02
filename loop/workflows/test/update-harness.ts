// A stand-in for the server's updater, never the real one: a `sudo` that only notes its words and logs
// what the test says, a `systemctl` that says whether that goes on, and root's files in a test folder.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { world as studio } from "./dispatcher-harness.ts";
import { fakeGitHub, REPO, sha } from "./harness.ts";

type Service = Workflows.Workflows["Service"];
export const PROJECT = "project-1";
const PHONE = { label: "phone", sessionId: "phone" };
const UNIT = "loop/warden/loop-warden.service";

export const [OLD, FIRST, SECOND, THIRD] = ["old", "first", "second", "third"].map(sha) as [
  string,
  string,
  string,
  string,
];
/** What `main` got, newest first, up to and with `newest`. */
export const mainUpTo = (newest: string) => {
  const all = [
    { sha: THIRD, at: "2027-01-02T06:12:00Z", title: "fix(web): the list keeps its place (GEN-3)" },
    { sha: SECOND, at: "2027-01-02T04:12:00Z", title: "feat(loop): a card says why (GEN-2) (#12)" },
    { sha: FIRST, at: "2027-01-02T03:05:00Z", title: "feat: `quotes` stay <b>quoted</b>" },
    { sha: OLD, at: "2027-01-01T22:40:00Z", title: "chore: the version that runs" },
  ];
  return all.slice(all.findIndex((one) => one.sha === newest));
};

export const DONE = (commit: string) => [
  "Stop v3studio.service",
  `${commit} answers`,
  `Done: the server runs ${commit}. Before it: ${OLD}, kept as /var/lib/v3studio-update/copies/x`,
];

/** A test V3 Studio that is its own project, on a server that runs `OLD`, with `SECOND` on `main`. */
export const setup = async (
  options: {
    /** Whether the switch is on. */
    readonly itself?: boolean;
    /** The repository the updater's config names. */
    readonly repo?: string;
    readonly times?: object;
  } = {},
) => {
  const github = await fakeGitHub();
  github.state.mainline = mainUpTo(SECOND);
  github.state.files.set(UNIT, "[Unit]\n");
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-update-"));
  const at = (...names: ReadonlyArray<string>) => NodePath.join(folder, ...names);
  const put = (name: string, text: string, mode = 0o644) => {
    NodeFS.mkdirSync(NodePath.dirname(at(name)), { recursive: true });
    NodeFS.writeFileSync(at(name), text, { mode });
  };
  put("etc/v3studio-update.conf", `# This machine's\nREPO=${options.repo ?? REPO}\nPORT=3774\n`);
  put(`opt/v3studio/versions/${OLD}/${UNIT}`, "[Unit]\n");
  NodeFS.symlinkSync(`versions/${OLD}`, at("opt/v3studio/current"));
  NodeFS.mkdirSync(at("var/log/v3studio-update"), { recursive: true });
  put("calls", "");
  put("asked", "");
  put("state", "inactive\n");
  put("says", "");
  // It logs what `says` holds after the update's first line, which `unnamed` leaves out, then ends once `going` is gone. All its logs
  // are of one second that is never past, so their time can't tell two tries apart, as on a fast machine.
  put(
    "bin/sudo",
    `#!/bin/sh
cd "${folder}" && echo "$*" >>calls
for commit; do :; done
[ -e refuses ] && { cat refuses >&2; exit 1; }
log="var/log/v3studio-update/20990101T000000Z-$$.log"
{ [ -e unnamed ] || echo "Asking GitHub about $commit"; cat says; } >"$log"
[ -e moves ] && ln -sfn "versions/$commit" opt/v3studio/current
n=0; while [ -e going ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n + 1)); done
cat "$log"
`,
    0o755,
  );
  put("bin/systemctl", `#!/bin/sh\necho >>"${folder}/asked"\ncat "${folder}/state"\n`, 0o755);
  const path = process.env["PATH"];
  process.env["PATH"] = `${at("bin")}:${path}`;
  process.env["LOOP_UPDATER_ROOT"] = folder;
  process.env["LOOP_TEST_UPDATE"] = JSON.stringify(options.times ?? {});
  const w = studio({ runs: 2, wakes: 60 }, { github: github.config, saves: true });
  const ended = (workflows: Service, runId: string) =>
    workflows
      .waitFor(runId, (run) => run.endedAt !== null || run.status === "paused")
      .pipe(Effect.timeout("30 seconds"));
  const updates = Effect.gen(function* () {
    const all = yield* (yield* Workflows.Workflows).list({ limit: 100 });
    return all.filter((run) => run.workflow === "loop-server-update");
  });
  let looks = 0;
  return {
    ...w,
    github: github.state,
    put,
    remove: (name: string) => NodeFS.rmSync(at(name), { force: true }),
    /** The words root's command was started with, each time. */
    calls: () => NodeFS.readFileSync(at("calls"), "utf8").split("\n").filter(Boolean),
    /** Whether an update has begun to log. */
    begun: () => NodeFS.readdirSync(at("var/log/v3studio-update")).length > 0,
    /** How often it was asked whether an update goes on. */
    asked: () => NodeFS.readFileSync(at("asked"), "utf8").length,
    says: (...lines: ReadonlyArray<string>) => put("says", `${lines.join("\n")}\n`),
    /** Adds to the newest log, as an update does that goes on without its caller. */
    logs: (...lines: ReadonlyArray<string>) => {
      const name = NodeFS.readdirSync(at("var/log/v3studio-update")).toSorted().at(-1)!;
      NodeFS.appendFileSync(at("var/log/v3studio-update", name), `${lines.join("\n")}\n`);
    },
    /** The setup run from a checkout with this unit file, and this one of the login store. */
    setUpWith: (warden: string, vault?: string) => {
      const line = (text: string, name: string) =>
        `${NodeCrypto.createHash("sha256").update(text).digest("hex")}  ./${name}.service\n`;
      put(
        "opt/v3studio/units",
        line(warden, "warden/loop-warden") +
          (vault === undefined ? "" : line(vault, "vault/loop-vault")),
      );
    },
    updates,
    ended,
    /** Waits until `what` is so, in the test's folder or, with `once`, in the server. */
    until: (what: () => boolean) =>
      Effect.promise(() => expect.poll(what, { timeout: 30_000, interval: 20 }).toBe(true)),
    once: <E, R>(what: Effect.Effect<boolean, E, R>) =>
      what.pipe(
        Effect.repeat({ until: (now) => now, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("30 seconds"),
      ),
    /** Proposes an update as the dispatcher's tool does, and waits until it asks or has ended. */
    propose: Effect.fn("test.propose")(function* (workflows: Service, more: object = {}) {
      const { runId } = yield* workflows.start(
        "loop-server-update",
        { projectId: PROJECT, by: "dispatcher", ...more },
        { idempotencyKey: `loop/server-updates/${PROJECT}/asked-${++looks}/` },
      );
      yield* workflows
        .waitFor(runId, (run) => run.status !== "running")
        .pipe(Effect.timeout("30 seconds"));
      return runId;
    }),
    answer: Effect.fn("test.answer")(function* (
      workflows: Service,
      runId: string,
      choice: string,
      by: { readonly label: string; readonly sessionId?: string } = PHONE,
    ) {
      const question = (yield* workflows.get(runId)).questions[0]!;
      yield* workflows.answer(runId, question.name, { choice, asking: question.asking! }, by);
    }),
    /** One look of the switch, as its timer would start it. */
    look: Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const { runId } = yield* workflows.start(
        "loop-server-update-watch",
        { scheduledAt: `look-${++looks}` },
        { idempotencyKey: `update-watch-${looks}` },
      );
      return yield* ended(workflows, runId);
    }),
    serve: <A, E>(body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>) =>
      w.serve(Effect.flatMap(Workflows.Workflows, body)),
    run: <A, E>(body: Parameters<typeof w.run<A, E>>[0]) =>
      w
        .run(
          w.migrate.pipe(
            // The settings are read from the file once, then kept as the app keeps them.
            Effect.andThen(w.serve(Effect.void)),
            Effect.andThen(
              options.itself === true ? w.change({ dispatcher_server_updates: true }) : Effect.void,
            ),
            Effect.andThen(body),
          ),
        )
        .finally(() => {
          process.env["PATH"] = path;
          delete process.env["LOOP_UPDATER_ROOT"];
          delete process.env["LOOP_TEST_UPDATE"];
          github.close();
          NodeFS.rmSync(folder, { recursive: true, force: true });
        }),
  };
};
