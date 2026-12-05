import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compileModsAsync } from "expo/config-plugins";
import { afterEach, describe, expect, it } from "vite-plus/test";

import withAndroidNoDocumentScanner from "./withAndroidNoDocumentScanner.cjs";

const projectRoots: string[] = [];

afterEach(() => {
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

async function prebuildGradleProperties(contents: string) {
  const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "no-document-scanner-"));
  projectRoots.push(projectRoot);
  const propertiesPath = NodePath.join(projectRoot, "android/gradle.properties");
  NodeFS.mkdirSync(NodePath.dirname(propertiesPath), { recursive: true });
  NodeFS.writeFileSync(propertiesPath, contents);
  await compileModsAsync(withAndroidNoDocumentScanner({ name: "V3 Studio", slug: "v3studio" }), {
    projectRoot,
    platforms: ["android"],
  });
  return NodeFS.readFileSync(propertiesPath, "utf8");
}

describe("withAndroidNoDocumentScanner", () => {
  it("turns expo-camera's document scanner off and keeps the other properties", async () => {
    const properties = await prebuildGradleProperties("android.useAndroidX=true\n");

    expect(properties).toMatch(/^android\.useAndroidX=true$/m);
    expect(properties).toMatch(/^expo\.camera\.document-scanner-enabled=false$/m);
  });

  it("replaces a value already set, once", async () => {
    const properties = await prebuildGradleProperties(
      "expo.camera.document-scanner-enabled=true\n",
    );

    expect(properties.match(/^expo\.camera\.document-scanner-enabled=.*$/gm)).toEqual([
      "expo.camera.document-scanner-enabled=false",
    ]);
  });
});
