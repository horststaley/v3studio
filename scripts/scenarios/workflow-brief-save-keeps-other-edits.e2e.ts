/// <reference lib="dom" />
import { afterEach, expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const FILE = `${T3_HOME}/workflows/briefed.ts`;
const DEFINITION = `const settings = T3.settings("briefed", {
  title: "Briefed",
  entries: "project",
  fields: {
    rounds: { kind: "number", title: "Review rounds", default: 3 },
    brief: {
      kind: "long-text",
      title: "Builder's brief",
      help: "Tells the agent that builds each change what to do",
      blanks: [
        { name: "ticket.title", becomes: "The ticket's title" },
        { name: "ticket.body", becomes: "The ticket's text" },
      ],
    },
  },
  seed: () => ({
    from: "the workflow file",
    values: {
      entries: { app: { values: { rounds: 3, brief: "Build {{ticket.title}}.\\n\\n{{ticket.body}}" } } },
    },
  }),
});
export default T3.workflow("briefed", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () { return "Done"; }));
`;

let workflowsEnabled: boolean | undefined;
afterEach(({ app }) =>
  runPromise(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(FILE, { force: true });
      if (workflowsEnabled === undefined) return;
      const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
      yield* client["server.updateSettings"]({ patch: { workflowsEnabled } });
      workflowsEnabled = undefined;
    }).pipe(Effect.scoped),
  ),
);

test(
  "Saving one brief sends only it, and keeps the settings form's other edits",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(FILE, DEFINITION);
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        workflowsEnabled = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Effect.scoped),
    );
    const saved = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          const { groups } = yield* client["workflowSettings.get"]({});
          return groups[0]?.values.entries["app"]?.values;
        }).pipe(Effect.scoped),
      );

    // Short, so the settings scroll.
    await browser.setViewport({ width: 1280, height: 400 });
    // From the app's own Settings, the entry opens the one page there is.
    await t3.open("/settings/general");
    await screen.getByRole("button", "Workflows", { exact: true }).tap();
    const row = screen.getByRole("button", /^Builder's brief/);
    await row.waitFor();
    await screen.getByRole("button", "Increase").tap();
    await screen.getByRole("button", "Save 1 change").waitFor();

    // From a row the reader scrolled down to, the brief still opens at its top.
    await row.tap();
    await screen.getByRole("button", "Edit", { exact: true }).waitFor();
    const headingTop = () =>
      browser.evaluate(
        () =>
          [...document.querySelectorAll("h2")]
            .find((heading) => heading.textContent === "Builder's brief")
            ?.getBoundingClientRect().top ?? -1,
      );
    await expect.poll(headingTop).toBeGreaterThan(50);

    await screen.getByRole("button", "Edit", { exact: true }).tap();
    const text = screen.getByRole("textbox", "Builder's brief");
    await text.fill("Build {{ticket.title}} well.");

    // Leaving asks first, and staying keeps the text.
    await screen.getByRole("button", "Workflows", { exact: true }).tap();
    const leave = screen.getByRole("alertdialog", /Leave without saving/);
    await leave.getByRole("button", "Cancel").tap();
    await leave.waitFor({ state: "hidden" });
    await expect(text).toHaveValue("Build {{ticket.title}} well.");

    // The save names the blank it loses.
    await screen.getByRole("button", "Save", { exact: true }).tap();
    const lost = screen.getByRole("alertdialog", /Save without this blank/);
    await expect(lost).toContainText("{{ticket.body}}: The ticket's text");
    await app.screenshot("workflow-brief-loses-a-blank");
    await lost.getByRole("button", "Save anyway").tap();
    await screen.getByRole("button", "Edit", { exact: true }).waitFor();
    await expect.poll(saved).toEqual({ rounds: 3, brief: "Build {{ticket.title}} well." });

    await browser.back();
    await screen.getByRole("button", "Save 1 change").tap();
    await expect.poll(saved).toEqual({ rounds: 4, brief: "Build {{ticket.title}} well." });
  },
);
