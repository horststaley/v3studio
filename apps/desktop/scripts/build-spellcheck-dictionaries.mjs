import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { download } from "./download.mjs";

// Chromium's Hunspell dictionaries for the app's UI languages that have one (Japanese and Chinese
// have none), taken from the Electron release the app runs on and checked against the SHA-256 the
// electron package pins. The app copies them where Chromium looks, so it never downloads one.
const LANGUAGES = ["de-DE", "en-US", "es-ES", "fr-FR", "ko", "pl-PL", "pt-BR", "ru-RU", "sv-SE"];
const ARCHIVE = "hunspell_dictionaries.zip";
// The licence texts the dictionaries are under; each one's own notice is in the app's licences.
const LICENSE = "LICENSE";
// Each download is kept here under its pinned SHA-256, which CI caches between runs. A kept file
// passes the same check as a downloaded one.
const DOWNLOADS = NodeURL.fileURLToPath(
  new URL("../node_modules/.cache/spellcheck-dictionaries/", import.meta.url),
);
// The GPL (es-ES, pt-BR) and LGPL (de-DE, sv-SE) dictionaries ship with their source, in `source/`:
// Chromium builds each .bdic from its .dic, .aff and .dic_delta with convert_dict, as README.chromium
// says. Pinned at the hunspell_dictionaries commit in the DEPS of this Electron's Chromium.
const SOURCE_REPO = "https://chromium.googlesource.com/chromium/deps/hunspell_dictionaries";
const SOURCE_COMMIT = "cccf64a8acc951afe3f47fee023908e55699bc58";
// The archive those sources build; another one means pinning them again at its Chromium's commit.
const SOURCE_OF = "bdf5993ff464f9134f95804005785dc97b7abcb8cabdcdd172d747731ceb60d5";
const SOURCES = {
  "README.chromium": "3e587730d7616545a9517532b4a356f5e0e28394d2515a27ac217ce7de66dec4",
  "de_DE_neu.aff": "18734086dd466fdd45cc70bebc1503b923fae107e75c5fc14b929809fe855486",
  "de_DE_neu.dic": "12776d068898107ec5bf60db6e75f5112c58bdf668de9d99440b2441768716ce",
  "de_DE_neu.dic_delta": "18d660e20ad1b8dbbac6515a17351a17a2cfc6a87053a33c771206eab62c6beb",
  "es_ES.aff": "cd48717bd8a913e77164b65ebc9492b7debbd802ec717dfa6bc2f0ddcf4c4a86",
  "es_ES.dic": "c6a62679e4551eac6374707f4e2ea78d708ee9707d1f6f743fb1d6adb497e18d",
  "pt_BR.aff": "8427837d0ce374c628e8e90fbffab55f617f345d1774e9f9d1e2bef489b0508a",
  "pt_BR.dic": "bc9410b115fb717773585658dc14c0d98d0933db87ae175c160c2321f4a9c273",
  "pt_BR.dic_delta": "cbdcc3f53a11d7ee326e847f1254b7ef8f7870a13a0bba637fef220dfd800e25",
  "sv_SE.aff": "3419fdfbd5ce4e357972c8eb11778a9a7303021ce872a449acdcef76e1b8d7b4",
  "sv_SE.dic": "91dfad16ffb251d8bdd57a0a7487511b399676f51e11fdc18716a57e6e7506c2",
};

const { values } = NodeUtil.parseArgs({ options: { output: { type: "string" } } });

// macOS checks spelling with its own system checker; packaging passes --output for the others.
// oxlint-disable-next-line t3code/no-global-process-runtime -- This script has no Effect runtime.
if (process.platform !== "darwin" || values.output !== undefined) {
  const require = NodeModule.createRequire(import.meta.url);
  const electronDir = NodePath.dirname(require.resolve("electron/package.json"));
  const { version } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(electronDir, "package.json"), "utf8"),
  );
  const sha256 = JSON.parse(
    NodeFS.readFileSync(NodePath.join(electronDir, "checksums.json"), "utf8"),
  )[ARCHIVE];
  if (typeof sha256 !== "string") throw new Error(`electron ${version} pins no ${ARCHIVE}.`);
  if (sha256 !== SOURCE_OF)
    throw new Error(
      `electron ${version} has another ${ARCHIVE}: pin SOURCES at the hunspell_dictionaries commit in its Chromium's DEPS.`,
    );
  const output =
    values.output ?? NodeURL.fileURLToPath(new URL("../resources/dictionaries/", import.meta.url));
  const stamp = NodePath.join(output, ".sha256");
  // A changed language list or source pin redoes the extraction even when the archive is the same.
  const stamped = `${sha256} ${LANGUAGES.join(",")} ${SOURCE_COMMIT} ${Object.entries(SOURCES).flat().join(",")}`;
  let current = false;
  try {
    current = NodeFS.readFileSync(stamp, "utf8") === stamped;
  } catch {}
  if (!current) {
    const archive = await pinned(
      `https://github.com/electron/electron/releases/download/v${version}/${ARCHIVE}`,
      sha256,
    );
    const entries = readZip(archive);
    const names = [
      ...LANGUAGES.map((language) => {
        // Chromium names each `<language>-<major>-<minor>.bdic`; the version moves with Chromium.
        const pattern = new RegExp(`^${language}-\\d+-\\d+\\.bdic$`);
        const matches = [...entries.keys()].filter((name) => pattern.test(name));
        if (matches.length !== 1)
          throw new Error(`${ARCHIVE} has ${matches.length} dictionaries for ${language}.`);
        return matches[0];
      }),
      LICENSE,
    ];
    NodeFS.rmSync(output, { recursive: true, force: true });
    NodeFS.mkdirSync(output, { recursive: true });
    for (const name of names) {
      const data = entries.get(name)?.();
      if (data === undefined) throw new Error(`${ARCHIVE} has no ${name}.`);
      NodeFS.writeFileSync(NodePath.join(output, name), data);
    }
    NodeFS.mkdirSync(NodePath.join(output, "source"));
    for (const [name, expected] of Object.entries(SOURCES)) {
      // Gitiles serves a file's bytes base64-encoded.
      const data = await pinned(
        `${SOURCE_REPO}/+/${SOURCE_COMMIT}/${name}?format=TEXT`,
        expected,
        (text) => Buffer.from(text.toString("ascii"), "base64"),
      );
      NodeFS.writeFileSync(NodePath.join(output, "source", name), data);
    }
    NodeFS.writeFileSync(stamp, stamped);
  }
}

/** The file with SHA-256 `expected`: the kept copy, or else the URL's body, decoded and kept. */
async function pinned(url, expected, decode = (data) => data) {
  const kept = NodePath.join(DOWNLOADS, expected);
  if (NodeFS.existsSync(kept)) {
    const data = NodeFS.readFileSync(kept);
    const actual = sha256Of(data);
    if (actual !== expected)
      throw new Error(`${kept}, kept from ${url}, has SHA-256 ${actual}: delete it.`);
    return data;
  }
  console.log(`Downloading ${url}`);
  const data = decode(await download(url));
  const actual = sha256Of(data);
  if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, not ${expected}.`);
  NodeFS.mkdirSync(DOWNLOADS, { recursive: true });
  // Renamed into place, so an interrupted write leaves no partial file to be read next time.
  NodeFS.writeFileSync(`${kept}.partial`, data);
  NodeFS.renameSync(`${kept}.partial`, kept);
  return data;
}

function sha256Of(data) {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

/** The archive's files by name, each read on demand; stored and deflated entries only. */
function readZip(archive) {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error(`${ARCHIVE} is not a zip archive.`);
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error(`${ARCHIVE} is corrupt.`);
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.toString("utf8", offset + 46, offset + 46 + nameLength);
    entries.set(name, () => {
      const start =
        local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      const raw = archive.subarray(start, start + compressedSize);
      if (method !== 0 && method !== 8)
        throw new Error(`${ARCHIVE}: ${name} uses compression method ${method}.`);
      const data = method === 0 ? raw : NodeZlib.inflateRawSync(raw);
      if (data.length !== size) throw new Error(`${ARCHIVE}: ${name} is corrupt.`);
      return data;
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
