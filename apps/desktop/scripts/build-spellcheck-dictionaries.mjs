import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

// Chromium's Hunspell dictionaries for the app's UI languages that have one (Japanese and Chinese
// have none), taken from the Electron release the app runs on and checked against the SHA-256 the
// electron package pins. The app copies them where Chromium looks, so it never downloads one.
const LANGUAGES = ["de-DE", "en-US", "es-ES", "fr-FR", "ko", "pl-PL", "pt-BR", "ru-RU", "sv-SE"];
const ARCHIVE = "hunspell_dictionaries.zip";
// The licence texts the dictionaries are under; each one's own notice is in the app's licences.
const LICENSE = "LICENSE";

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
  const output =
    values.output ?? NodeURL.fileURLToPath(new URL("../resources/dictionaries/", import.meta.url));
  const stamp = NodePath.join(output, ".sha256");
  // A changed language list redoes the extraction even when the archive is the same.
  const stamped = `${sha256} ${LANGUAGES.join(",")}`;
  let current = false;
  try {
    current = NodeFS.readFileSync(stamp, "utf8") === stamped;
  } catch {}
  if (!current) {
    const url = `https://github.com/electron/electron/releases/download/v${version}/${ARCHIVE}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}.`);
    const archive = Buffer.from(await response.arrayBuffer());
    const actual = NodeCrypto.createHash("sha256").update(archive).digest("hex");
    if (actual !== sha256)
      throw new Error(`${url} has SHA-256 ${actual}; electron ${version} pins ${sha256}.`);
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
    NodeFS.writeFileSync(stamp, stamped);
  }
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
