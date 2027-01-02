// Which Fork CI jobs a pull request can leave out: those whose files are as they are on main, where
// every job runs. This is the one place that says which files a job reads; ci-changes.cjs, upstream's,
// says which packages a file reaches. A file that neither names runs every job, and so does a job
// that isn't here. Given no list of changed files, it leaves nothing out.
const fs = require("node:fs");
const { decide, readWorkspace } = require("./ci-changes.cjs");

const BUILT = ["build", "connections", "android_x86_64", "android_connections"];

// The jobs a change to a package, or to one it uses, runs. Any other package runs Test.
const PACKAGE_JOBS = {
  "@t3tools/desktop": ["test", "build", "connections"],
  "@t3tools/web": ["test", "build", "connections", "test_web"],
  // The loop's tests import the server's source, and the phone's app talks to the built server.
  t3: ["test", ...BUILT, "test_server", "test_loop"],
  "@t3tools/mobile": ["test", "android", "android_x86_64", "android_connections"],
  // The server's tests and the loop's import its source by path.
  "@t3tools/client-runtime": ["test", "test_server", "test_loop"],
  "@t3tools/loop-workflows": ["test_loop"],
  // Test Scripts reads the whole repository, so it runs on every change, as Lint and Privacy do.
  "@t3tools/scripts": [],
};

// Files the jobs read beyond their own packages.
const FILE_JOBS = [
  // Loop Box checks out these alone, so a file missing here is missing there too.
  [/^loop\/(boxes|update|warden)\//, ["loop_box"]],
  [/^loop\/workflows\/lib\/(briefs|projectCard|rootCard)\.ts$/, ["loop_box"]],
  [/^loop\/(vault|warden)\//, ["rust"]],
  [/^loop\/warden\/tests\/[^/]+\.json$/, ["test", "test_loop", "test_server"]],
  [/^loop\/update\//, ["test_loop"]],
  [/^loop\/checks\//, ["test"]],
  // A web test holds the Studio chat's names of the settings equal to their pages'.
  [/^apps\/server\/src\/studio\/settings(List|Words)\.ts$/, ["test_web"]],
  [/^docs\/privacy\//, BUILT],
  // The phone app's C++ includes its headers.
  [/^native\/libghostty-vt\//, ["android", "android_x86_64", "android_connections"]],
  // Each app's build lists the licences of what it uses: the files third-party-licenses.config.json
  // names, and the versions of the device tools.
  [/\/(LICENSE(\.[^/]+)?|deviceToolVersions\.json)$/, ["android", ...BUILT]],
  [/^docs\/operations\/10_aristotle-nightly\.md$/, ["test_loop"]],
  // What the builds and their checks run from scripts/, whose lib/ upstream's map covers.
  [/^scripts\/(?![^/]*\.test\.ts$)[^/]+$/, BUILT],
  [/^scripts\/fixtures\//, BUILT],
  [/^scripts\/test-cached\.ts$/, ["test_server"]],
  [/^scripts\/android-connection-check\//, ["android_x86_64", "android_connections"]],
];
// What upstream's map doesn't know: the loop's folders without a package, which the list above names,
// and two files that none of these jobs reads.
const OURS = /^(loop\/((boxes|checks|update|vault|warden)\/|SECURITY-REVIEW\.md$)|knip\.jsonc$)/;

// Packages kept in the repository, which every install reads. Upstream's map knows the phone app's.
const EVERY_JOB = /^apps\/web\/deps\//;

const JOBS = [
  ...new Set([
    ...Object.values(PACKAGE_JOBS).flat(),
    "rust",
    "loop_box",
    "mobile_lint",
    "release_smoke",
  ]),
];

/** The ids of the jobs that `files` can't affect; null is a change nobody could list. */
function leftOut(files, packages = readWorkspace()) {
  if (files === null) return [];
  const { affected, everything, outputs } = decide(
    files.filter((file) => !OURS.test(file)),
    packages,
    false,
  );
  if (everything || files.some((file) => EVERY_JOB.test(file))) return [];
  const needed = new Set([
    ...affected.flatMap((name) => PACKAGE_JOBS[name] ?? ["test"]),
    ...FILE_JOBS.flatMap(([pattern, jobs]) =>
      files.some((file) => pattern.test(file)) ? jobs : [],
    ),
    ...(outputs.rust ? ["rust"] : []),
    // True for a change to the scripts or to a package they use, and Mobile Lint's is one of them.
    ...(outputs.release_smoke ? ["release_smoke", "mobile_lint"] : []),
    ...(outputs.mobile_native ? ["mobile_lint"] : []),
  ]);
  return JOBS.filter((job) => !needed.has(job));
}

function main([list]) {
  const files = list ? fs.readFileSync(list, "utf8").split("\0").filter(Boolean) : null;
  const jobs = leftOut(files);
  const text =
    jobs.length > 0
      ? `Left out, as nothing these jobs read differs from main: ${jobs.join(", ")}.`
      : "Every job runs.";
  console.log(process.env.GITHUB_ACTIONS ? `::notice title=Jobs::${text}` : text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `left_out=${JSON.stringify(jobs)}\n`);
  }
}

module.exports = { JOBS, leftOut };

if (require.main === module) main(process.argv.slice(2));
