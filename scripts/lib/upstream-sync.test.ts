import { assert, describe, it } from "@effect/vitest";

import {
  branchProblems,
  conflicts,
  continuedLine,
  expandBraces,
  identityLines,
  KEPT_OUT_CANDIDATE,
  keptOut,
  mentionsKeptOut,
  startsAsAllowed,
  startsByHandOnly,
  syncSection,
  unlinked,
  workflowTriggers,
} from "./upstream-sync.ts";

describe("workflowTriggers", () => {
  it("reads an inline trigger and drops its comment", () => {
    assert.deepStrictEqual(
      workflowTriggers("name: CI\n\non: workflow_dispatch # Fork: by hand\n"),
      ["workflow_dispatch"],
    );
  });

  it("reads a block's keys and stops at the next top-level key", () => {
    const text = [
      "on:",
      "  # comment",
      "  pull_request:",
      "    branches: [main]",
      "  workflow_dispatch:",
      "jobs:",
      "  push:",
    ].join("\n");
    assert.deepStrictEqual(workflowTriggers(text), ["pull_request", "workflow_dispatch"]);
  });
});

describe("startsByHandOnly", () => {
  it("allows workflow_dispatch and workflow_call", () => {
    assert.isTrue(startsByHandOnly("on:\n  workflow_dispatch:\n  workflow_call:\njobs: {}\n"));
  });

  it("rejects a workflow that also starts on push, or has no on: block", () => {
    assert.isFalse(startsByHandOnly("on:\n  push:\n  workflow_dispatch:\n"));
    assert.isFalse(startsByHandOnly("on: [push]\n"));
    assert.isFalse(startsByHandOnly("name: x\njobs: {}\n"));
  });
});

describe("startsAsAllowed", () => {
  const ready = (types: string) =>
    `on:\n  pull_request:\n    types: [${types}]\n  workflow_call:\njobs: {}\n`;

  it("lets only marking a pull request ready start the simulator build, and nothing else", () => {
    assert.isTrue(startsAsAllowed("simulator-build.yml", ready("ready_for_review")));
    assert.isFalse(startsAsAllowed("simulator-build.yml", ready("ready_for_review, opened")));
    assert.isFalse(startsAsAllowed("simulator-build.yml", "on:\n  pull_request:\njobs: {}\n"));
    assert.isFalse(startsAsAllowed("ci.yml", ready("ready_for_review")));
  });
});

describe("identityLines", () => {
  const line = (path: string, text: string) => ({ path, line: 1, text });

  it("finds upstream's app id, scheme, home folder and service name", () => {
    const found = identityLines([
      line("apps/desktop/src/app.ts", 'const id = "com.t3tools.t3code";'),
      line("packages/shared/src/remote.ts", "const url = `t3code://pair`;"),
      line("scripts/scenarios/x.e2e.ts", 'await device.openLink("t3code-dev://settings");'),
      line("apps/server/src/config.ts", 'NodePath.join(home, ".t3")'),
      line("docs/user/install.md", "Data lives in ~/.t3/userdata."),
      line("scripts/install.sh", "systemctl --user stop t3code.service"),
      line("apps/desktop/src/app/userData.ts", 'const profile = "t3code-v2";'),
      line("apps/desktop/package.json", '"productName": "T3 Code (Beta)"'),
      line("apps/server/src/cloud/names.ts", 'nightly: "T3 Code (Nightly)",'),
      line("apps/web/src/brand.ts", 'export const PRODUCT_NAME = "V3 Studio";'),
      line("apps/web/src/c.ts", 'const tool = "t3code-lint";'),
    ]);
    assert.deepStrictEqual(
      found.map(({ path }) => path),
      [
        "apps/desktop/src/app.ts",
        "packages/shared/src/remote.ts",
        "scripts/scenarios/x.e2e.ts",
        "apps/server/src/config.ts",
        "docs/user/install.md",
        "scripts/install.sh",
        "apps/desktop/src/app/userData.ts",
        "apps/desktop/package.json",
        "apps/server/src/cloud/names.ts",
      ],
    );
  });

  it("leaves package scopes, other dot-t3 names and the lockfile alone", () => {
    const found = identityLines([
      line("apps/web/src/a.ts", 'import { x } from "@t3tools/shared";'),
      line("apps/web/src/b.ts", 'const file = "notes.t3";'),
      line("pnpm-lock.yaml", "  com.t3tools.t3code: 1.0.0"),
    ]);
    assert.deepStrictEqual(found, []);
  });
});

describe("conflicts", () => {
  it("names each conflicted file once, by which sides changed it", () => {
    const output = [
      "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      "100644 aaaa 1\tboth.ts",
      "100644 bbbb 2\tboth.ts",
      "100644 cccc 3\tboth.ts",
      "100644 aaaa 1\tgone-here.ts",
      "100644 cccc 3\tgone-here.ts",
      "100644 aaaa 1\tgone-upstream.ts",
      "100644 bbbb 2\tgone-upstream.ts",
      "100644 bbbb 2\tnew.ts",
      "100644 cccc 3\tnew.ts",
    ].join("\n");
    assert.deepStrictEqual(conflicts(output), [
      { path: "both.ts", kind: "changed on both sides" },
      { path: "gone-here.ts", kind: "deleted by the fork, changed upstream" },
      { path: "gone-upstream.ts", kind: "changed by the fork, deleted upstream" },
      { path: "new.ts", kind: "added on both sides" },
    ]);
  });

  it("finds none in a clean merge's output", () => {
    assert.deepStrictEqual(conflicts("4b825dc642cb6eb9a060e54bf8d69288fbee4904\n"), []);
  });
});

describe("keptOut", () => {
  it("finds the docs and marketing apps, the AUR packaging and the app-link files, and not their namesakes", () => {
    assert.deepStrictEqual(
      keptOut([
        "apps/docs/package.json",
        "apps/docs",
        "apps/docs-old/x.ts",
        "apps/marketing/scripts/copy-docs.mjs",
        "apps/marketing-site/x.ts",
        "packaging/aur/t3code-bin/PKGBUILD",
        "packaging/aurora",
        ".github/workflows/publish-aur.yml",
        "scripts/aur-release.test.ts",
        "apps/web/public/.well-known/assetlinks.json",
        "apps/web/public/.well-known-old/x.json",
        "",
      ]),
      [
        "apps/docs/package.json",
        "apps/docs",
        "apps/marketing/scripts/copy-docs.mjs",
        "packaging/aur/t3code-bin/PKGBUILD",
        ".github/workflows/publish-aur.yml",
        "scripts/aur-release.test.ts",
        "apps/web/public/.well-known/assetlinks.json",
      ],
    );
  });

  it("finds T3 Tools' relay service and its workflows, and not the fork's own", () => {
    assert.deepStrictEqual(
      keptOut([
        "infra/relay/package.json",
        "infra/relay-old/x.ts",
        "infra/task-cache/package.json",
        ".github/workflows/deploy-relay.yml",
        ".github/workflows/relay-preview.yml",
        ".github/workflows/relay-preview-cleanup.yml",
        ".github/workflows/desktop-macos-preview.yml",
        ".github/workflows/desktop-macos-preview-publish.yml",
        ".github/workflows/release-desktop.yml",
      ]),
      [
        "infra/relay/package.json",
        ".github/workflows/deploy-relay.yml",
        ".github/workflows/relay-preview.yml",
        ".github/workflows/relay-preview-cleanup.yml",
        ".github/workflows/desktop-macos-preview.yml",
        ".github/workflows/desktop-macos-preview-publish.yml",
      ],
    );
  });

  it("finds upstream's state-key stack, and not the task cache it seals", () => {
    assert.deepStrictEqual(
      keptOut([
        "infra/state-key/package.json",
        "infra/state-key",
        "infra/state-key-old/x.ts",
        "infra/task-cache/alchemy.run.ts",
      ]),
      ["infra/state-key/package.json", "infra/state-key"],
    );
  });

  it("finds the Nitro app, its TestFlight workflow and its build-number script, and not the Expo app", () => {
    assert.deepStrictEqual(
      keptOut([
        "apps/mobile-nitro/package.json",
        "apps/mobile-nitro",
        "apps/mobile-nitro-old/x.ts",
        "apps/mobile/package.json",
        ".github/workflows/mobile-nitro-cd.yml",
        ".github/workflows/mobile-dev-client.yml",
        ".github/scripts/asc-next-build-number.mjs",
        ".github/scripts/asc-next-build-number.test.mjs",
      ]),
      [
        "apps/mobile-nitro/package.json",
        "apps/mobile-nitro",
        ".github/workflows/mobile-nitro-cd.yml",
        ".github/scripts/asc-next-build-number.mjs",
        ".github/scripts/asc-next-build-number.test.mjs",
      ],
    );
  });
});

describe("expandBraces", () => {
  it("expands lists as bash does, nested or in a row, and leaves braces without a comma", () => {
    assert.deepEqual(expandBraces("a{b,c}d").toSorted(), ["abd", "acd"]);
    assert.deepEqual(expandBraces("a{b,{c,d}}e").toSorted(), ["abe", "ace", "ade"]);
    assert.deepEqual(expandBraces("{a,b}{c,}").toSorted(), ["a", "ac", "b", "bc"]);
    assert.deepEqual(expandBraces("${x}/{y}"), ["${x}/{y}"]);
    assert.deepEqual(expandBraces("{a{b,c}").toSorted(), ["{ab", "{ac"]);
    assert.deepEqual(expandBraces("a{b,c"), ["a{b,c"]);
  });

  it("reads escapes and early closing braces as bash does", () => {
    assert.deepEqual(expandBraces("apps/{web\\},docs}").toSorted(), ["apps/docs", "apps/web\\}"]);
    assert.deepEqual(expandBraces("apps/{web},docs}").toSorted(), ["apps/docs", "apps/web}"]);
    assert.deepEqual(expandBraces("a{b},c}d").toSorted(), ["ab}d", "acd"]);
    assert.deepEqual(expandBraces("{a},{b,c}").toSorted(), ["{a},b", "{a},c"]);
    assert.deepEqual(expandBraces("a{b\\,c,d}").toSorted(), ["ab\\,c", "ad"]);
    assert.deepEqual(expandBraces("a\\{b,c}"), ["a\\{b,c}"]);
    assert.deepEqual(expandBraces("a\\\\{b,c}").toSorted(), ["a\\\\b", "a\\\\c"]);
    assert.deepEqual(expandBraces("x{{a},b}y").toSorted(), ["xby", "x{a}y"]);
    assert.deepEqual(expandBraces("{{a,b}").toSorted(), ["{a", "{b"]);
  });

  it("expands sequences, and leaves a word that would make thousands of words", () => {
    assert.deepEqual(expandBraces("do{c..c}s"), ["docs"]);
    assert.deepEqual(expandBraces("a{1..3}b"), ["a1b", "a2b", "a3b"]);
    assert.deepEqual(expandBraces("{a..e..2}"), ["a", "c", "e"]);
    assert.deepEqual(expandBraces("{01..3}"), ["01", "02", "03"]);
    assert.deepEqual(expandBraces("{a..c},docs}"), ["a,docs}", "b,docs}", "c,docs}"]);
    assert.deepEqual(expandBraces("{1..100000}"), ["{1..100000}"]);
    assert.deepEqual(expandBraces("{9007199254740992..9007199254740993}"), [
      "9007199254740992",
      "9007199254740993",
    ]);
    assert.deepEqual(expandBraces("{9223372036854775807..9223372036854775808}x"), [
      "{9223372036854775807..9223372036854775808}x",
    ]);
    assert.deepEqual(expandBraces("{-9223372036854775808..-9223372036854775807}"), [
      "-9223372036854775808",
      "-9223372036854775807",
    ]);
    assert.deepEqual(expandBraces("a{1..3..9223372036854775808}"), [
      "a{1..3..9223372036854775808}",
    ]);
    assert.deepEqual(expandBraces("{+1..3..+2}"), ["1", "3"]);
    for (const word of [
      "do{c..e..-9223372036854775808}s",
      "x{1..3..-9223372036854775808}y",
      "x{-1..9223372036854775806..4611686018427387904}y",
      "x{9223372036854775806..0..4611686018427387904}y",
      "x{-9223372036854775808..-2..4611686018427387904}y",
      "x{0..4294967296}y",
    ])
      assert.deepEqual(expandBraces(word), [word]);
    assert.deepEqual(expandBraces("x{e..c..-9223372036854775808}y"), ["xey"]);
    assert.deepEqual(expandBraces("x{0..9223372036854775806..4611686018427387904}y"), [
      "x0y",
      "x4611686018427387904y",
    ]);
    assert.deepEqual(expandBraces("x{0..-9223372036854775807..4611686018427387904}y"), [
      "x0y",
      "x-4611686018427387904y",
    ]);
    assert.deepEqual(expandBraces("apps/{{0..4294967296},docs}"), [
      "apps/{0..4294967296}",
      "apps/docs",
    ]);
    const twelve = "{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}{s,t}{u,v}{w,x}";
    assert.lengthOf(expandBraces(twelve), 4096);
    assert.deepEqual(expandBraces(`${twelve}{y,z}`), [`${twelve}{y,z}`]);
    assert.lengthOf(expandBraces("apps/{{1..45}{1..46},d}ocs"), 2071);
  });
});

describe("continuedLine", () => {
  it("joins the lines a backslash continues onto, as bash does", () => {
    const lines = ["cd apps/market\\", "ing && \\", "pnpm build", "next"];
    assert.equal(continuedLine(lines, 0), "cd apps/marketing && pnpm build");
    assert.equal(continuedLine(lines, 2), "pnpm build");
    assert.equal(continuedLine(["a\\\\", "b"], 0), "a\\\\");
    assert.equal(continuedLine(["a\\"], 0), "a\\");
    assert.isTrue(mentionsKeptOut(continuedLine(lines, 0)));
  });
});

describe("mentionsKeptOut", () => {
  const candidate = new RegExp(KEPT_OUT_CANDIDATE);
  // A line the check counts, which its `git grep` must also find.
  const counts = (text: string) => {
    assert.isTrue(mentionsKeptOut(text), text);
    assert.isTrue(candidate.test(text), text);
  };

  it("finds the docs app's build step, package and path", () => {
    for (const text of [
      '"build": "astro build && node scripts/copy-docs.mjs"',
      'dependsOn: ["@t3tools/docs#build"],',
      '    "apps/docs": {',
      '  "apps/docs/package.json",',
      "  apps/docs:",
      "cd apps/docs && astro build",
      "apps/docs",
    ])
      counts(text);
  });

  it("finds T3 Tools' relay service, its package and the workflows kept out with it", () => {
    for (const text of [
      "        working-directory: infra/relay",
      "          install-args: --filter=t3code-relay...",
      "        run: pnpm -C infra/relay deploy",
      '  applyTo: "{infra/relay/src,apps/server/src/cloud}/**/*.ts",',
      "    uses: ./.github/workflows/deploy-relay.yml",
      "    uses: ./.github/workflows/relay-preview-cleanup.yml",
      "    uses: ./.github/workflows/desktop-macos-preview-publish.yml",
    ])
      counts(text);
  });

  it("finds upstream's state-key stack by path and package", () => {
    for (const text of [
      "  infra/state-key:",
      '    "infra/state-key": {',
      "cd infra/state-key",
      "vp run --filter @t3tools/state-key deploy",
    ])
      counts(text);
  });

  it("finds the marketing package and path, and the AUR workflow and packaging", () => {
    for (const text of [
      "          install-args: --filter=@t3tools/marketing...",
      '"build:marketing": "vp run --filter @t3tools/marketing build",',
      "    uses: ./.github/workflows/publish-aur.yml",
      "        run: packaging/aur/scripts/release.sh",
      '    "apps/marketing": {',
      '  "apps/marketing/package.json",',
      "  apps/marketing:",
      '          "apps/marketing/src/lib/tweets.ts",',
      "        working-directory: ./apps/marketing",
      "        run: pnpm --dir=apps/marketing build",
      "  cd ./apps/docs && astro build",
      "        run: cd apps/marketing; pnpm build",
      "        run: cd apps/marketing&&pnpm build",
      "(cd apps/docs)",
      "vp run --filter=apps/marketing... build",
      "vp run --filter ./apps/marketing... build",
      "    paths: [apps/marketing]",
      "dirs=(apps/marketing apps/docs)",
      "    paths: [apps/docs,apps/marketing]",
      "cp -r {apps/docs,apps/marketing} out/",
      'volumes: ["./x:apps/marketing"]',
      "pnpm -Capps/marketing build",
      "pnpm -C./apps/docs build",
      "cat x|apps/docs/build.sh",
      "build>apps/marketing/out.txt",
      "pnpm --filter=...@t3tools/docs build",
      "Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`).",
      "vp run --filter apps/{docs,marketing}... build",
      "cd apps/{docs,web} && pnpm build",
      "cp -r ./apps/{marketing,web} out/",
      "vp run --filter apps/{{web,mobile},docs}... build",
      "cp -r apps/{web,{marketing,mobile}} out/",
      "cp -r apps/{web,docs/package.json} out/",
      "vp run --filter=@t3tools/{web,marketing} build",
      "cp apps/{web,docs}{,-site}/x.ts out/",
      "cp -r apps/{d,}ocs out/",
      "cp -r apps/{web\\},docs} out/",
      "cp -r apps/{web},docs} out/",
      "cp -r apps/\\docs out/",
      "cp -r apps/do{c..c}s out/",
      "cp -r apps/d\\ocs out/",
      "vp run --filter @t3tools/market\\ing build",
      "packaging/a\\ur/scripts/release.sh",
      "cp -r apps/{{1..45}{1..46},d}ocs out/",
      "cp -r apps/{{9007199254740992..9007199254740992},docs} out/",
      "cp -r apps/{{0..4294967296},docs} out/",
      'dependsOn: ["@t3tools/marketing"],',
      "packaging/aur",
    ])
      counts(text);
  });

  it("finds the Nitro app's package and path, its workflow and script, and the Nitro packages", () => {
    for (const text of [
      "  - apps/mobile-nitro/Modules/*",
      "          install-args: --filter=@t3tools/mobile-nitro...",
      '    "apps/mobile-nitro": {',
      "          path: apps/mobile-nitro/Modules/T3Markdown/vendor",
      "    uses: ./.github/workflows/mobile-nitro-cd.yml",
      "        run: node --test .github/scripts/asc-next-build-number.test.mjs",
      "  nitro-ui-bundler@0.3.0: patches/nitro-ui-bundler@0.3.0.patch",
      "  - nitro-ui-core@0.3.0",
      '    "nitro-ui-renderer": "0.3.0",',
      "  - nitro-hermes@0.3.0",
      "  - nitro-hermes-darwin-arm64@0.0.0-g26fbb82fad39d9d06901adb1d6d630dacc84c877.b3bb940fc2ef06cd7",
      "  - nitro-mmkv@0.3.0",
      '    "nitro-networking": "0.3.0",',
    ])
      counts(text);
  });

  it("finds the app-link files and Vercel's rewrite for them", () => {
    for (const text of [
      '      "/.well-known/apple-app-site-association.json",',
      "apps/web/public/.well-known/assetlinks.json",
      "cp -r public/.well-known dist/",
      "cp -r apps/web/public/.well-known;",
    ])
      counts(text);
  });

  it("passes a path that only starts the same", () => {
    for (const text of [
      '["/repo/apps/docs", Atom.make(null)]',
      '"apps/docs-old/x.ts"',
      "  apps/docs-site:",
      '"@t3tools/marketingkit"',
      '"@t3tools/marketing-kit"',
      '"@t3tools/docs_old"',
      '"apps/marketing-site/x.ts"',
      "packaging/aurora",
      "packaging/aur-old/PKGBUILD",
      '"apps/web/public/.well-known-old/x.json"',
      '"apps/docs.bak/x.ts"',
      '"@t3tools/marketing.kit"',
      "packaging/aur.old/PKGBUILD",
      "apps/marketing.v2/x.ts",
      "    paths: [apps/docs-site, apps/marketing_old]",
      "dirs=(apps/docs.bak)",
      "apps/{web,mobile}/vercel.ts",
      "apps/{web,docs-site}/x.ts",
      "apps/{marketing2,web}/x.ts",
      "apps/{web,mobile}/a.ts,docs/b.md",
      "apps/{{web,mobile},docs-site}/x.ts",
      "apps/{web,docs}-site/x.ts",
      "apps/{web,marketing}.bak/x.ts",
      "apps/{docs,web}_old/x.ts",
      "apps/{web,docs}{-site,.bak}/x.ts",
      "apps/{web,{marketing,mobile}-x}/x.ts",
      "apps/{web, docs}/x.ts",
      "cp -r apps/{web,}{},docs} out/",
      "cp -r apps/{a..c},docs} out/",
      "cp -r apps/docs{foo}/x.ts out/",
      "cp -r apps/do{c..e..-9223372036854775808}s out/",
      "apps/marketing{1}/x.ts",
      "cp -r apps/{web,docs}} out/",
      "@t3tools/marketing{x}",
      "x{apps/docs}/y",
      "../myapps/docs/x.ts",
      "https://example.com/apps/marketing",
      "verify `https://<frontend-api>/.well-known/apple-app-site-association` includes the team",
      "fetch(`${origin}/.well-known/t3/environment`)",
      'import * as RelayClient from "@t3tools/shared/relayClient";',
      "apps/server/src/relay/HeldHooksWaker.ts",
      "infra/relay-old/x.ts",
      "../../infra/relay/src/hooks/HookForwarder.ts",
      "infra/state-key-old/x.ts",
      "upstream's state-key stack",
      'kmsKeyId: "alias/t3code-alchemy-state"',
      "relay_client_tracing: false",
      '"react-native-nitro-modules": "0.37.2",',
      '"generate:nitro": "cd modules/t3-highlights && nitrogen",',
      "apps/mobile/src/lib/mobileTheme.ts",
      '"@t3tools/mobile": "workspace:*",',
      "apps/mobile-nitro-old/x.ts",
    ])
      assert.isFalse(mentionsKeptOut(text), text);
  });
});

describe("unlinked", () => {
  it("keeps every number from linking, in or out of code", () => {
    assert.strictEqual(
      unlinked("see #12 and `x (#3)`, not # 4 or a#"),
      "see # 12 and `x (# 3)`, not # 4 or a#",
    );
  });
});

describe("branchProblems", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40)) as [
    string,
    string,
    string,
    string,
  ];

  it("finds upstream's commits, merges and messages with a number", () => {
    const log = [
      `${a}\0${b}\0Sync upstream t3code main at ${c}\n\x1e`,
      `${b}\0${c} ${d}\0Merge branch 'main'\n\x1e`,
      `${c}\0${d}\0feat: upstream's own (#123)\n\x1e`,
      `${d}\0${a}\0fix: the issue from PR #4\n\x1e`,
    ].join("\n");
    assert.deepStrictEqual(branchProblems(log, new Set([c])), [
      { commit: b, problem: "a merge" },
      { commit: c, problem: "upstream's own commit" },
      { commit: c, problem: "its message has a `#` number" },
      { commit: d, problem: "its message has a `#` number" },
    ]);
  });

  it("passes the fork's own commits", () => {
    assert.deepStrictEqual(branchProblems(`${a}\0${b}\0fix: one thing\n\x1e\n`, new Set()), []);
  });
});

describe("syncSection", () => {
  it("keeps an added line's PR number from linking", () => {
    const section = syncSection({
      sync: "a".repeat(40),
      parent: "d".repeat(40),
      previous: "b".repeat(40),
      upstream: "c".repeat(40),
      commits: 3,
      conflicts: [],
      keptOut: [],
      branch: [],
      workflows: [],
      identity: [{ path: "docs/x.md", line: 4, text: "See `~/.t3` (#123)." }],
    });
    assert.include(section, "- `docs/x.md:4`: `See '~/.t3' (# 123).`");
    assert.notInclude(section, "#123");
  });
});
