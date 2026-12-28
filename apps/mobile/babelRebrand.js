// The swaps packages/shared/src/brand.ts makes in the web, desktop and server bundles (upstream's
// name, its "T3" in listed phrases, its command), written out because Babel loads plain CommonJS
// (babelRebrand.test.ts checks they match). A no-break space keeps the name: `T3\u00a0Code`.
const UPSTREAM_NAME = /T3\x20Code/g;
const PRODUCT_NAME = "V3 Studio";
const UPSTREAM_COMMAND = /(?<=^|[\s`'"/\\(])t3(?=(?:\.(?:exe|cmd))?(?:$|[\s`'"@]|[.,:;!?](?!\w)))/g;
const ENCODED = /^(?:data:[^,]*,)?[\w+/=-]{64,}$/;
const BARE_ID = /^t3[.,:;!?]?$/;
const NOT_COMMAND = /(?<![\w./-])t3\/[\w-]|\bt3 chat\b/i;
const CLI_NAME = "v3studio";
const UPSTREAM_SHORTHAND = [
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
const JOINS_T3 = String.raw`\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}\p{N}_\p{Pd}\u00ad`;
const SHORTHAND = new RegExp(
  `(?<![${JOINS_T3}])(?:${UPSTREAM_SHORTHAND.map((phrase) => phrase.replace("{T3}", "T3").replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
  "gu",
);

// A bare `t3` names an id, except as JSX text, where it is the command shown.
const rename = (value, jsxText = false) => {
  const named = value
    .replace(UPSTREAM_NAME, PRODUCT_NAME)
    .replace(SHORTHAND, (phrase) => phrase.replace("T3", PRODUCT_NAME));
  if ((BARE_ID.test(named) && !jsxText) || ENCODED.test(named) || NOT_COMMAND.test(named)) {
    return named;
  }
  return named.replace(UPSTREAM_COMMAND, CLI_NAME);
};

module.exports = function rebrand({ types }) {
  const visitor = {
    StringLiteral(path) {
      const renamed = rename(path.node.value);
      if (renamed !== path.node.value) path.replaceWith(types.stringLiteral(renamed));
    },
    // Renamed from the cooked text, so an escape such as `\t3` (a tab, then 3) is never read as `t3`.
    TemplateElement(path) {
      const { cooked } = path.node.value;
      if (cooked == null) return;
      const renamed = rename(cooked);
      if (renamed === cooked) return;
      const raw = renamed.replace(/\\|`|\$\{/g, (match) => `\\${match}`);
      path.node.value = { raw, cooked: renamed };
    },
    JSXText(path) {
      const renamed = rename(path.node.value, true);
      if (renamed !== path.node.value) path.replaceWith(types.jsxText(renamed));
    },
  };
  return {
    name: "t3code-rebrand",
    visitor: {
      // On exit, once GT has hashed each message from its original English.
      Program: { exit: (path) => path.traverse(visitor) },
    },
  };
};

module.exports.swaps = {
  UPSTREAM_NAME,
  PRODUCT_NAME,
  UPSTREAM_COMMAND,
  ENCODED,
  BARE_ID,
  NOT_COMMAND,
  CLI_NAME,
  UPSTREAM_SHORTHAND,
  SHORTHAND,
};
