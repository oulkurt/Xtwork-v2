import { createFileRoute } from "@tanstack/react-router";
import { XtworkPrivacyPanel } from "../components/settings/XtworkPrivacyPanel";

export const Route = createFileRoute("/_chat/settings/privacy")({
  component: XtworkPrivacyPanel,
});
