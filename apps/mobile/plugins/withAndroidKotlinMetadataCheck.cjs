const { withProjectBuildGradle } = require("expo/config-plugins");

// ML Kit's on-device speech recognition ships Kotlin 2.4 metadata, newer than Expo's Kotlin compiler
// reads. Upstream builds pass because Clerk's Android module skips that check for every project;
// V3 Studio leaves Clerk out, so it skips the check itself, as upstream's builds do.
const MARKER = "// V3 Studio: let Expo's Kotlin compiler read newer libraries' metadata.";
const BLOCK = `
${MARKER}
allprojects {
  tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
    compilerOptions {
      freeCompilerArgs.add('-Xskip-metadata-version-check')
    }
  }
}
`;

module.exports = function withAndroidKotlinMetadataCheck(config) {
  return withProjectBuildGradle(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "groovy") {
      throw new Error("withAndroidKotlinMetadataCheck: the project build.gradle must be Groovy.");
    }
    if (!nextConfig.modResults.contents.includes(MARKER)) {
      nextConfig.modResults.contents += BLOCK;
    }
    return nextConfig;
  });
};
