import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-spellcheck");

const DICTIONARY_FILE = /^(.+)-\d+-\d+\.bdic$/;
const FALLBACK_LANGUAGE = "en-US";

/** Bundled dictionaries by language, from Chromium's `<language>-<major>-<minor>.bdic` names. */
export function bundledDictionaries(fileNames: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const dictionaries = new Map<string, string>();
  for (const fileName of fileNames) {
    const language = DICTIONARY_FILE.exec(fileName)?.[1];
    if (language !== undefined) dictionaries.set(language, fileName);
  }
  return dictionaries;
}

/** The system's languages that have a bundled dictionary, by tag, then by language alone. */
export function spellcheckLanguages(
  preferred: ReadonlyArray<string>,
  bundled: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const base = (tag: string) => tag.toLowerCase().split("-")[0];
  const selected = new Set<string>();
  for (const tag of preferred) {
    const match =
      bundled.find((language) => language.toLowerCase() === tag.toLowerCase()) ??
      bundled.find((language) => base(language) === base(tag));
    if (match !== undefined) selected.add(match);
  }
  if (selected.size === 0 && bundled.includes(FALLBACK_LANGUAGE)) selected.add(FALLBACK_LANGUAGE);
  return [...selected];
}

/**
 * Where Chromium opens a dictionary before it downloads one. On Windows it looks beside the
 * executable, then in the user-data folder, which the app can always write.
 */
function chromiumDictionaryDirectory(
  platform: NodeJS.Platform,
  userDataPath: string,
  join: (...segments: Array<string>) => string,
): string {
  return platform === "win32" ? userDataPath : join(userDataPath, "Dictionaries");
}

/**
 * Off macOS, copies the bundled dictionaries for the system's languages where Chromium opens them,
 * and returns what each Electron session needs before its checker can fetch anything.
 */
export const prepare = Effect.fn("desktop.spellcheck.prepare")(function* (userDataPath: string) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates = environment.resolveResourcePathCandidates("dictionaries");
  let bundleDir = candidates[0]!;
  for (const candidate of candidates) {
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      bundleDir = candidate;
      break;
    }
  }
  const bundled = bundledDictionaries(
    yield* fs.readDirectory(bundleDir).pipe(Effect.orElseSucceed(() => [])),
  );
  const languages = spellcheckLanguages(yield* electronApp.preferredSystemLanguages, [
    ...bundled.keys(),
  ]);
  const target = chromiumDictionaryDirectory(environment.platform, userDataPath, path.join);
  for (const language of languages) {
    const fileName = bundled.get(language)!;
    const source = path.join(bundleDir, fileName);
    const destination = path.join(target, fileName);
    yield* Effect.gen(function* () {
      const bundledInfo = yield* fs.stat(source);
      const copied = yield* fs.stat(destination).pipe(Effect.option);
      if (Option.isSome(copied) && copied.value.size === bundledInfo.size) return;
      yield* fs.makeDirectory(target, { recursive: true });
      // Read and write rather than copy: a packaged bundle sits inside app.asar.
      yield* fs.writeFile(destination, yield* fs.readFile(source));
    }).pipe(
      Effect.catch((error) =>
        logWarning("spellcheck dictionary not copied", { language, error: String(error) }),
      ),
    );
  }

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  // Chromium can't fetch a file URL, so a dictionary it doesn't find fails here, not at Google.
  const downloadUrl = `${NodeURL.pathToFileURL(bundleDir).href}/`;
  return (session: Electron.Session) => {
    session.setSpellCheckerDictionaryDownloadURL(downloadUrl);
    session.on("spellcheck-dictionary-initialized", (_event, language) => {
      runFork(logInfo("spellcheck dictionary loaded", { language }));
    });
    session.on("spellcheck-dictionary-download-failure", (_event, language) => {
      runFork(logWarning("spellcheck dictionary missing", { language }));
    });
    // Every bundled dictionary's name is one Chromium knows: it reads `pl-PL` as its `pl`, which
    // is all `availableSpellCheckerLanguages` lists, so the bundled names go in unfiltered.
    session.setSpellCheckerLanguages([...languages]);
    // Earlier versions saved the checker as off in each session's preferences.
    session.setSpellCheckerEnabled(true);
  };
});
