// Ubuntu packages for a project's own workspace: Ubuntu's list of them, a search in it, and what a
// repository's files install. All of it only suggests: the build asks Ubuntu's signed archive itself
// (`loop/boxes/packages.sh`), and takes nothing but names.
import * as NodeStream from "node:stream";
import type * as NodeStreamWeb from "node:stream/web";
import * as NodeZlib from "node:zlib";

import type {
  PACKAGE_SEARCH_STEP,
  PACKAGE_SEARCH_WORKFLOW,
  PackageSearchResult,
} from "@t3tools/contracts/projectSetup";

import { isPackage, MOST, showsAsWritten } from "./projectCard.ts";
import { asked, type QuotedFile, readWhole } from "./projectFacts.ts";
import * as programs from "./projectPrograms.ts";
import { Tool } from "./projectSchemas.ts";

/** Ubuntu's archive as it was at a time, by that time: what `add-packages` builds from too. */
export const ARCHIVE = "https://snapshot.ubuntu.com/ubuntu";
const PARTS = ["noble", "noble-updates", "noble-security"].flatMap((suite) =>
  ["main", "universe"].map((component) => `dists/${suite}/${component}/binary-amd64/Packages.gz`),
);
const READ_MS = 5 * 60_000;

/** Each package's name, with the one line Ubuntu has on it. */
type Index = ReadonlyMap<string, string>;

const readPart = async (url: string, into: Map<string, string>) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(READ_MS) });
  if (!response.ok || response.body === null) throw new Error("no list");
  // Ubuntu's files are several gzip streams in a row, which `DecompressionStream` refuses.
  const text = NodeStream.pipeline(
    NodeStream.Readable.fromWeb(response.body as NodeStreamWeb.ReadableStream),
    NodeZlib.createGunzip(),
    // The loop below gets the error too.
    () => {},
  ).setEncoding("utf8");
  let left = "";
  let name = "";
  for await (const chunk of text) {
    const lines = (left + String(chunk)).split("\n");
    left = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("Package: ")) {
        name = line.slice("Package: ".length);
        if (isPackage(name) && !into.has(name)) into.set(name, "");
      } else if (line.startsWith("Description: ") && into.get(name) === "") {
        into.set(name, line.slice("Description: ".length, 220));
      }
    }
  }
};

/** The newest list read, kept while the server runs: some 10 MB, and 25 MB to fetch. */
let kept: { readonly from: string; readonly index: Promise<Index> } | undefined;

/** Ubuntu's list at the archive's state `snapshot`. */
export const readIndex = (archive: string, snapshot: string): Promise<Index> => {
  const from = `${archive}/${snapshot}`;
  if (kept?.from === from) return kept.index;
  const into = new Map<string, string>();
  const index = Promise.all(PARTS.map((part) => readPart(`${from}/${part}`, into))).then(
    () => into,
    () => {
      if (kept?.index === index) kept = undefined;
      throw new Error("Ubuntu's list of packages can't be read now");
    },
  );
  kept = { from, index };
  return index;
};

const FOUND = 50;
/** The packages with every word of `query` in their name or line, the closest name first. */
export const search = (index: Index, query: string): PackageSearchResult => {
  const text = query.trim().toLowerCase();
  if (text === "") return { packages: [], more: false };
  const words = text.split(/\s+/);
  const rank = (name: string, summary: string) => {
    if (name === text) return 0;
    if (name.startsWith(text)) return 1;
    if (words.every((word) => name.includes(word))) return 2;
    const all = `${name} ${summary.toLowerCase()}`;
    return words.every((word) => all.includes(word)) ? 3 : undefined;
  };
  const found = [...index]
    .flatMap(([name, summary]) => {
      const at = rank(name, summary);
      return at === undefined ? [] : [{ name, summary, at }];
    })
    .toSorted((a, b) => a.at - b.at || a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
  return {
    packages: found.slice(0, FOUND).map(({ name, summary }) => ({ name, summary })),
    more: found.length > FOUND,
  };
};

const Found = Schema.Struct({
  packages: Schema.Array(Schema.Struct({ name: Schema.String, summary: Schema.String })),
  more: Schema.Boolean,
}) satisfies Codec<PackageSearchResult>;
const SEARCH: typeof PACKAGE_SEARCH_WORKFLOW = "loop-package-search";
const LOOK: typeof PACKAGE_SEARCH_STEP = "search";

/** `loop-package-search`: one search, whose step holds what it found; null when it couldn't look. */
export const packageSearch = (archive: string = ARCHIVE) =>
  T3.workflow(
    SEARCH,
    {
      version: 1,
      title: "Find a tool for a project's workspace",
      description: "Looks in Ubuntu's list of packages. It changes nothing.",
      payload: Schema.Struct({
        query: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(60)),
      }),
      returns: Schema.Void,
      listed: "background",
    },
    Effect.fn(function* ({ query }) {
      yield* T3.step(
        LOOK,
        { returns: Schema.NullOr(Found), label: { title: "Looking in Ubuntu's list" } },
        asked(async () => {
          const snapshot = (await programs.list())?.packages?.snapshot;
          return snapshot === undefined ? null : search(await readIndex(archive, snapshot), query);
        }).pipe(Effect.orElseSucceed(() => null)),
      );
      // The server keeps every completed run for good, but only the newest of the skipped ones.
      return yield* T3.skip("A search, whose answer the setup page has read");
    }),
  );

const VARIABLE = /\$\{\{[^}]*\}\}|\$\{[^}]*\}|\$\w+/g;
const PRINTED = /\$\(([^()]*)\)/g;
/** A line for each command, with lines that go on in the next one joined. */
const commandsIn = (text: string) =>
  text
    .replace(/\\\r?\n\s*/g, " ")
    // A folded block of YAML is one line, as far as its lines are further in than its key.
    .replace(
      /^( *)(-? *run: *)>[-+]? *\n((?:\1 +.*\n?|[ \t]*\n)+)/gm,
      (_, indent: string, key: string, block: string) =>
        `${indent}${key}${block.replace(/\s*\n\s*/g, " ").trim()}\n`,
    )
    .split("\n")
    .map((line) => line.replace(/(?:^|\s)#.*$/, "").replace(VARIABLE, "..."))
    // What a command prints for another one is a command of its own.
    .flatMap((line) => [
      line.replace(PRINTED, "..."),
      ...[...line.matchAll(PRINTED)].map(([, command = ""]) => command),
    ])
    .flatMap((line) => line.split(/&&|\|\||[;|]/));
/** Of text a person reads, what is a command: code in a line, and lines that begin with one. */
const codeIn = (text: string) =>
  [
    ...[...text.matchAll(/`([^`\n]+)`/g)].map(([, code]) => code),
    ...text
      .replace(/\\\r?\n\s*/g, " ")
      .split("\n")
      .filter(
        (line) => !line.includes("`") && /^\s*(?:[$#>] +)?(?:sudo +)?apt(?:-get)? /.test(line),
      )
      .map((line) => line.replace(/^\s*[$#>] +/, "")),
  ].join("\n");

const wordsOf = (command: string) =>
  command
    .split(/\s+/)
    .map((word) => word.replace(/^["'(]+|["'),]+$/g, ""))
    .filter((word) => word !== "");
/** The names after a program's `install`: no option or the word that `-o` and such take, and no variable. */
const named = (words: ReadonlyArray<string>, takes: RegExp) =>
  words.filter(
    (word, at) => !word.startsWith("-") && word !== "..." && !takes.test(words[at - 1] ?? ""),
  );

const aptIn = (words: ReadonlyArray<string>) => {
  const program = words.findIndex((word) => /^(?:.*\/)?(?:apt|apt-get|aptitude)$/.test(word));
  const verb = program < 0 ? -1 : words.indexOf("install", program);
  if (verb < 0) return [];
  const rest = words.slice(verb + 1);
  const end = rest.findIndex((word) => /^\d?[<>&]/.test(word));
  return named(end < 0 ? rest : rest.slice(0, end), /^(?:-o|-t|-c|--option|--target-release)$/)
    .filter((word) => !word.endsWith(".deb"))
    .map((word) => word.replace(/[=:/].*$/, ""));
};

/** Programs that fetch a tool by name, which isn't Ubuntu's. */
const OTHERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["pip", /\b(?:pip3?|pipx|uv tool) install (.+)/],
  ["npm", /\bnpm (?:install|i|add) (?=(?:.* )?(?:-g|--global)\b)(.+)/],
  ["npm", /\b(?:pnpm|yarn) (?:global )?add (?=(?:.* )?(?:-g|--global)\b)(.+)/],
  ["cargo", /\bcargo install (.+)/],
  ["go", /\bgo install (.+)/],
  ["gem", /\bgem install (.+)/],
  ["snap", /\bsnap install (.+)/],
];
const SHORT = 80;
/** An address without what an app would make a link of. */
const addressOf = (url: string) => {
  const bare = url.replace(/^\w+:\/\/(?:[^/@]*@)?(?:www\.)?/, "").replace(/[?#].*$/, "");
  const [host = "", ...path] = bare.replace(/\/+$/, "").split("/");
  return bare.length <= SHORT ? [host, ...path].join("/") : `${host}/.../${path.at(-1) ?? ""}`;
};
const othersIn = (command: string): ReadonlyArray<string> => {
  const action = /\buses: *["']?([\w.-]+\/(?:setup|install)-[\w.-]+)/.exec(command)?.[1];
  const words = wordsOf(command);
  const archive = words.indexOf("add-apt-repository");
  const urls = /\b(?:curl|wget|git clone|dpkg|apt|apt-get|gh)\b/.test(command)
    ? (command.match(/\bhttps?:\/\/[^\s"'<>)\\]+/g) ?? [])
    : [];
  return [
    ...(action === undefined ? [] : [`${action} (GitHub action)`]),
    ...(archive < 0 ? [] : named(words.slice(archive + 1), /^$/).slice(0, 1)),
    ...urls.map(addressOf),
    ...OTHERS.flatMap(([by, pattern]) => {
      const rest = pattern.exec(command)?.[1];
      return rest === undefined
        ? []
        : named(
            wordsOf(rest),
            /^(?:-r|--requirement|-e|--editable|-c|--constraint|--version|--git|--path)$/,
          )
            .filter((word) => !/^[.<>&]|^\d?>/.test(word))
            .map((word) => `${word} (${by})`);
    }),
  ];
};

/** The input `packages` of an action that installs them with apt. */
const byAction = (text: string) =>
  [
    ...text.matchAll(
      /\buses: *["']?[\w.-]+\/[\w.-]*apt[\w.-]*@.*\n(?:(?! *- ).*\n){0,8}? *packages: *([^>|\n]+)/g,
    ),
  ].flatMap(([, names = ""]) => wordsOf(names.replace(/(?:^|\s)#.*$/, "")));

/** The names a file installs with apt, and what a CI file gets from elsewhere, as it says it. */
export const installsIn = ({ path, text }: Pick<QuotedFile, "path" | "text">) => {
  const ci = /\.ya?ml$/.test(path);
  const commands = commandsIn(/\.md$|README/i.test(path) ? codeIn(text) : text);
  return {
    packages: [
      ...new Set([
        ...commands.flatMap((command) => aptIn(wordsOf(command))),
        ...(ci ? byAction(text) : []),
      ]),
    ],
    others: ci ? [...new Set(commands.flatMap(othersIn))] : [],
  };
};

/** What a project's files say about packages, against Ubuntu's list and its workspace. */
export const Packages = Schema.Struct({
  /** Ubuntu's, which the workspace lacks. */
  tools: Schema.Array(Tool),
  /** What its CI gets that is no package of Ubuntu's. */
  others: Schema.Array(Schema.String),
});
export type Packages = typeof Packages.Type;

const NOTED = 12;
/** `drafted` are the names a model picked, which count only when Ubuntu has them. */
export const packagesFrom = (
  files: ReadonlyArray<Pick<QuotedFile, "path" | "text">>,
  drafted: ReadonlyArray<Tool>,
  index: Pick<Index, "has">,
  installed: ReadonlySet<string>,
): Packages => {
  const tools = new Map<string, Tool>();
  const others = new Set<string>();
  const add = (tool: Tool) => {
    if (!index.has(tool.name) || installed.has(tool.name)) return;
    const had = tools.get(tool.name);
    // A model's reason says what it is for. A rule's only says where the name stands.
    if (had === undefined || had.by === "rules") tools.set(tool.name, tool);
  };
  const ci = ({ path }: { readonly path: string }) => /\.ya?ml$/.test(path);
  for (const file of files.toSorted((a, b) => Number(ci(b)) - Number(ci(a)))) {
    const found = installsIn(file);
    const where = showsAsWritten(file.path) ? file.path : "one of its files";
    for (const name of found.packages) {
      if (index.has(name)) {
        if (!tools.has(name)) add({ name, why: `Installed in ${where}.`, by: "rules" });
      } else if (ci(file)) others.add(name);
    }
    for (const other of found.others) others.add(other);
  }
  for (const tool of drafted) add(tool);
  return {
    tools: [...tools.values()].slice(0, MOST.packages),
    others: [...others].filter((text) => showsAsWritten(text)).slice(0, NOTED),
  };
};

/** Reads all of that for a commit, inside a step. */
export const findPackages = async (given: {
  readonly archive: string;
  readonly snapshot: string;
  readonly repo: string;
  readonly head: string;
  readonly workspace: string | null;
  readonly drafted: ReadonlyArray<Tool>;
}): Promise<Packages> => {
  const { archive, snapshot, repo, head, workspace, drafted } = given;
  const [index, files, installed] = await Promise.all([
    readIndex(archive, snapshot),
    readWhole(repo, head),
    workspace === null ? [] : programs.packagesOf(workspace),
  ]);
  return packagesFrom(files, drafted, index, new Set(installed));
};
