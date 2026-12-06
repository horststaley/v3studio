import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compileModsAsync } from "expo/config-plugins";
import { afterEach, describe, expect, it } from "vite-plus/test";

import withAndroidKotlinMetadataCheck from "./withAndroidKotlinMetadataCheck.cjs";

const BUILD_GRADLE = `buildscript {
  dependencies {
    classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')
  }
}

apply plugin: "expo-root-project"
`;

const projectRoots: string[] = [];

afterEach(() => {
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

async function prebuildProjectGradle(contents: string) {
  const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kotlin-metadata-"));
  projectRoots.push(projectRoot);
  const buildGradlePath = NodePath.join(projectRoot, "android/build.gradle");
  NodeFS.mkdirSync(NodePath.dirname(buildGradlePath), { recursive: true });
  NodeFS.writeFileSync(buildGradlePath, contents);
  await compileModsAsync(withAndroidKotlinMetadataCheck({ name: "V3 Studio", slug: "v3studio" }), {
    projectRoot,
    platforms: ["android"],
  });
  return NodeFS.readFileSync(buildGradlePath, "utf8");
}

describe("withAndroidKotlinMetadataCheck", () => {
  it("skips the Kotlin metadata version check for every project", async () => {
    const contents = await prebuildProjectGradle(BUILD_GRADLE);

    expect(contents.startsWith(BUILD_GRADLE)).toBe(true);
    expect(contents).toMatch(
      /allprojects \{\s*tasks\.withType\(org\.jetbrains\.kotlin\.gradle\.tasks\.KotlinCompile\)\.configureEach \{\s*compilerOptions \{\s*freeCompilerArgs\.add\('-Xskip-metadata-version-check'\)/,
    );
  });

  it("adds the block once when prebuild runs again", async () => {
    const once = await prebuildProjectGradle(BUILD_GRADLE);
    const twice = await prebuildProjectGradle(once);

    expect(twice).toBe(once);
  });
});
