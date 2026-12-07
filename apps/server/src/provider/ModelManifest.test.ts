import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ModelManifest from "./ModelManifest.ts";

describe("ModelManifest service", () => {
  it.effect("serves the bundled manifest and never fetches one", () =>
    Effect.gen(function* () {
      const service = yield* ModelManifest.ModelManifest;
      for (const read of [
        service.current,
        service.refresh,
        service.forceRefresh,
        service.refreshOnDemand,
      ]) {
        assert.strictEqual(yield* read, ModelManifest.BUNDLED_MODEL_MANIFEST);
      }
      yield* service.refreshInBackground;
    }).pipe(Effect.provide(ModelManifest.layer)),
  );
});
