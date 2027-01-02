const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { readWorkspace } = require("./ci-changes.cjs");
const { JOBS, leftOut } = require("./fork-ci-jobs.cjs");

const root = path.resolve(__dirname, "../..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/fork-ci.yml"), "utf8");
const jobs = Object.fromEntries(
  workflow
    .split(/^jobs:\n/m)[1]
    .split(/^(?=  \w+:\n)/m)
    .flatMap((block) => {
      const id = /^  (\w+):\n/.exec(block)?.[1];
      return id ? [[id, block]] : [];
    }),
);
/** The shell of a job's step, by the step's name. */
const script = (job, step) =>
  jobs[job]
    .split(`- name: ${step}\n`)[1]
    .split(/^ {8}run: \|\n/m)[1]
    .split(/^ {0,9}\S/m)[0]
    .replace(/^ {10}/gm, "");
const bash = (text, options) =>
  spawnSync("bash", ["-e", "-c", text], { encoding: "utf8", ...options });
const temporary = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-ci-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
};
const ran = (...files) => JOBS.filter((job) => !leftOut(files).includes(job)).sort();

const BUILT = ["android_connections", "android_x86_64", "build", "connections"];
const SERVER = [...BUILT, "test", "test_loop", "test_server"];
const EXAMPLES = {
  "the web app": [["apps/web/src/main.tsx"], ["build", "connections", "test", "test_web"]],
  "the boxes": [["loop/boxes/src/launch.rs"], ["loop_box"]],
  "the update command": [["loop/update/v3studio-update"], ["loop_box", "test_loop"]],
  "the warden": [["loop/warden/src/main.rs"], ["loop_box", "rust"]],
  "the cards the warden shares with the apps": [
    ["loop/warden/tests/login-cards.json"],
    ["loop_box", "rust", "test", "test_loop", "test_server"],
  ],
  "the store of logins": [["loop/vault/src/uses.rs"], ["rust"]],
  "the loop's workflows": [["loop/workflows/ticket.ts"], ["test_loop"]],
  "a workflow file Loop Box reads": [["loop/workflows/lib/rootCard.ts"], ["loop_box", "test_loop"]],
  "the owner's own checks": [["loop/checks/loop_checks.py"], ["test"]],
  "the server": [["apps/server/src/server.ts"], SERVER],
  "the phone app": [
    ["apps/mobile/src/App.tsx"],
    ["android", "android_connections", "android_x86_64", "test"],
  ],
  "the phone app's Kotlin": [
    ["apps/mobile/modules/t3-terminal/android/src/main/java/Terminal.kt"],
    ["android", "android_connections", "android_x86_64", "mobile_lint", "test"],
  ],
  "the desktop app": [["apps/desktop/src/main.ts"], ["build", "connections", "test"]],
  "a crate of the apps": [
    ["native/resource-monitor/src/main.rs"],
    ["mobile_lint", "release_smoke", "rust"],
  ],
  "what every app uses": [
    ["packages/contracts/src/workflow.ts"],
    JOBS.filter((job) => !["loop_box", "rust"].includes(job)).sort(),
  ],
  "what the web and phone apps share": [
    ["packages/client-runtime/src/state/threadStream.ts"],
    JOBS.filter(
      (job) => !["loop_box", "mobile_lint", "release_smoke", "rust"].includes(job),
    ).sort(),
  ],
  "the chats the checks on the built apps open": [
    ["scripts/fixtures/desktop-launch/statev2.sqlite"],
    [...BUILT, "mobile_lint", "release_smoke"],
  ],
  "what runs the server's tests": [
    ["scripts/test-cached.ts"],
    [...BUILT, "mobile_lint", "release_smoke", "test_server"],
  ],
  "the terminal library the apps build in": [
    ["native/libghostty-vt/include/ghostty/vt/terminal.h"],
    ["android", ...BUILT, "test", "test_web"],
  ],
  "a licence the apps show": [
    ["apps/web/src/components/files/office/LICENSE.opencode"],
    ["android", ...BUILT, "test", "test_web"],
  ],
  "the device tools' versions, which the apps show with their licences": [
    ["apps/server/src/device/deviceToolVersions.json"],
    ["android", ...SERVER],
  ],
  "the iPhone pictures": [
    ["scripts/iphone-pictures/pictures.sh"],
    ["mobile_lint", "release_smoke"],
  ],
  "a check on the built apps": [
    ["scripts/runtime-connection-check.ts"],
    [...BUILT, "mobile_lint", "release_smoke"],
  ],
  "the hosts the apps may reach": [
    ["docs/privacy/outbound-hosts.json"],
    ["android_connections", "android_x86_64", "build", "connections"],
  ],
  "the nightly workflow in the docs": [["docs/operations/10_aristotle-nightly.md"], ["test_loop"]],
  documentation: [["docs/user/install.md", "README.md", "loop/SECURITY-REVIEW.md"], []],
  "Knip's settings": [["knip.jsonc"], []],
  "two places": [
    ["loop/vault/src/uses.rs", "apps/web/src/main.tsx"],
    ["build", "connections", "rust", "test", "test_web"],
  ],
};
for (const [what, [files, expected]] of Object.entries(EXAMPLES)) {
  test(`a change to ${what} runs ${expected.join(", ") || "only what every change runs"}`, () => {
    assert.deepEqual(ran(...files), expected);
  });
}

test("the workflows, lockfile, shared build files and files no rule names run every job", () => {
  for (const file of [
    ".github/workflows/fork-ci.yml",
    ".github/workflows/android-apk.yml",
    ".github/scripts/fork-ci-jobs.cjs",
    ".github/actions/setup-ci-deps/action.yml",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "apps/web/package.json",
    "apps/web/deps/pierre-words.tgz",
    "apps/mobile/deps/react-native-screens.tgz",
    "tsconfig.base.json",
    "vite.config.ts",
    "assets/prod/new.png",
    "loop/new-folder/file.rs",
    "loop/new-file.sh",
    "native/new-crate/src/main.rs",
    "a-new-file",
  ]) {
    assert.deepEqual(leftOut([file, "apps/web/src/main.tsx"]), [], file);
  }
  assert.deepEqual(leftOut(null), []);
});

test("Loop Box runs on every file it checks out, and checks out no other of the loop's", (t) => {
  const patterns = /sparse-checkout: \|\n((?: {12}.*\n)+)/.exec(jobs.loop_box)[1];
  const dir = temporary(t);
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "loop"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  fs.writeFileSync(path.join(dir, "patterns"), patterns.replace(/^ +/gm, ""));
  const checkedOut = new Set(
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "core.excludesFile=patterns",
        "check-ignore",
        "--no-index",
        "-z",
        "--stdin",
      ],
      { encoding: "utf8", input: files.join("\0"), env: { ...process.env, GIT_DIR: init(dir) } },
    ).split("\0"),
  );
  for (const file of files) {
    // The package's manifest, which runs every job.
    if (file === "loop/workflows/package.json") continue;
    assert.equal(ran(file).includes("loop_box"), checkedOut.has(file), file);
  }
});

function init(dir) {
  execFileSync("git", ["init", "--quiet", dir]);
  return path.join(dir, ".git");
}

// No package.json tells upstream's map of an import by path, so the rules have to.
test("a file that another package's code names by its path runs that package's tests", () => {
  const packages = readWorkspace();
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ":!.repos"], {
    encoding: "utf8",
    maxBuffer: 2 ** 26,
  }).split("\0");
  const tracked = new Set(files);
  const testsOf = { t3: "test_server", "@t3tools/web": "test_web" };
  testsOf["@t3tools/loop-workflows"] = "test_loop";
  const missed = new Set();
  let named = 0;
  for (const file of files.filter((name) => /\.[cm]?[jt]sx?$/.test(name))) {
    const owner = packages.find(({ dir }) => file.startsWith(`${dir}/`));
    // Test Scripts runs on every change.
    if (owner === undefined || owner.name === "@t3tools/scripts") continue;
    const text = fs.readFileSync(path.join(root, file), "utf8");
    for (const [, climbing] of text.matchAll(/["'`]((?:\.\.\/)+[^"'`\s?#]+)["'`?#]/g)) {
      const other = path.posix.join(path.posix.dirname(file), climbing);
      if (!tracked.has(other) || other.startsWith(`${owner.dir}/`)) continue;
      named++;
      const job = testsOf[owner.name] ?? "test";
      if (leftOut([other], packages).includes(job)) missed.add(`${other}: ${job}, for ${file}`);
    }
  }
  assert.ok(named > 100, `${named} found`);
  assert.deepEqual([...missed], []);
});

test("each job the rules name waits for Changes and goes by its own name there, and no other", () => {
  for (const [id, block] of Object.entries(jobs)) {
    const condition = `    if: \${{ !contains(fromJSON(needs.changes.outputs.left_out), '${id}') }}\n`;
    assert.equal(block.includes(condition), JOBS.includes(id), id);
    assert.equal(/^ {4}needs: (changes|\[changes, .*\])$/m.test(block), JOBS.includes(id), id);
  }
  for (const id of JOBS) assert.ok(jobs[id], id);
  // A job that waits for another can't run without it.
  assert.match(jobs.android_connections, /needs: \[changes, android_x86_64\]/);
  for (const [files] of Object.values(EXAMPLES)) {
    const needed = ran(...files);
    assert.ok(!needed.includes("android_connections") || needed.includes("android_x86_64"));
  }
});

test("Check waits for every job but the builds no merge needs", () => {
  const needs = /needs:\s*\[([^\]]+)\]/.exec(jobs.check)[1].match(/\w+/g);
  const others = ["check", "release_build", "simulator_build"];
  assert.deepEqual(
    needs.sort(),
    Object.keys(jobs)
      .filter((id) => !others.includes(id))
      .sort(),
  );
});

test("Check passes a skipped job only when Changes left it out", () => {
  const passes = (results, left = "[]") => {
    const needs = { changes: { result: "success", outputs: { left_out: left } } };
    for (const [id, result] of Object.entries(results)) needs[id] = { ...needs[id], result };
    const text = script("check", "Require every job to pass, or to be left out");
    return bash(text, { env: { ...process.env, RESULTS: JSON.stringify(needs) } }).status === 0;
  };
  assert.ok(passes({ lint: "success", loop_box: "success" }));
  assert.ok(passes({ lint: "success", loop_box: "skipped" }, '["loop_box"]'));
  assert.ok(!passes({ lint: "success", loop_box: "skipped" }));
  assert.ok(!passes({ lint: "success", loop_box: "skipped" }, '["loop_boxes"]'));
  assert.ok(!passes({ lint: "success", loop_box: "failure" }, '["loop_box"]'));
  assert.ok(!passes({ lint: "cancelled" }));
  assert.ok(!passes({ changes: "failure", loop_box: "skipped" }, null));
  assert.ok(!passes({ changes: "failure", loop_box: "skipped" }, '["loop_box"]'));
});

test("Changes compares a merge with main alone, and leaves nothing out anywhere else", (t) => {
  const dir = temporary(t);
  const git = (...args) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (message) => (git("add", "-A"), git("commit", "--quiet", "-m", message));
  const copied = ["pnpm-workspace.yaml", ".github/scripts/fork-ci-jobs.cjs"];
  copied.push(
    ".github/scripts/ci-changes.cjs",
    "apps/web/package.json",
    "apps/mobile/package.json",
  );
  init(dir);
  for (const file of copied) write(file, fs.readFileSync(path.join(root, file), "utf8"));
  for (const parent of ["infra", "packages"]) write(`${parent}/.keep`, "");
  write("loop/boxes/a.rs", "some text that is long enough to count as the same file\n");
  commit("main");
  git("branch", "-M", "main");
  git("checkout", "--quiet", "-b", "change");
  write("apps/web/a.ts", "a");
  commit("first");
  write("docs/a.md", "a");
  commit("second");
  git("checkout", "--quiet", "main");
  write("apps/mobile/b.ts", "another pull request's");
  commit("main moved");
  git("merge", "--quiet", "--no-ff", "-m", "merge", "change");

  const picks = (intoMain) => {
    const output = path.join(dir, ".git/output");
    fs.writeFileSync(output, "");
    const env = { ...process.env, INTO_MAIN: intoMain, RUNNER_TEMP: path.join(dir, ".git") };
    const ended = bash(script("changes", "Pick the jobs"), {
      cwd: dir,
      env: { ...env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: "" },
    });
    assert.equal(ended.status, 0, ended.stderr);
    return JSON.parse(/^left_out=(.*)\n$/.exec(fs.readFileSync(output, "utf8"))[1]);
  };
  // Of both the change's commits, and nothing of what main has gained.
  assert.deepEqual(picks("true"), leftOut(["apps/web/a.ts", "docs/a.md"]));
  assert.deepEqual(picks("false"), []);
  // A file moved out of a folder changes that folder.
  git("checkout", "--quiet", "change");
  git("mv", "loop/boxes/a.rs", "docs/a.rs");
  commit("moved");
  git("checkout", "--quiet", "main");
  git("merge", "--quiet", "--no-ff", "-m", "merge", "change");
  assert.ok(!picks("true").includes("loop_box"));
  // Not a merge, so what it would be compared with isn't main.
  git("checkout", "--quiet", "change");
  assert.deepEqual(picks("true"), []);
});

test("only the simulator build may start on an event, when a pull request is marked ready", (t) => {
  const dir = temporary(t);
  const at = path.join(dir, ".github/workflows");
  fs.mkdirSync(at, { recursive: true });
  const own = fs.readFileSync(path.join(root, ".github/workflows/simulator-build.yml"), "utf8");
  const allows = (name, text) => {
    for (const file of fs.readdirSync(at)) fs.rmSync(path.join(at, file));
    fs.writeFileSync(path.join(at, name), text);
    const guard = script("workflows", "Require upstream's workflows to start by hand only");
    return bash(guard, { cwd: dir }).status === 0;
  };
  assert.ok(allows("simulator-build.yml", own));
  assert.ok(allows("other.yml", "on: workflow_dispatch\njobs: {}\n"));
  assert.ok(!allows("other.yml", own));
  const types = "types: [ready_for_review]";
  assert.ok(own.includes(types));
  assert.ok(
    !allows("simulator-build.yml", own.replace(types, "types: [ready_for_review, opened]")),
  );
  assert.ok(!allows("simulator-build.yml", own.replace(`    ${types}\n`, "")));
  assert.ok(
    !allows("simulator-build.yml", own.replace("  workflow_call:", "  push:\n  workflow_call:")),
  );
});
