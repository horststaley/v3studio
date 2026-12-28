/**
 * DesktopReleaseVerifier - before a download, requires the offered files' sha512 in a latest*.yml
 * for the offered version that the release key's signed SHA256SUMS lists. It must run before, not
 * after: macOS stages a downloaded update to apply on the next start.
 *
 * @module DesktopReleaseVerifier
 */
import { parseChecksums } from "@t3tools/shared/cliRelease";
import {
  RELEASE_SIGNATURE_FILE,
  ReleaseSigningKey,
  verifyReleaseSignature,
} from "@t3tools/shared/releaseSignature";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const CHECKSUMS_FILE = "SHA256SUMS";
const FETCH_TIMEOUT = Duration.seconds(30);
// A feed's files list `sha512: <base64>`, quoted or not, as a list item's key or under one.
const SHA512_LINE = /^\s*(?:-\s+)?sha512:\s*(['"]?)([A-Za-z0-9+/]+={0,2})\1\s*$/;
// Its release's version, a top-level `version: <version>`.
const VERSION_LINE = /^version:\s*(['"]?)([^'"\s]+)\1\s*$/;

/** An update electron-updater offers: where its release's files are, and what it would download. */
export interface OfferedRelease {
  readonly version: string;
  /** The directory with the release's SHA256SUMS and SHA256SUMS.sig. */
  readonly checksumsUrl: string;
  /** The directory with the latest*.yml the updater reads: the same on GitHub, a mirror's root. */
  readonly feedUrl: string;
  readonly files: ReadonlyArray<{ readonly url: string; readonly sha512: string }>;
}

export class DesktopReleaseVerificationError extends Schema.TaggedError<DesktopReleaseVerificationError>()(
  "DesktopReleaseVerificationError",
  {
    version: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The V3 Studio ${this.version} update was not downloaded: ${this.reason}.`;
  }
}

export class DesktopReleaseVerifier extends Context.Service<
  DesktopReleaseVerifier,
  {
    readonly verify: (
      release: OfferedRelease,
    ) => Effect.Effect<void, DesktopReleaseVerificationError>;
  }
>()("@t3tools/desktop/updates/DesktopReleaseVerifier") {}

/** `name` beside `baseUrl`, keeping the base's query, as electron-updater's generic feed does. */
export function releaseFileUrl(baseUrl: string, name: string): string {
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const url = new URL(encodeURIComponent(name), base);
  url.search = base.search;
  return url.toString();
}

/** The version a latest*.yml is for, and the sha512 values it lists for its files. */
function readManifest(yml: string): {
  readonly version: string | undefined;
  readonly sha512s: ReadonlySet<string>;
} {
  let version: string | undefined;
  const sha512s = new Set<string>();
  for (const line of yml.split(/\r?\n/)) {
    version ??= VERSION_LINE.exec(line)?.[2];
    const value = SHA512_LINE.exec(line)?.[2];
    if (value !== undefined) sha512s.add(value);
  }
  return { version, sha512s };
}

const make = Effect.gen(function* () {
  // GitHub serves release files by redirecting to its storage host.
  const httpClient = (yield* HttpClient.HttpClient).pipe(
    HttpClient.followRedirects(),
    HttpClient.filterStatusOk,
  );
  const releaseKey = yield* ReleaseSigningKey;

  const verify = Effect.fn("desktop.updates.verifyRelease")(function* (release: OfferedRelease) {
    const fail = (reason: string, cause?: unknown) =>
      new DesktopReleaseVerificationError({
        version: release.version,
        reason,
        ...(cause === undefined ? {} : { cause }),
      });
    const fetchFile = (directory: string, name: string) =>
      httpClient.execute(HttpClientRequest.get(releaseFileUrl(directory, name))).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.timeout(FETCH_TIMEOUT),
        Effect.mapError((cause) => fail(`its ${name} could not be downloaded`, cause)),
      );

    const [checksums, signature] = yield* Effect.all(
      [
        fetchFile(release.checksumsUrl, CHECKSUMS_FILE),
        fetchFile(release.checksumsUrl, RELEASE_SIGNATURE_FILE),
      ],
      { concurrency: 2 },
    );
    if (!verifyReleaseSignature(checksums, new TextDecoder().decode(signature), releaseKey)) {
      return yield* fail("its checksums are not signed by the V3 Studio release key");
    }

    // Only manifests for the offered version count: another release's signed checksums, replayed
    // under this version's directory, must not pass its older files off as this version.
    const signedSha512s = new Set<string>();
    let forVersion = false;
    for (const [name, expected] of parseChecksums(new TextDecoder().decode(checksums))) {
      if (!name.endsWith(".yml")) continue;
      const yml = yield* fetchFile(release.feedUrl, name);
      const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", yml));
      if (Hex.encode(new Uint8Array(digest)) !== expected) {
        return yield* fail(`its ${name} does not match its signed checksums`);
      }
      const manifest = readManifest(new TextDecoder().decode(yml));
      if (manifest.version !== release.version) continue;
      forVersion = true;
      for (const value of manifest.sha512s) signedSha512s.add(value);
    }
    if (!forVersion) return yield* fail("its signed update manifests are for another version");

    if (release.files.length === 0) return yield* fail("the update feed lists no files");
    const unsigned = release.files.find((file) => !signedSha512s.has(file.sha512));
    if (unsigned !== undefined) {
      return yield* fail(`${unsigned.url} is not among its signed files`);
    }
  });

  return DesktopReleaseVerifier.of({ verify });
});

export const layer = Layer.effect(DesktopReleaseVerifier, make);

/** A verifier that records each release it is asked about and answers with `result`. */
export const layerTest = (
  checked: Array<OfferedRelease> = [],
  result: (release: OfferedRelease) => Effect.Effect<void, DesktopReleaseVerificationError> = () =>
    Effect.void,
) =>
  Layer.succeed(
    DesktopReleaseVerifier,
    DesktopReleaseVerifier.of({
      verify: Effect.fn("DesktopReleaseVerifier.verifyTest")(function* (release) {
        checked.push(release);
        yield* result(release);
      }),
    }),
  );
