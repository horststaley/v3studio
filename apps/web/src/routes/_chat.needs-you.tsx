import { createFileRoute } from "@tanstack/react-router";

import { NeedsYouPage, type NeedsYouSearch } from "../components/needs-you/NeedsYouPage";

const ITEM_MAX = 1000;

export const Route = createFileRoute("/_chat/needs-you")({
  validateSearch: (raw: Record<string, unknown>): NeedsYouSearch => ({
    item: typeof raw.item === "string" && raw.item !== "" ? raw.item.slice(0, ITEM_MAX) : undefined,
  }),
  component: NeedsYouPage,
});
