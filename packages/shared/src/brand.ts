/** The fork's own name. Builds put it wherever upstream's product name shows. */
export const PRODUCT_NAME = "V3 Studio";

/**
 * Where the fork differs from T3 Code to the OS, so both install side by side: app ids, URL
 * schemes, the home folder and background service names.
 */
export const APP_ID = "io.github.horststaley.v3studio";
export const APP_SCHEME = "v3studio";
export const HOME_DIRECTORY_NAME = ".v3studio";
/** The command in place of upstream's `t3`: its launcher, executable, npm package and archives. */
export const CLI_NAME = "v3studio";

/**
 * Upstream's name as builds replace it: with a plain space. Where it must stay, as in the
 * attribution below, write it with a no-break space (`T3\u00a0Code`).
 */
export const UPSTREAM_NAME = /T3\x20Code/g;

/**
 * Upstream's shorthand "T3" as text names the app with it, phrase by phrase, `{T3}` standing for it
 * so the renames, which also read this file, leave the list as it is. A bare "T3" is never renamed:
 * it is also code (`T3.workflow`, `-Namespace T3`) and T3 Tools' services (T3 Connect).
 */
export const UPSTREAM_SHORTHAND = [
  "{T3} thread",
  "{T3} home",
  "{T3} server",
  "{T3} Server",
  "{T3}'s",
  "{T3} process",
  "{T3} system footprint",
  "{T3} operations",
  "{T3} runtime",
  "{T3} environment",
  "{T3} backend",
  "{T3} tool",
  "{T3} MCP",
  "{T3} turn",
  "{T3} project file",
  "{T3} releases",
  "{T3} could",
  "{T3} cannot",
  "{T3} fetches",
  "{T3} shows",
  "{T3} wakes",
  "{T3} stops",
  "{T3} adds",
  "{T3} did not",
  "{T3} recorded",
  "{T3} linked",
  "{T3} links",
  "Restart {T3} to",
  "Restart {T3} and",
  "Start {T3} to",
  "Start {T3} once",
  "Run {T3} as",
  "run {T3} with",
];

/**
 * What, just before "T3", makes it part of a longer word or a compound: a letter of an alphabet that
 * spaces its words or a mark on one ("Cafe\u0301"), a digit, an underscore or any dash.
 */
export const JOINS_T3 = String.raw`\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}\p{N}_\p{Pd}\u00ad`;

const escapeRegExp = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Any phrase of `UPSTREAM_SHORTHAND`, never inside a word or a compound. */
export const SHORTHAND = new RegExp(
  `(?<![${JOINS_T3}])(?:${UPSTREAM_SHORTHAND.map((phrase) => escapeRegExp(phrase.replace("{T3}", "T3"))).join("|")})`,
  "gu",
);

/** "T3" that stays wherever text says it: T3 Tools' services and names code reads. */
export const KEPT_T3 = [
  "T3 Connect",
  "T3 Chat",
  "T3 Tools",
  "T3 Account",
  "T3 account",
  "T3 relay",
  "T3.workflow",
  "T3.settings",
  "T3.Env",
  "-Namespace T3",
  "T3-Head-Moved-At",
  "T3-Mode-Limit",
  "T3-Captured-At",
  "[!T3-INSIGHT-",
  "} = T3;",
];

/** Any of `KEPT_T3`, each whole, so new text such as "T3 Toolshed" isn't taken for "T3 Tools". */
export const KEPT_T3_NAME = new RegExp(
  KEPT_T3.map((kept) => escapeRegExp(kept) + (/\w$/.test(kept) ? "(?!\\w)" : "")).join("|"),
  "g",
);

/**
 * Any of `KEPT_T3` as a translation may write it: its words and marks with any run of spaces,
 * dashes or soft hyphens between them, or none ("T3-Connections", "T3\u00a0Connect", "}=T3 ;",
 * "T3\u2011Head\u2011Moved\u2011At"); each word but "T3" in any case ("T3-Relay", "T3 CONNECT");
 * and so any longer word it starts ("T3 Connects").
 */
export const KEPT_T3_STEM = new RegExp(
  KEPT_T3.map((kept) =>
    (kept.match(/\w+|[^\s\w-]/g) ?? [])
      .map((token) =>
        token === "T3" || !/^\w/.test(token)
          ? escapeRegExp(token)
          : token.replaceAll(
              /[a-z]/gi,
              (letter) => `[${letter.toUpperCase()}${letter.toLowerCase()}]`,
            ),
      )
      .join(String.raw`[\s\p{Pd}\u00ad]*`),
  ).join("|"),
  "gu",
);

/** Upstream's name where it must stay, as in the notice below. */
export const UPSTREAM_DISPLAY_NAME = "T3\u00a0Code";

/** Shown wherever the fork introduces itself, so nobody takes it for T3 Code. */
export const UNOFFICIAL_NOTICE = `${PRODUCT_NAME} is an unofficial fork based on the ${UPSTREAM_DISPLAY_NAME} source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.`;

/**
 * Upstream's command as text names it: `t3 up`, `` `t3` ``, `t3.exe`, `npx t3@latest`, `~/.local/bin/t3`,
 * `(t3 service protect)`, `install t3: …`. Only between spaces, quotes, slashes, an opening
 * parenthesis and punctuation that ends a phrase, so never inside a word, id or path (`t3code`,
 * `t3.json`, `t3-thread`, `refs/t3/`, `{t3:1}`) or code a string holds (`f(t3)`).
 */
export const UPSTREAM_COMMAND =
  /(?<=^|[\s`'"/\\(])t3(?=(?:\.(?:exe|cmd))?(?:$|[\s`'"@]|[.,:;!?](?!\w)))/g;

// Encoded data, where `/t3` can occur by chance.
export const ENCODED = /^(?:data:[^,]*,)?[\w+/=-]{64,}$/;

// Text that is only `t3`, perhaps with a mark after it: an id such as a git branch prefix, a
// credential owner or the `t3.` event namespace.
export const BARE_ID = /^t3[.,:;!?]?$/;

// Text where `t3` is upstream's branch prefix (`t3/add-search`) or T3 Chat, not the command.
export const NOT_COMMAND = /(?<![\w./-])t3\/[\w-]|\bt3 chat\b/i;

/**
 * Text with upstream's command renamed, unless the text is a bare id, is encoded data or names the
 * branch prefix or T3 Chat.
 */
function rebrandCommand(text: string): string {
  return BARE_ID.test(text) || ENCODED.test(text) || NOT_COMMAND.test(text)
    ? text
    : text.replace(UPSTREAM_COMMAND, CLI_NAME);
}

export function rebrandText(text: string): string {
  return rebrandCommand(
    text
      .replace(UPSTREAM_NAME, PRODUCT_NAME)
      .replace(SHORTHAND, (phrase) => phrase.replace("T3", PRODUCT_NAME)),
  );
}

/** A JSON-like value with `rename` applied to every string. */
function mapStrings<T>(value: T, rename: (text: string) => string): T {
  if (typeof value === "string") return rename(value) as T;
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, rename)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, mapStrings(entry, rename)]),
    ) as T;
  }
  return value;
}

/** A JSON-like value with the product renamed in every string. */
export function rebrandValue<T>(value: T): T {
  return mapStrings(value, rebrandText);
}

// Drive or root, or a Windows share. Paths name the user's folders, which keep their names.
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;

/** A build config with the product renamed in every string except absolute paths. */
export function rebrandConfig<T>(value: T): T {
  return mapStrings(value, (text) => (ABSOLUTE_PATH.test(text) ? text : rebrandText(text)));
}
