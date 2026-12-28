import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { cliReleaseIndexPageUrl, newestCliReleaseVersion } from "@t3tools/shared/cliRelease";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

const RELEASE_INDEX_MAX_PAGES = 10;

/**
 * The newest release on a track, or a named release, from this build's own GitHub releases
 * (`cliReleaseIndexPageUrl`). The RPC keeps its npm name for older clients; it no longer asks npm,
 * and a GitHub release carries no database migration number.
 */
export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const unreachable = new ServerNpmReleaseError({
    reason: "the GitHub release list could not be reached.",
  });
  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
        const body = yield* http
          .execute(
            HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
              HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap((response) => response.text),
            Effect.timeout(Duration.seconds(15)),
            Effect.mapError(() => unreachable),
          );
        const releases = yield* decodeReleaseIndex(body).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("GitHub's release list did not decode.", { cause }),
          ),
          Effect.mapError(
            () =>
              new ServerNpmReleaseError({ reason: "GitHub returned an unexpected release list." }),
          ),
        );
        // npm's dist-tags, which clients still send, name the tracks.
        const version =
          spec === "latest" || spec === "nightly"
            ? newestCliReleaseVersion(releases, spec === "latest" ? "stable" : "nightly")
            : releases.some((release) => release.draft !== true && release.tag_name === `v${spec}`)
              ? spec
              : undefined;
        if (version !== undefined) return { version };
        if (releases.length === 0) break;
      }
      return null;
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
