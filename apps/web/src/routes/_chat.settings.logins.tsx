import { createFileRoute } from "@tanstack/react-router";

import { LoginsSettingsPanel } from "../components/settings/LoginsSettings";

export const Route = createFileRoute("/_chat/settings/logins")({
  component: LoginsSettingsPanel,
});
