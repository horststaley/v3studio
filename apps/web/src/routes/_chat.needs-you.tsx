import { createFileRoute } from "@tanstack/react-router";

import { NeedsYouPage, type NeedsYouSearch } from "../components/needs-you/NeedsYouPage";

const KEY_MAX = 1000;

const key = (raw: unknown) =>
  typeof raw === "string" && raw !== "" ? raw.slice(0, KEY_MAX) : undefined;

export const Route = createFileRoute("/_chat/needs-you")({
  validateSearch: (raw: Record<string, unknown>): NeedsYouSearch => ({
    item: key(raw.item),
    read: key(raw.read),
  }),
  component: NeedsYouPage,
});
