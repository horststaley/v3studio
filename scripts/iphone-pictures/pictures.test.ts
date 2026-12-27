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
  *enter.sh*" prepare") cat > /dev/null; echo ${FINGERPRINT} ;;
  *enter.sh*" check "*) echo "the walk's output"; exit "$CHECK_EXIT" ;;
  "volume exists "*) exit "$NO_DEVICES" ;;
  "info "*) echo / ;;
  *"--workdir /sim/out"*) cd "$FAKES/out" && sh -c "\${@: -1}" ;;
esac
`;
// Answers a list of artifacts through gh's own --jq, and a download with a file.
const GH = `#!/bin/bash
echo "$*" >> "$FAKES/gh.log"
case "$*" in
  *"/zip") echo zip ;;
  *"/commits/"*) echo "No commit found" >&2; exit 1 ;;
  *) jq --raw-output "\${@: -1}" "$FAKES/artifacts.json" ;;
esac
`;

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
  args: (commit: string) => ReadonlyArray<string>,
  { artifacts = [artifact(7, "main")], checkExit = 0, noDevices = 0, branchLikeIt = false } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
  const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
  const scripts = at("repo", "scripts", "iphone-pictures");
  for (const folder of [scripts, at("bin"), at("out")]) {
    yield* fs.makeDirectory(folder, { recursive: true });
  }
  yield* fs.copyFile(path.join(import.meta.dirname, "pictures.sh"), path.join(scripts, "run.sh"));
  yield* fs.writeFileString(
    at("repo", "package.json"),
    '{"engines":{"node":"26.0.0"},"packageManager":"pnpm@12.0.0"}',
  );
  yield* fs.writeFileString(at("out", "chats.png"), "picture");
  for (const link of ["log.txt", "link.png"]) {
    yield* fs.symlink(at("artifacts.json"), at("out", link));
  }
  yield* fs.writeFileString(at("artifacts.json"), encodeJson({ artifacts }));
  yield* fs.writeFileString(at("bin", "podman"), PODMAN, { mode: 0o755 });
  yield* fs.writeFileString(at("bin", "gh"), GH, { mode: 0o755 });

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

  // setsid: with no terminal, so nobody can be asked.
  const command = ["--wait", "bash", path.join(scripts, "run.sh"), ...args(commit)];
  const { stderr, exitCode } = yield* run("setsid", command, {
    env: {
      PATH: `${at("bin")}:/usr/local/bin:/usr/bin:/bin`,
      HOME: root,
      IPHONE_PICTURES_HOME: at("home"),
      FAKES: root,
      CHECK_EXIT: String(checkExit),
      NO_DEVICES: String(noDevices),
    },
    allowExit: [0, 1, 2, 3],
  });
  const lines = (file: string) =>
    fs.readFileString(at(file)).pipe(
      Effect.map((text) => text.trim().split("\n")),
      Effect.orElseSucceed((): string[] => []),
    );
  const saved = yield* fs
    .readDirectory(at("home", "pictures"), { recursive: true })
    .pipe(Effect.orElseSucceed((): string[] => []));
  const left = yield* fs.readDirectory(at("home")).pipe(Effect.orElseSucceed((): string[] => []));
  return {
    commit,
    stderr,
    exitCode,
    saved: saved.map((file) => path.basename(file)),
    leftOver: left.filter((name) => name.startsWith("work.")),
    podman: yield* lines("podman.log"),
    gh: yield* lines("gh.log"),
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
      assert.include(ran.gh[0], `name=simulator-${FINGERPRINT}`);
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
});
