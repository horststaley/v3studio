import { describe, expect, it } from "@effect/vitest";

import "./globals.ts";
import { installsIn, packagesFrom, search } from "../lib/projectPackages.ts";

const CI = ".github/workflows/ci.yml";
const inCi = (text: string) => installsIn({ path: CI, text });

describe("what a project's files install", () => {
  it.each<[string, string, ReadonlyArray<string>]>([
    ["one line", "- run: sudo apt-get install -y xvfb libgtk-4-dev", ["xvfb", "libgtk-4-dev"]],
    [
      "lines joined with a backslash, and a comment",
      "  run: |\n    sudo apt-get update && sudo apt-get install -y --no-install-recommends \\\n      xvfb \\\n      xauth  # for the tests\n    make\n",
      ["xvfb", "xauth"],
    ],
    [
      "a folded block",
      "      - run: >-\n          sudo apt-get install -y\n          xvfb\n          xauth\n      - run: make test\n",
      ["xvfb", "xauth"],
    ],
    ["options with a word of their own", "apt-get -y install -t noble -o A=b g++", ["g++"]],
    ["a version, an architecture, quotes", `apt install "gcc=4:13" 'libc6:i386'`, ["gcc", "libc6"]],
    ["what comes after it", "apt install xvfb > /dev/null; echo done", ["xvfb"]],
    [
      "an action that installs them",
      "- uses: awalsh123/cache-apt-pkgs-action@v1\n  with:\n    packages: xvfb xauth # make them all\n    version: 1\n",
      ["xvfb", "xauth"],
    ],
    ["no install", "apt-get update\napt-get remove xvfb\necho apt install", []],
  ])("reads %s", (_, text, packages) => {
    expect(inCi(text).packages).toEqual(packages);
  });

  it("reads a README's commands, and not its sentences", () => {
    const text =
      "Install the tools with `sudo apt install xvfb` on Ubuntu.\n\n    $ sudo apt-get install \\\n        xauth\n\nWe apt install nothing else for you.\n";
    expect(installsIn({ path: "README.md", text })).toEqual({
      packages: ["xvfb", "xauth"],
      others: [],
    });
  });

  it("names what its CI gets from elsewhere", () => {
    const text = `
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - run: curl -fsSL https://www.example.com/tools/v\${{ env.V }}/lint.tar.gz?x=1 | tar xz
      - run: |
          sudo add-apt-repository -y ppa:made/up
          wget -q "https://example.org/a.deb" -O a.deb
          sudo apt-get install ./a.deb
          pip install -r requirements.txt
          pip install meson==1.4
          npm ci
          npm install -g prettier
          sudo apt-get install $(cat packages.txt) $EXTRA
          LINT=$(curl -s https://example.org/latest)
    `;
    expect(inCi(text)).toEqual({
      packages: [],
      others: [
        "actions/setup-node (GitHub action)",
        "example.com/tools/v.../lint.tar.gz",
        "ppa:made/up",
        "example.org/a.deb",
        "meson==1.4 (pip)",
        "prettier (npm)",
        "example.org/latest",
      ],
    });
  });

  it("keeps what Ubuntu has and the workspace lacks, with a model's reason before a rule's", () => {
    const by = "model" as const;
    const found = packagesFrom(
      [
        { path: "README.md", text: "`apt install xvfb nonsense`" },
        { path: CI, text: "- run: apt-get install git xvfb xauth made-up-$V -y" },
      ],
      [
        { name: "xauth", why: "The tests open a window.", by },
        { name: "libgtk-4-dev", why: "It is built with GTK 4.", by },
        { name: "invented", why: "It isn't there.", by },
      ],
      new Set(["git", "xvfb", "xauth", "libgtk-4-dev"]),
      new Set(["git"]),
    );
    expect(found).toEqual({
      tools: [
        { name: "xvfb", why: "Installed in .github/workflows/ci.yml.", by: "rules" },
        { name: "xauth", why: "The tests open a window.", by },
        { name: "libgtk-4-dev", why: "It is built with GTK 4.", by },
      ],
      others: ["made-up-..."],
    });
  });
});

describe("the search in Ubuntu's list", () => {
  const index = new Map([
    ["libgtk-4-dev", "development files for the GTK library"],
    ["gtk-doc-tools", "GTK+ documentation tools"],
    ["gtk", "made up"],
    ["xvfb", "Virtual Framebuffer 'fake' X server"],
    ...Array.from({ length: 60 }, (_, at) => [`font-${at}`, "a font"] as const),
  ]);
  const names = (query: string) => search(index, query).packages.map(({ name }) => name);

  it("puts the closest name first, and looks in what each one is", () => {
    expect(names(" GTK ")).toEqual(["gtk", "gtk-doc-tools", "libgtk-4-dev"]);
    expect(names("gtk dev")).toEqual(["libgtk-4-dev"]);
    expect(names("framebuffer")).toEqual(["xvfb"]);
    expect(search(index, "(none").packages).toEqual([]);
    expect(search(index, "  ")).toEqual({ packages: [], more: false });
  });

  it("gives at most 50, and says that there are more", () => {
    expect(search(index, "font")).toMatchObject({ more: true });
    expect(names("font")).toHaveLength(50);
    expect(search(index, "gtk").more).toBe(false);
  });
});
