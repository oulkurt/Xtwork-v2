import { createFileRoute } from "@tanstack/react-router";

import { XtworkMcpSettings } from "../components/settings/XtworkMcpSettings";

function SettingsMcpRoute() {
  return <XtworkMcpSettings />;
}

export const Route = createFileRoute("/_chat/settings/mcp")({
  component: SettingsMcpRoute,
});
