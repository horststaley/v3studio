import { RegistryContext, useAtom } from "@effect/atom-react";
import { needsYouQuestionItem } from "@t3tools/client-runtime/state/needs-you";
import { createNeedsYouWalk, needsYouOpenKey } from "@t3tools/client-runtime/state/needs-you-walk";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import {
  NeedsYouOpenCard,
  NeedsYouSkip,
  needsYouRests,
  useNeedsYouStood,
} from "./NeedsYouOpenCard";

const garden = EnvironmentId.make("garden");
const items = ["Show the rain?", "Name the beds?", "Cover the frost?"].map((title, minute) =>
  needsYouQuestionItem(garden, {
    runId: title,
    name: "ask",
    asking: "a1",
    request: { title, choices: ["Yes", "No"] },
    askedAt: `2026-12-20T09:0${minute}:00.000Z`,
    thread: null,
  }),
);

/** The page's open card on a walk through `items`, whose answers the server takes or refuses. */
async function openFirst(refuses = false) {
  await using stack = new AsyncDisposableStack();
  const registry = AtomRegistry.make();
  const walkAtom = createNeedsYouWalk({
    itemsAtom: Atom.make(items),
    listIsWhole: () => Atom.make(true),
    draftAtom: () => Atom.make(null),
  });
  registry.mount(walkAtom);
  registry.set(walkAtom, { type: "open", key: items[0]!.key });
  const command = serverEnvironment.answerWorkflowQuestion;
  const allowed = Atom.make(true);
  stack.use(vi.spyOn(command, "permissionAtom").mockReturnValue(allowed));
  const answer = stack.use(
    vi
      .spyOn(command, "run")
      .mockReturnValue(refuses ? Effect.die("Answered already") : Effect.void),
  );
  function OpenCard() {
    const [walk, step] = useAtom(walkAtom);
    const item = items.find((each) => each.key === needsYouOpenKey(walk));
    const stood = useNeedsYouStood(walk);
    const skip = () => step({ type: "next" });
    return walk === null || item === undefined ? null : (
      <NeedsYouOpenCard walk={walk} item={item} stood={stood} canSkip onNext={skip}>
        <NeedsYouSkip resting={needsYouRests(walk, stood)} onSkip={skip} />
        <WorkflowQuestionCard
          key={item.key}
          environmentId={garden}
          question={item.question}
          stepTitle={null}
          pictured={null}
          onOpenThread={() => {}}
          onAnswered={() => step({ type: "answered", item })}
        />
      </NeedsYouOpenCard>
    );
  }
  const screen = stack.use(
    await render(
      <RegistryContext value={registry}>
        <OpenCard />
      </RegistryContext>,
    ),
  );
  const opened = stack.move();
  return { screen, answer, [Symbol.asyncDispose]: () => opened.disposeAsync() };
}

describe("NeedsYouOpenCard", () => {
  it("answers one card with a double press, and says when the next card's buttons work", async () => {
    await using app = await openFirst();
    const yes = app.screen.getByRole("button", { name: "Yes" });
    await yes.dblClick();
    await expect
      .element(app.screen.getByRole("status"))
      .toHaveTextContent("Name the beds? The buttons work now.");
    expect(app.answer).toHaveBeenCalledOnce();
    await yes.click();
    expect(app.answer).toHaveBeenCalledTimes(2);
  });

  it("skips one card with S pressed twice, until the next card's buttons work", async () => {
    await using app = await openFirst();
    await userEvent.keyboard("ss");
    await expect
      .element(app.screen.getByRole("status"))
      .toHaveTextContent("Name the beds? The buttons work now.");
    await userEvent.keyboard("s");
    await expect
      .element(app.screen.getByRole("heading", { name: "Cover the frost?" }))
      .toBeVisible();
  });

  it("stays on a card whose answer the server refuses", async () => {
    await using app = await openFirst(true);
    const yes = app.screen.getByRole("button", { name: "Yes" });
    await yes.click();
    await expect.element(yes).toBeEnabled();
    expect(app.answer).toHaveBeenCalledOnce();
    await expect.element(app.screen.getByRole("heading", { name: "Show the rain?" })).toBeVisible();
  });
});
