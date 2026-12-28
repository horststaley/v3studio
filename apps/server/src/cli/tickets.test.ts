import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as BuiltInIssueBackup from "../issue/BuiltInIssueBackup.ts";

const AT = "2026-01-01T00:00:00.000Z";

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it.live("a restore run again brings the files the first one lacked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tickets-" });
    const id = "ticket-files-00000000-0000-4000-8000-000000000001-png";
    const file = path.join(root, "tickets.json");
    yield* fs.writeFileString(
      file,
      yield* BuiltInIssueBackup.formatTicketBackup({
        format: "v3studio-tickets",
        version: 1,
        exportedAt: AT,
        scopes: [
          {
            prefix: "DEMO",
            nextNumber: 1000,
            createdAt: AT,
            states: [{ name: "Todo", category: "open", closeReason: null }],
            labels: [],
          },
        ],
        issues: [
          {
            prefix: "DEMO",
            number: 1,
            title: "With a plan",
            body: `![plan](v3studio://files/${id}/plan.png)`,
            state: "Todo",
            createdBy: { kind: "owner", name: "Phone", ref: null },
            createdAt: AT,
            updatedAt: AT,
            closedAt: null,
            projectId: null,
            labels: [],
            comments: [],
            history: [],
          },
        ],
      }),
    );
    const base = path.join(root, "home");
    const restore = runCliWith(["tickets", "import", file, "--base-dir", base], {
      version: "0.0.0",
    });
    const { attachmentsDir } = yield* ServerConfig.deriveServerPaths(base, undefined);
    const kept = path.join(attachmentsDir, `${id}.png`);

    yield* restore;
    expect(yield* fs.exists(kept)).toBe(false);
    yield* fs.makeDirectory(path.join(root, "ticket-files"));
    yield* fs.writeFileString(path.join(root, "ticket-files", `${id}.png`), "a plan");
    yield* restore;
    expect(yield* fs.readFileString(kept)).toBe("a plan");
  }).pipe(Effect.provide(layer), Effect.scoped),
);
