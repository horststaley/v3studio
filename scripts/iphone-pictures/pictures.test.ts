import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { run } from "../scenarios/shell.ts";

const FINGERPRINT = "ea200c53aaeaa0bd73bed467a0e8d2adb9ef4a68";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Writes down each call. `prepare` prints the fingerprint, `check` ends as $CHECK_EXIT says, and
// the copy out of the volume is one picture.
const PODMAN = `#!/bin/bash
echo "$*" >> "$FAKES/podman.log"
case "$*" in
  *enter.sh*" prepare"*) cat > /dev/null; echo ${FINGERPRINT} ;;
  *enter.sh*" check "*)
    for option in "$@"; do
      case $option in *:/in/steps:ro) cp -r "\${option%%:*}" "$FAKES/steps" ;; esac
    done
    echo "the walk's output"
    exit "$CHECK_EXIT"
    ;;
  *enter.sh*" again "*) exit "$AGAIN_EXIT" ;;
  "volume exists "*) exit "$NO_DEVICES" ;;
  "info "*) echo / ;;
  *"--workdir /sim/out"*) cd "$FAKES/out" && sh -c "\${@: -1}" | tee "$FAKES/all.tar" && tar -tf "$FAKES/all.tar" > "$FAKES/collected" ;;
  *compare.ts*)
    for option in "$@"; do
      case $option in *:/main:ro) cat "\${option%%:*}/walk.txt" > "$FAKES/mains" 2> /dev/null ;; esac
    done
    mkdir "$FAKES/compared" && echo "1 of 1" > "$FAKES/compared/differs.txt" && tar -C "$FAKES/compared" -c .
    ;;
esac
`;
// Answers a list of artifacts through gh's own --jq, and a download with a file.
const GH = `#!/bin/bash
echo "$*" >> "$FAKES/gh.log"
case "$*" in
  *"/zip") echo zip ;;
  *"/commits/"*"/pulls"*) jq --raw-output "\${@: -1}" "$FAKES/pulls.json" ;;
  *"/commits/"*) echo "No commit found" >&2; exit 1 ;;
  *"/statuses/"*) ;;
  *"/pulls/193 "*) jq --raw-output "\${@: -1}" "$FAKES/merged.json" ;;
  *"/pulls/"*) jq --raw-output "\${@: -1}" "$FAKES/pull.json" ;;
  *"/git/ref/heads/main"*) jq --raw-output "\${@: -1}" "$FAKES/main.json" ;;
  *) jq --raw-output "\${@: -1}" "$FAKES/artifacts.json" ;;
esac
`;

const ENOUGH = "MemAvailable: 62914560 kB";

const artifact = (id: number, branch: string, more: object = {}) => ({
  id,
  expired: false,
  workflow_run: {
    head_branch: branch,
    head_sha: `${id}`.padEnd(40, "0"),
    head_repository_id: 1,
    repository_id: 1,
  },
  ...more,
});

/** Runs pictures.sh from a small repository of its own, with stand-ins for podman and gh. */
const pictures = Effect.fnUntraced(function* (
  args: (commit: string, head: string) => ReadonlyArray<string>,
  {
    artifacts = [artifact(7, "main")],
    checkExit = 0,
    againExit = 0,
    noDevices = 0,
    branchLikeIt = false,
    pull = {},
    changes = { "apps/mobile/a.ts": "changed" },
    status = "All 44 steps passed",
    memory = ENOUGH,
    walks = {},
    busy = false,
    prepared = false,
  }: {
    artifacts?: ReadonlyArray<object>;
    checkExit?: number;
    againExit?: number;
    noDevices?: number;
    branchLikeIt?: boolean;
    pull?: object;
    /** What the pull request changes; null deletes a file. */
    changes?: Readonly<Record<string, string | null>>;
    status?: string;
    memory?: string;
    /** Folders of earlier walks, and what each has as its `walked.json`. */
    walks?: Readonly<Record<string, string | undefined>>;
    /** Whether another run has the lock. */
    busy?: boolean;
    /** Whether an earlier try has prepared this head. */
    prepared?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
  const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
  const scripts = at("repo", "scripts", "iphone-pictures");
  for (const folder of [scripts, at("bin"), at("out"), at("proc")]) {
    yield* fs.makeDirectory(folder, { recursive: true });
  }
  yield* fs.copyFile(path.join(import.meta.dirname, "pictures.sh"), path.join(scripts, "run.sh"));
  yield* fs.copyFile(
    path.join(import.meta.dirname, "cannot-change-the-apps.txt"),
    path.join(scripts, "cannot-change-the-apps.txt"),
  );
  yield* fs.writeFileString(
    at("repo", "package.json"),
    '{"engines":{"node":"26.0.0"},"packageManager":"pnpm@12.0.0"}',
  );
  if (status !== "") {
    yield* fs.writeFileString(at("out", "walked.json"), '{"missed":[]}');
    yield* fs.writeFileString(at("out", "status.txt"), `${status}\n`);
  }
  yield* fs.writeFileString(at("out", "chats.png"), "picture");
  yield* fs.writeFileString(at("proc", "meminfo"), `${memory}\n`);
  yield* fs.makeDirectory(at("repo", "apps", "mobile"), { recursive: true });
  yield* fs.writeFileString(at("repo", "apps", "mobile", "a.ts"), "as it was");
  yield* fs.writeFileString(path.join(scripts, "demo-loop.ts"), "as it was");
  // Without a status, what stands where the list of steps should be is a link too.
  for (const link of ["log.txt", "link.png", ...(status === "" ? ["walked.json"] : [])]) {
    yield* fs.symlink(at("artifacts.json"), at("out", link));
  }
  yield* fs.writeFileString(at("artifacts.json"), encodeJson({ artifacts }));
  yield* fs.writeFileString(at("bin", "podman"), PODMAN, { mode: 0o755 });
  yield* fs.writeFileString(at("bin", "gh"), GH, { mode: 0o755 });
  // There is memory enough after one wait.
  yield* fs.writeFileString(
    at("bin", "sleep"),
    `#!/bin/sh\necho "sleep $*" >> "$FAKES/podman.log"\necho "${ENOUGH}" > "$FAKES/proc/meminfo"\n`,
    { mode: 0o755 },
  );

  const git = (...rest: ReadonlyArray<string>) =>
    run("git", ["-C", at("repo"), "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...rest]);
  yield* git("init", "--quiet");
  yield* git("add", ".");
  yield* git("commit", "--quiet", "--no-gpg-sign", "--message", "test");
  const commit = (yield* git("rev-parse", "HEAD")).stdout.trim();
  if (branchLikeIt) {
    yield* git("commit", "--quiet", "--no-gpg-sign", "--allow-empty", "--message", "another");
    yield* git("branch", commit.slice(0, 10));
  }

  for (const [file, text] of Object.entries(changes)) {
    yield* fs.makeDirectory(path.dirname(at("repo", file)), { recursive: true });
    yield* text === null ? fs.remove(at("repo", file)) : fs.writeFileString(at("repo", file), text);
  }
  yield* git("add", ".");
  yield* git("commit", "--quiet", "--no-gpg-sign", "--message", "the pull request");
  const head = (yield* git("rev-parse", "HEAD")).stdout.trim();
  yield* fs.writeFileString(at("main.json"), encodeJson({ object: { sha: commit } }));
  yield* fs.writeFileString(
    at("pull.json"),
    encodeJson({
      state: "open",
      head: { sha: head, ref: "rain", repo: { id: 1 } },
      base: { repo: { id: 1 } },
      ...pull,
    }),
  );

  yield* fs.writeFileString(
    at("pulls.json"),
    encodeJson([
      // Another pull request that has the commit, but not as its head.
      {
        state: "open",
        number: 6,
        head: { sha: commit, ref: "x", repo: { id: 1 } },
        base: { repo: { id: 1 } },
      },
      {
        state: "open",
        number: 7,
        head: { sha: head, ref: "rain", repo: { id: 1 } },
        base: { repo: { id: 1 } },
        ...pull,
      },
    ]),
  );
  yield* fs.writeFileString(
    at("merged.json"),
    encodeJson({
      merged_at: "2027-01-02T03:00:00Z",
      base: { ref: "main" },
      head: { sha: `10b91e41c5${"0".repeat(30)}` },
    }),
  );
  for (const [name, walked] of Object.entries(walks)) {
    yield* fs.makeDirectory(at("home", "pictures", name), { recursive: true });
    if (walked !== undefined) {
      yield* fs.writeFileString(at("home", "pictures", name, "walked.json"), walked);
    }
    // So old that the next walk deletes it.
    yield* fs.utimes(at("home", "pictures", name), 0, 0);
  }
  yield* fs.makeDirectory(at("home"), { recursive: true });
  yield* fs.makeDirectory(at("given"));
  if (prepared) yield* fs.writeFileString(at("home", "fingerprint"), `${head} ${FINGERPRINT}\n`);

  // setsid: with no terminal, so nobody can be asked.
  const script = ["bash", path.join(scripts, "run.sh"), ...args(commit, head)].map((arg) =>
    arg === "GIVEN" ? at("given") : arg,
  );
  const command = ["--wait", ...(busy ? ["flock", at("home", "lock")] : []), ...script];
  const { stderr, exitCode } = yield* run("setsid", command, {
    env: {
      PATH: `${at("bin")}:/usr/local/bin:/usr/bin:/bin`,
      HOME: root,
      IPHONE_PICTURES_HOME: at("home"),
      FAKES: root,
      IPHONE_PICTURES_PROC: at("proc"),
      CHECK_EXIT: String(checkExit),
      AGAIN_EXIT: String(againExit),
      NO_DEVICES: String(noDevices),
    },
    allowExit: [0, 1, 2, 3, 4, 5],
  });
  const lines = (file: string) =>
    fs.readFileString(at(file)).pipe(
      Effect.map((text) => text.trim().split("\n")),
      Effect.orElseSucceed((): string[] => []),
    );
  const folders = yield* fs
    .readDirectory(at("home", "pictures"))
    .pipe(Effect.orElseSucceed((): string[] => []));
  const saved = yield* fs
    .readDirectory(at("home", "pictures"), { recursive: true })
    .pipe(Effect.orElseSucceed((): string[] => []));
  const steps = yield* fs.readDirectory(at("steps")).pipe(Effect.orElseSucceed((): string[] => []));
  const left = yield* fs.readDirectory(at("home")).pipe(Effect.orElseSucceed((): string[] => []));
  const given = yield* fs.readDirectory(at("given"), { recursive: true });
  const gh = yield* lines("gh.log");
  const onHead = `api repos/horststaley/v3studio/statuses/${head} --silent -f state=`;
  return {
    commit,
    head,
    steps,
    folders,
    /** What `run` left in the folder it was given. */
    given: given.toSorted(),
    /** The files as they were copied out of the container. */
    collected: yield* lines("collected"),
    /** The walk of main's that the pictures were compared with. */
    mains: (yield* lines("mains")).join(),
    report: yield* lines(path.join("home", "pictures", folders[0] ?? "", "report.txt")),
    /** What was posted, oldest first; a status on another commit is a failure. */
    statuses: gh
      .filter((call) => call.includes("/statuses/"))
      .map((call) => {
        assert.isTrue(call.startsWith(onHead), call);
        return call.slice(onHead.length).replace(" -f context=iPhone check -f description=", ": ");
      }),
    stderr,
    exitCode,
    saved: saved.map((file) => path.basename(file)),
    leftOver: left.filter((name) => name.startsWith("work.")),
    podman: yield* lines("podman.log"),
    gh,
  };
});

const REMOVE = "rm --force --time 5 --ignore iphone-pictures";
const inside = (calls: ReadonlyArray<string>) => calls.filter((call) => call.includes("enter.sh"));

it.layer(NodeServices.layer)("iphone-pictures host command", (it) => {
  const linux = it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux");

  linux("takes the commit's pictures and leaves no container or scratch files", () =>
    Effect.gen(function* () {
      const ran = yield* pictures((commit) => ["check", commit.slice(0, 10)]);
      assert.equal(ran.exitCode, 0, ran.stderr);
      const [, check] = inside(ran.podman);
      assert.include(check, `check ${ran.commit} 7000`);
      assert.include(ran.saved, "chats.png");
      assert.include(ran.saved, "log.txt");
      assert.equal(ran.podman.at(-1), REMOVE);
      assert.deepEqual(ran.leftOver, []);
    }).pipe(Effect.scoped),
  );

  linux("closes each container off from the machine and its networks", () =>
    Effect.gen(function* () {
      const { podman } = yield* pictures((commit) => ["check", commit]);
      const runs = podman.filter((call) => call.startsWith("run "));
      assert.lengthOf(runs, 3);
      for (const call of runs) {
        assert.include(call, "--cap-drop all");
        assert.notMatch(call, /--privileged|--network host|--pid[ =]|--env/);
      }
      for (const call of inside(podman)) {
        assert.include(call, "--network slirp4netns:allow_host_loopback=false,enable_ipv6=false");
        assert.include(call, "--memory 20g --memory-swap 20g");
        assert.include(call, "--cpus 10");
        assert.include(call, ":/opt/pictures:ro");
      }
      assert.include(runs.at(-1), "--network none");
    }).pipe(Effect.scoped),
  );

  linux("keeps the pictures and says so when some were not made", () =>
    Effect.gen(function* () {
      const ran = yield* pictures((commit) => ["check", commit], { checkExit: 1 });
      assert.equal(ran.exitCode, 1);
      assert.include(ran.stderr, "the walk's output");
      assert.include(ran.saved, "chats.png");
      assert.notInclude(ran.saved, "link.png");
      assert.equal(ran.podman.at(-1), REMOVE);
    }).pipe(Effect.scoped),
  );

  linux("stops when main has no build with the commit's native parts", () =>
    Effect.gen(function* () {
      const artifacts = [
        artifact(1, "main", { expired: true }),
        artifact(2, "another-branch"),
        // A fork's pull request from its own main.
        artifact(3, "main", {
          workflow_run: {
            head_branch: "main",
            head_sha: "3",
            head_repository_id: 2,
            repository_id: 1,
          },
        }),
      ];
      const ran = yield* pictures((commit) => ["check", commit], { artifacts });
      assert.equal(ran.exitCode, 3);
      assert.include(ran.stderr, "No simulator build of main");
      assert.lengthOf(inside(ran.podman), 1);
      assert.deepEqual(ran.saved, []);
      assert.include(ran.gh.join(), `name=simulator-${FINGERPRINT}`);
    }).pipe(Effect.scoped),
  );

  linux("takes a commit only by its id, since a branch's name may be behind GitHub", () =>
    Effect.gen(function* () {
      const ran = yield* pictures(() => ["check", "main"]);
      assert.equal(ran.exitCode, 1);
      assert.include(ran.stderr, "Name a commit by its id");
      assert.deepEqual(inside(ran.podman), []);
    }).pipe(Effect.scoped),
  );

  linux("asks GitHub for a commit that isn't here", () =>
    Effect.gen(function* () {
      const ran = yield* pictures(() => ["check", "deadbeef00"]);
      assert.equal(ran.exitCode, 1);
      assert.include(ran.stderr, "There is no commit deadbeef00 here or on GitHub.");
      assert.include(ran.gh[0], "/commits/deadbeef00");
    }).pipe(Effect.scoped),
  );

  linux("doesn't take a branch for the commit whose id it is named like", () =>
    Effect.gen(function* () {
      const args = (commit: string) => ["check", commit.slice(0, 10)];
      const ran = yield* pictures(args, { branchLikeIt: true });
      assert.equal(ran.exitCode, 1);
      assert.include(ran.stderr, "is also the name of a branch or tag");
      assert.deepEqual(inside(ran.podman), []);
    }).pipe(Effect.scoped),
  );

  linux("removes what there is when only one of the two was set up", () =>
    Effect.gen(function* () {
      const ran = yield* pictures(() => ["remove"], { noDevices: 1 });
      assert.equal(ran.exitCode, 0, ran.stderr);
      assert.isFalse(ran.podman.some((call) => call.startsWith("volume rm")));
      assert.isTrue(ran.podman.some((call) => call.startsWith("image rm")));
    }).pipe(Effect.scoped),
  );

  linux("downloads nothing from Apple without a person's yes", () =>
    Effect.gen(function* () {
      const ran = yield* pictures(() => ["setup", "phones"], { noDevices: 1 });
      assert.equal(ran.exitCode, 1);
      assert.deepEqual(inside(ran.podman), []);
      assert.isFalse(ran.podman.some((call) => call.startsWith("volume create")));
    }).pipe(Effect.scoped),
  );

  const PENDING = "pending: Walking the app on simulated iPhones, once the machine is quiet";
  const gate = (options: Parameters<typeof pictures>[1] = {}) =>
    pictures(() => ["gate", "7"], options);

  linux("gate walks a pull request's head with its own steps and posts that it passed", () =>
    Effect.gen(function* () {
      const ran = yield* gate({
        changes: {
          "apps/mobile/a.ts": "changed",
          "scripts/iphone-pictures/steps/gen-1.json": "[]",
        },
        artifacts: [artifact(7, "main"), artifact(9, "rain"), artifact(11, "another-branch")],
      });
      assert.equal(ran.exitCode, 0, ran.stderr);
      assert.deepEqual(ran.statuses, [PENDING, "success: All 44 steps passed"]);
      const [, check, ...more] = inside(ran.podman);
      assert.include(check, `check ${ran.head} 9000`);
      assert.deepEqual(more, []);
      assert.deepEqual(ran.steps, ["gen-1.json"]);
      assert.match(ran.folders.join(), /-gate-pr7-/);
      assert.equal(ran.podman.at(-1), REMOVE);
      assert.deepEqual(ran.leftOver, []);
    }).pipe(Effect.scoped),
  );

  linux("gate tries missed steps again once, and only a second try that passes is a success", () =>
    Effect.gen(function* () {
      const passed = yield* gate({ checkExit: 4, status: "All 44 steps passed, 1 only when" });
      assert.equal(passed.exitCode, 0, passed.stderr);
      assert.include(inside(passed.podman).at(-1), `again ${passed.head} `);
      assert.equal(passed.statuses.at(-1), "success: All 44 steps passed, 1 only when");

      const missed = yield* gate({ checkExit: 4, againExit: 4, status: "Missed 1 of 44 steps" });
      assert.equal(missed.exitCode, 1);
      assert.lengthOf(inside(missed.podman), 3);
      assert.deepEqual(missed.statuses, [PENDING, "failure: Missed 1 of 44 steps"]);
    }).pipe(Effect.scoped),
  );

  for (const [what, options, why] of [
    ["a walk that broke off", { checkExit: 1, status: "" }, "The walk did not come to its end"],
    ["a walk that says nothing", { status: "" }, "The walk did not come to its end"],
    [
      "no build with its native parts",
      { artifacts: [] },
      "No simulator build has this commit's native parts: see Fork CI's Simulator build",
    ],
    ["no phones on the machine", { noDevices: 1 }, "The check stopped before its end"],
    [
      "a demo file with an odd name",
      { changes: { "scripts/iphone-pictures/demo-more/a.ts": "a" } },
      "A demo file needs a plain name, such as demo-tickets.ts",
    ],
    [
      "a file of steps with an odd name",
      { changes: { "scripts/iphone-pictures/steps/more/a.json": "[]" } },
      "A file of steps needs a plain name, such as steps/gen-1.json",
    ],
  ] as const) {
    linux(`gate posts a failure for ${what}`, () =>
      Effect.gen(function* () {
        const ran = yield* gate(options);
        assert.notEqual(ran.exitCode, 0);
        assert.deepEqual(ran.statuses, [PENDING, `failure: ${why}`]);
        assert.isFalse(ran.podman.some((call) => call.includes(" again ")));
        assert.equal(ran.podman.at(-1), REMOVE);
      }).pipe(Effect.scoped),
    );
  }

  for (const [whose, pull] of [
    ["a fork's", { head: { sha: "f".repeat(40), ref: "main", repo: { id: 2 } } }],
    ["a deleted fork's", { head: { sha: "f".repeat(40), ref: "main", repo: null } }],
    ["a closed", { state: "closed" }],
  ] as const) {
    linux(`gate runs nothing of ${whose} pull request and posts nothing`, () =>
      Effect.gen(function* () {
        const ran = yield* gate({ pull });
        assert.equal(ran.exitCode, 1);
        assert.deepEqual(ran.podman, []);
        assert.deepEqual(ran.statuses, []);
      }).pipe(Effect.scoped),
    );
  }

  linux("gate passes a pull request that can't change the apps without a run", () =>
    Effect.gen(function* () {
      const ran = yield* gate({
        changes: { "docs/a.md": "a", "apps/mobile/a.test.ts": "a", "apps/mobile/README.md": "a" },
      });
      assert.equal(ran.exitCode, 0, ran.stderr);
      assert.deepEqual(ran.podman, []);
      assert.deepEqual(ran.statuses, ["success: Nothing to run: no file here can change the apps"]);
    }).pipe(Effect.scoped),
  );

  linux(
    "gate and check take the demo files that the commit changed, and the report names them",
    () =>
      Effect.gen(function* () {
        const demo = "scripts/iphone-pictures/demo-";
        const changes = {
          [`${demo}tickets.ts`]: "added",
          [`${demo}loop.ts`]: null,
          "scripts/iphone-pictures/check.ts": "the pull request's",
        };
        const names = "demo-loop.ts demo-tickets.ts";
        const gated = yield* gate({ changes });
        assert.equal(gated.exitCode, 0, gated.stderr);
        const checked = yield* pictures((_, head) => ["check", head], { changes });
        for (const ran of [gated, checked]) {
          assert.isTrue(
            inside(ran.podman)[0]?.endsWith(` prepare ${names}`),
            ran.podman.join("\n"),
          );
          assert.deepEqual(ran.report, [`Demo files of the commit's own: ${names}`]);
        }
        const none = yield* gate();
        assert.isTrue(inside(none.podman)[0]?.endsWith(" prepare"));
        assert.deepEqual(none.report, []);
      }).pipe(Effect.scoped),
  );

  linux("the container's job puts only the named demo files in place of the checkout's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
      const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
      const write = (folder: string, files: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(at(folder), { recursive: true });
          for (const [name, text] of Object.entries(files)) {
            yield* fs.writeFileString(at(folder, name), text, { mode: 0o755 });
          }
        });
      const main = { "check.ts": "main", "demo-loop.ts": "main", "demo-old.ts": "main" };
      yield* write("pictures", {
        ...main,
        "demo-server.ts": "main",
        "fingerprint.sh": "#!/bin/sh",
      });
      yield* write("commit/scripts/iphone-pictures", {
        "check.ts": "commit",
        "demo-loop.ts": "commit",
        "demo-server.ts": "commit",
        "demo-tickets.ts": "commit",
      });
      yield* write("bin", { pnpm: "#!/bin/sh" });
      yield* write("sim", {});
      yield* write(".", { "shell.ts": "main" });
      const job = yield* fs.readFileString(path.join(import.meta.dirname, "job.sh"));
      yield* fs.writeFileString(
        at("job.sh"),
        job
          .replace(/^.*CapBnd.*$/m, "")
          .replaceAll("/sim/", `${at("sim")}/`)
          .replaceAll("/opt/", `${root}/`),
      );
      const start =
        'tar c -C "$1/commit" . | PATH="$1/bin:$PATH" bash "$1/job.sh" prepare demo-loop.ts demo-old.ts demo-tickets.ts';
      yield* run("bash", ["-c", start, "bash", root]);
      const placed = at("sim", "tree", "scripts", "iphone-pictures");
      const files: Record<string, string> = {};
      for (const name of (yield* fs.readDirectory(placed)).toSorted()) {
        files[name] = yield* fs.readFileString(path.join(placed, name));
      }
      assert.deepEqual(files, {
        "check.ts": "main",
        "demo-loop.ts": "commit",
        "demo-server.ts": "main",
        "demo-tickets.ts": "commit",
        "fingerprint.sh": "#!/bin/sh",
      });
    }).pipe(Effect.scoped),
  );

  linux("gate runs a pull request that moves an app's file to where files don't count", () =>
    Effect.gen(function* () {
      const ran = yield* gate({ changes: { "docs/a.ts": "as it was", "apps/mobile/a.ts": null } });
      assert.lengthOf(ran.statuses, 2);
      assert.lengthOf(inside(ran.podman), 2);
    }).pipe(Effect.scoped),
  );

  const service = (options: Parameters<typeof pictures>[1] = {}) =>
    pictures((_, head) => ["run", head, "--out", "GIVEN"], options);

  const WALKED = ["chats.png", "differs.txt", "log.txt", "status.txt", "walked.json"];
  linux("run walks a commit for the check service as gate does, and posts nothing", () =>
    Effect.gen(function* () {
      const ran = yield* service({
        changes: {
          "apps/mobile/a.ts": "changed",
          "scripts/iphone-pictures/steps/gen-1.json": "[]",
        },
        artifacts: [artifact(7, "main"), artifact(9, "rain"), artifact(11, "another-branch")],
      });
      assert.equal(ran.exitCode, 0, ran.stderr);
      assert.include(inside(ran.podman)[1], `check ${ran.head} 9000`);
      assert.deepEqual(ran.steps, ["gen-1.json"]);
      assert.deepEqual(ran.given, WALKED);
      // So a folder whose copy was cut off never passes for a whole walk.
      assert.equal(ran.collected.at(-1), "./walked.json");
      assert.deepEqual(ran.statuses, []);
      assert.match(ran.folders.join(), /-gate-pr7-/);
      const compared = ran.podman.find((call) => call.includes("compare.ts"));
      assert.include(compared, "--network none --cap-drop all --read-only --user sim");
      assert.notInclude(compared, ":/sim");
      assert.deepEqual(ran.leftOver, []);
    }).pipe(Effect.scoped),
  );

  const TOO_BUSY = "The machine was too busy to start a phone. Start it again later";
  for (const [how, options, code, files, walks] of [
    ["missed steps", { checkExit: 4, againExit: 4, status: "Missed 1 of 44 steps" }, 1, WALKED, 3],
    // Without status.txt the service says that it couldn't run.
    [
      "a walk that broke off",
      { checkExit: 1, status: "" },
      1,
      ["chats.png", "differs.txt", "log.txt"],
      2,
    ],
    ["no build of its native parts", { artifacts: [] }, 3, [], 1],
    ["no build yet, tried again", { artifacts: [], prepared: true }, 3, [], 0],
    ["too little memory", { memory: "MemAvailable: 20971519 kB" }, 4, [], 0],
    ["a machine too busy for a phone", { checkExit: 1, status: TOO_BUSY }, 4, [], 2],
    ["another run", { busy: true }, 5, [], 0],
    [
      "a fork's head",
      { pull: { head: { sha: "f".repeat(40), ref: "main", repo: { id: 2 } } } },
      1,
      [],
      0,
    ],
    ["a closed pull request", { pull: { state: "closed" } }, 1, [], 0],
  ] as const) {
    linux(`run tells the check service of ${how}`, () =>
      Effect.gen(function* () {
        const ran = yield* service(options);
        assert.equal(ran.exitCode, code, ran.stderr);
        assert.deepEqual(ran.given, [...files]);
        assert.lengthOf(inside(ran.podman), walks);
        assert.deepEqual(ran.statuses, []);
        assert.notInclude(ran.podman, "sleep 30");
      }).pipe(Effect.scoped),
    );
  }

  linux("run compares with the newest walk that passed and whose head has merged", () =>
    Effect.gen(function* () {
      const merged = "20270102-021646-gate-pr193-10b91e41c5";
      const passed = '{"missed":[]}';
      const ran = yield* service({
        walks: {
          "20270101-000000-gate-pr193-10b91e41c5": passed,
          [merged]: passed,
          // Broke off, was cut short, missed a step, is of an older head, and is no pull request's.
          "20270102-030000-gate-pr193-10b91e41c5": undefined,
          "20270102-031000-gate-pr193-10b91e41c5": '{"missed":[',
          "20270102-032000-gate-pr193-10b91e41c5": '{"missed":[{"step":"duo-open rain"}]}',
          "20270102-040000-gate-pr193-249494d221": passed,
          "20270102-050000-10b91e41c5": passed,
        },
      });
      assert.equal(ran.exitCode, 0, ran.stderr);
      assert.equal(ran.mains, merged);
      assert.notInclude(ran.folders, merged);
      assert.equal((yield* service()).mains, "");
    }).pipe(Effect.scoped),
  );

  for (const [what, changes, code] of [
    ["can't change the apps", { "docs/a.md": "a", "apps/mobile/a.test.ts": "a" }, 0],
    ["can", { "docs/a.md": "a", "apps/mobile/a.ts": "changed" }, 3],
    ["isn't on main's own list", { "scripts/iphone-pictures/cannot-change-the-apps.txt": "**" }, 3],
  ] as const) {
    linux(`skip says so of a commit that ${what}`, () =>
      Effect.gen(function* () {
        const ran = yield* pictures((_, head) => ["skip", head], { changes });
        assert.equal(ran.exitCode, code, ran.stderr);
        assert.deepEqual([...ran.podman, ...ran.statuses], []);
      }).pipe(Effect.scoped),
    );
  }

  linux("skip doesn't take a commit it can't find for one that can change the apps", () =>
    Effect.gen(function* () {
      const ran = yield* pictures(() => ["skip", "deadbeef00"]);
      assert.equal(ran.exitCode, 1);
    }).pipe(Effect.scoped),
  );

  linux("gate waits for free memory before it starts anything", () =>
    Effect.gen(function* () {
      const ran = yield* gate({ memory: "MemAvailable: 20971519 kB" });
      assert.equal(ran.exitCode, 0, ran.stderr);
      const waited = ran.podman.indexOf("sleep 30");
      assert.isAbove(waited, 0);
      assert.isBelow(waited, ran.podman.indexOf(inside(ran.podman)[0]!));
    }).pipe(Effect.scoped),
  );

  linux("a signal while it waits for another run ends all of it and leaves that run alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
      const at = (name: string) => path.join(root, name);
      const text = yield* fs.readFileString(path.join(import.meta.dirname, "pictures.sh"));
      // `begin` alone, in a script that has the rest of it: no command is given.
      yield* fs.writeFileString(at("run.sh"), text.replace(/^command=[^]*/m, "begin wait\n"));
      yield* fs.writeFileString(at("podman"), `#!/bin/sh\necho "$*" >> "${at("podman.log")}"\n`, {
        mode: 0o755,
      });
      yield* fs.writeFileString(at("gh"), "#!/bin/sh\n", { mode: 0o755 });
      const signal = `
        cd "$1" && git init --quiet . && mkdir home && exec 8> home/lock && flock 8
        PATH="$1:$PATH" IPHONE_PICTURES_HOME="$1/home" bash run.sh 2> said 8>&- &
        run=$!
        until flock=$(pgrep --parent "$run" --exact flock); do sleep 0.1; done
        kill "$run"
        status=0; wait "$run" || status=$?
        sleep 0.2
        ! kill -0 "$flock" 2> /dev/null || echo "flock is left"
        echo "$status"`;
      const { stdout } = yield* run("timeout", ["20", "bash", "-c", signal, "bash", root]);
      assert.equal(stdout.trim(), "143");
      assert.isFalse(yield* fs.exists(at("podman.log")));
    }).pipe(Effect.scoped),
  );

  linux("the container's job starts check.ts with flags it takes, on both walks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
      const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
      for (const folder of ["bin", "sim/out", "sim/tree/apps/mobile/node_modules/.bin"]) {
        yield* fs.makeDirectory(at(folder), { recursive: true });
      }
      yield* fs.symlink(path.join(import.meta.dirname, ".."), at("sim", "tree", "scripts"));
      const job = yield* fs.readFileString(path.join(import.meta.dirname, "job.sh"));
      yield* fs.writeFileString(
        at("job.sh"),
        job
          .replace(/^.*CapBnd.*$/m, "")
          .replaceAll("/sim/", `${at("sim")}/`)
          .replaceAll("/in/", `${at("in")}/`),
      );
      const program = (file: string, text: string) =>
        fs.writeFileString(at(file), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
      yield* program("bin/unzip", `mkdir -p "\${@: -1}/V3.app"`);
      yield* program("sim/tree/apps/mobile/node_modules/.bin/expo", "");
      // Only check.ts runs for real.
      yield* program("bin/node", `[[ $1 != */check.ts ]] || PATH=\${PATH#*:} exec node "$@"`);

      // With no folder for its demo server each phone stops at once, so every step is missed.
      const start =
        'PATH="$1/bin:$PATH" HOME="$1/home" TMPDIR="$1/none" exec bash "$1/job.sh" "$2" a b';
      const walk = (name: string) =>
        run("bash", ["-c", start, "bash", root, name], { allowExit: [0, 1, 4] }).pipe(
          Effect.flatMap(({ exitCode, stderr }) =>
            fs.readFileString(at("sim", "out", "status.txt")).pipe(
              Effect.orElseSucceed(() => stderr),
              Effect.map((status) => ({ exitCode, status })),
            ),
          ),
        );
      const first = yield* walk("check");
      assert.match(first.status, /^Missed (\d+) of \1 steps: duo-folded chats/);
      assert.equal(first.exitCode, 4);
      const second = yield* walk("again");
      assert.match(second.status, /^Missed (\d+) of \1 steps, also when tried again: /);
      assert.equal(second.exitCode, 4);
    }).pipe(Effect.scoped),
  );
});
