import { createFileRoute } from "@tanstack/react-router";
import { SidebarInset } from "../components/ui/sidebar";
import { XtworkTeamView } from "../components/team/XtworkTeamView";

export interface TeamRouteSearch {
  readonly channel?: string;
  readonly invite?: string;
}

function readOptionalSearchString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateTeamRouteSearch(search: Record<string, unknown>): TeamRouteSearch {
  const channel = readOptionalSearchString(search.channel);
  const invite = readOptionalSearchString(search.invite);
  return {
    ...(channel !== undefined ? { channel } : {}),
    ...(invite !== undefined ? { invite } : {}),
  };
}

function TeamRoute() {
  const search = Route.useSearch();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <XtworkTeamView
        {...(search.channel !== undefined ? { initialChannelId: search.channel } : {})}
        {...(search.invite !== undefined ? { initialInviteLink: search.invite } : {})}
      />
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/team")({
  validateSearch: validateTeamRouteSearch,
  component: TeamRoute,
});
