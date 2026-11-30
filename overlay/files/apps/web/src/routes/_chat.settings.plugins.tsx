import { createFileRoute } from "@tanstack/react-router";

import { XtworkPluginsSettings } from "../components/settings/XtworkPluginsSettings";

function SettingsPluginsRoute() {
  return <XtworkPluginsSettings />;
}

export const Route = createFileRoute("/_chat/settings/plugins")({
  component: SettingsPluginsRoute,
});
