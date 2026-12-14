import { createFileRoute } from "@tanstack/react-router";

import { XtworkSkillsSettings } from "../components/settings/XtworkSkillsSettings";

function SettingsSkillsRoute() {
  return <XtworkSkillsSettings />;
}

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SettingsSkillsRoute,
});
