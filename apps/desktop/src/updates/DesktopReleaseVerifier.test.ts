import { assert, describe, it } from "@effect/vitest";
import { ReleaseSigningKey } from "@t3tools/shared/releaseSignature";
import { makeTestReleaseSigner } from "@t3tools/shared/testing/releaseSignature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopReleaseVerifier from "./DesktopReleaseVerifier.ts";

const signer = makeTestReleaseSigner();
const sha256 = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) => Buffer.from(digest).toString("hex")),
  );

const zipSha512 =
  "emlwIHNoYTUxMg+/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const dmgSha512 =
  "ZG1nIHNoYTUxMg+/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const latestMac = `version: 1.2.4
files:
  - url: v3studio-1.2.4-arm64.zip
    sha512: ${zipSha512}
    size: 3
  - url: v3studio-1.2.4-arm64.dmg
    sha512: '${dmgSha512}'
    size: 3
path: v3studio-1.2.4-arm64.zip
sha512: ${zipSha512}
releaseDate: '2026-12-01T00:00:00.000Z'
`;
const offered = {
  version: "1.2.4",
  checksumsUrl: "https://github.com/horststaley/v3studio/releases/download/v1.2.4/",
  feedUrl: "https://github.com/horststaley/v3studio/releases/download/v1.2.4/",
  files: [{ url: "v3studio-1.2.4-arm64.zip", sha512: zipSha512 }],
};

interface Release {
  readonly checksums: string;
  readonly signature: string | undefined;
  readonly files: Readonly<Record<string, string>>;
}

const signedRelease = Effect.gen(function* () {
  const checksums = `${yield* sha256(latestMac)}  latest-mac.yml\n${"0".repeat(64)}  v3studio-1.2.4-arm64.zip\n`;
  return {
    checksums,
    signature: signer.sign(checksums),
    files: { "latest-mac.yml": latestMac },
  } satisfies Release;
});

/** Serves `release` from GitHub's download path, by way of a redirect, as GitHub does. */
const releaseHost = (release: Release, requests: string[]) =>
  HttpClient.make((request) => {
    requests.push(request.url);
    const url = new URL(request.url);
    if (url.host === "github.com") {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: 302,
            headers: { location: `https://objects.example/${url.pathname.split("/").at(-1)}` },
          }),
        ),
      );
    }
    const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    const body =
      name === "SHA256SUMS"
        ? release.checksums
        : name === "SHA256SUMS.sig"
          ? release.signature
          : release.files[name];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === undefined ? new Response("", { status: 404 }) : new Response(body),
      ),
    );
  });

const verify = (
  release: Release,
  options: {
    readonly key?: string;
    readonly offer?: DesktopReleaseVerifier.OfferedRelease;
    readonly requests?: string[];
  } = {},
) =>
  Effect.gen(function* () {
    const verifier = yield* DesktopReleaseVerifier.DesktopReleaseVerifier;
    return yield* verifier.verify(options.offer ?? offered);
  }).pipe(
    Effect.provide(
      DesktopReleaseVerifier.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, releaseHost(release, options.requests ?? [])),
            Layer.succeed(ReleaseSigningKey, options.key ?? signer.publicKey),
          ),
        ),
      ),
    ),
  );

const reasonOf = (
  effect: Effect.Effect<void, DesktopReleaseVerifier.DesktopReleaseVerificationError>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("DesktopReleaseVerifier", () => {
  it.effect("passes files a signed release lists, fetched through GitHub's redirect", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      yield* verify(yield* signedRelease, { requests });
      // The dmg in the same signed latest-mac.yml passes too, however the yml quotes it.
      yield* verify(yield* signedRelease, {
        offer: { ...offered, files: [...offered.files, { url: "x.dmg", sha512: dmgSha512 }] },
      });
      assert.includeMembers(requests, [
        "https://github.com/horststaley/v3studio/releases/download/v1.2.4/SHA256SUMS",
        "https://github.com/horststaley/v3studio/releases/download/v1.2.4/SHA256SUMS.sig",
        "https://github.com/horststaley/v3studio/releases/download/v1.2.4/latest-mac.yml",
        "https://objects.example/latest-mac.yml",
      ]);
    }),
  );

  it.effect("reads a mirror's checksums under v<version>/ and its feed at the root", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      yield* verify(yield* signedRelease, {
        requests,
        offer: {
          ...offered,
          checksumsUrl: "https://mirror.example/t3code/v1.2.4?token=a",
          feedUrl: "https://mirror.example/t3code?token=a",
        },
      });
      assert.sameMembers(requests, [
        "https://mirror.example/t3code/v1.2.4/SHA256SUMS?token=a",
        "https://mirror.example/t3code/v1.2.4/SHA256SUMS.sig?token=a",
        "https://mirror.example/t3code/latest-mac.yml?token=a",
      ]);
    }),
  );

  it.effect("refuses checksums the release key did not sign", () =>
    Effect.gen(function* () {
      const release = yield* signedRelease;
      const notSigned = "its checksums are not signed by the V3 Studio release key";
      const otherKey = { ...release, signature: makeTestReleaseSigner().sign(release.checksums) };
      assert.equal(yield* reasonOf(verify(otherKey)), notSigned);
      assert.equal(yield* reasonOf(verify(release, { key: "" })), notSigned);
      const changed = { ...release, checksums: release.checksums.replace("0000", "1111") };
      assert.equal(yield* reasonOf(verify(changed)), notSigned);
      assert.equal(
        yield* reasonOf(verify({ ...release, signature: undefined })),
        "its SHA256SUMS.sig could not be downloaded",
      );
    }),
  );

  it.effect("refuses a latest*.yml its signed checksums do not match", () =>
    Effect.gen(function* () {
      const release = yield* signedRelease;
      const swapped = latestMac.replaceAll(zipSha512, dmgSha512);
      assert.equal(
        yield* reasonOf(verify({ ...release, files: { "latest-mac.yml": swapped } })),
        "its latest-mac.yml does not match its signed checksums",
      );
    }),
  );

  it.effect("refuses another version's signed release, replayed under this version", () =>
    Effect.gen(function* () {
      const release = yield* signedRelease;
      const newer = "https://github.com/horststaley/v3studio/releases/download/v9.9.9/";
      assert.equal(
        yield* reasonOf(
          verify(release, {
            offer: { ...offered, version: "9.9.9", checksumsUrl: newer, feedUrl: newer },
          }),
        ),
        "its signed update manifests are for another version",
      );
      // A quoted version is the same version.
      const quotedYml = latestMac.replace("version: 1.2.4", "version: '1.2.4'");
      const quotedSums = `${yield* sha256(quotedYml)}  latest-mac.yml\n`;
      yield* verify({
        checksums: quotedSums,
        signature: signer.sign(quotedSums),
        files: { "latest-mac.yml": quotedYml },
      });
    }),
  );

  it.effect("refuses a file no signed latest*.yml lists", () =>
    Effect.gen(function* () {
      const release = yield* signedRelease;
      const unlisted = { url: "v3studio-1.2.4-x64.zip", sha512: "b3RoZXI=" };
      assert.equal(
        yield* reasonOf(
          verify(release, { offer: { ...offered, files: [...offered.files, unlisted] } }),
        ),
        "v3studio-1.2.4-x64.zip is not among its signed files",
      );
      assert.equal(
        yield* reasonOf(verify(release, { offer: { ...offered, files: [] } })),
        "the update feed lists no files",
      );
    }),
  );
});

describe("releaseFileUrl", () => {
  it("resolves beside the base and keeps a mirror's query", () => {
    assert.equal(
      DesktopReleaseVerifier.releaseFileUrl(
        "https://updates.example.com/t3code?token=a",
        "SHA256SUMS",
      ),
      "https://updates.example.com/t3code/SHA256SUMS?token=a",
    );
    assert.equal(
      DesktopReleaseVerifier.releaseFileUrl(
        "https://updates.example.com/t3code/",
        "latest-mac.yml",
      ),
      "https://updates.example.com/t3code/latest-mac.yml",
    );
  });
});
