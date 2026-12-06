import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopSpellcheck from "./DesktopSpellcheck.ts";

describe("DesktopSpellcheck", () => {
  it("reads each bundled dictionary's language from Chromium's file name", () => {
    assert.deepStrictEqual(
      [
        ...DesktopSpellcheck.bundledDictionaries([
          "en-US-10-1.bdic",
          "ko-3-0.bdic",
          "LICENSE",
          ".sha256",
        ]),
      ],
      [
        ["en-US", "en-US-10-1.bdic"],
        ["ko", "ko-3-0.bdic"],
      ],
    );
  });

  it.each([
    { preferred: ["de-DE"], expected: ["de-DE"] },
    { preferred: ["de-AT", "de"], expected: ["de-DE"] },
    { preferred: ["pt-PT", "fr", "en-GB"], expected: ["pt-BR", "fr-FR", "en-US"] },
    { preferred: ["ko-KR"], expected: ["ko"] },
    { preferred: ["ja-JP", "zh-Hans-CN"], expected: ["en-US"] },
    { preferred: ["c"], expected: ["en-US"] },
    { preferred: [], expected: ["en-US"] },
  ])("checks $expected for system languages $preferred", ({ preferred, expected }) => {
    assert.deepStrictEqual(
      DesktopSpellcheck.spellcheckLanguages(preferred, ["de-DE", "en-US", "fr-FR", "ko", "pt-BR"]),
      expected,
    );
  });

  it("checks nothing when no dictionary is bundled", () => {
    assert.deepStrictEqual(DesktopSpellcheck.spellcheckLanguages(["en-US"], []), []);
  });

  it.effect("copies a language's dictionary once, and again when it changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-spellcheck-" });
      const bundleDir = path.join(baseDir, "bundle");
      const userDataPath = path.join(baseDir, "userdata");
      const copied = path.join(userDataPath, "Dictionaries", "en-US-10-1.bdic");
      yield* fs.makeDirectory(bundleDir);
      yield* fs.writeFileString(path.join(bundleDir, "en-US-10-1.bdic"), "bundled");
      const prepare = DesktopSpellcheck.prepare(userDataPath).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
          resolveResourcePathCandidates: () => [path.join(baseDir, "missing"), bundleDir],
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronApp.ElectronApp, {
          preferredSystemLanguages: Effect.succeed(["en-US"]),
        } as unknown as ElectronApp.ElectronApp["Service"]),
      );

      yield* prepare;
      assert.equal(yield* fs.readFileString(copied), "bundled");

      // Same size: left as it is.
      yield* fs.writeFileString(copied, "BUNDLED");
      yield* prepare;
      assert.equal(yield* fs.readFileString(copied), "BUNDLED");

      // A truncated or older copy: replaced.
      yield* fs.writeFileString(copied, "old");
      yield* prepare;
      assert.equal(yield* fs.readFileString(copied), "bundled");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
