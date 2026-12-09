import { useRouter, useRouterState } from "@tanstack/react-router";
import type { TeamStatusResponse } from "@t3tools/shared/xtworkTeam";
import { UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { TEAM_STATUS_CHANGED_EVENT, fetchTeamStatus } from "./teamApiClient";

function badgeToneClass(status: TeamStatusResponse | null): string | null {
  if (!status || status.mode === "none") return null;
  if (status.mode === "host") {
    if (!status.host?.running) return "bg-muted-foreground/45";
    if (status.host.relay.enabled && status.host.relay.state !== "connected") {
      return "bg-amber-500";
    }
    return "bg-emerald-500";
  }
  const clientState = status.client?.state;
  if (clientState === "connected") return "bg-emerald-500";
  if (clientState === "connecting") return "bg-amber-500";
  if (clientState === "error") return "bg-destructive";
  return "bg-muted-foreground/45";
}

function badgeLabel(status: TeamStatusResponse | null): string {
  if (!status || status.mode === "none") return "";
  if (status.mode === "host") {
    const online = status.host?.connectedMemberIds.length ?? 0;
    return online > 0 ? `${online} 在线` : "托管中";
  }
  if (status.client?.state === "connected") {
    return status.client.route === "lan" ? "局域网" : "中继";
  }
  if (status.client?.state === "offline") return "缓存";
  return "";
}

export function TeamSidebarSlot() {
  const router = useRouter({ warn: false });
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const { isMobile, setOpenMobile } = useSidebar();
  const [status, setStatus] = useState<TeamStatusResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchTeamStatus(controller.signal)
      .then((next: TeamStatusResponse) => {
        if (!controller.signal.aborted) {
          setStatus(next);
        }
      })
      .catch(() => {});
    return () => {
      controller.abort();
    };
  }, [pathname]);

  useEffect(() => {
    let activeController: AbortController | null = null;
    const onTeamStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<TeamStatusResponse | undefined>).detail;
      if (detail) {
        setStatus(detail);
        return;
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      void fetchTeamStatus(controller.signal)
        .then((next: TeamStatusResponse) => {
          if (!controller.signal.aborted) {
            setStatus(next);
          }
        })
        .catch(() => {});
    };
    window.addEventListener(TEAM_STATUS_CHANGED_EVENT, onTeamStatusChanged);
    return () => {
      window.removeEventListener(TEAM_STATUS_CHANGED_EVENT, onTeamStatusChanged);
      activeController?.abort();
    };
  }, []);

  const isActive = pathname === "/team" || pathname.startsWith("/team/");
  const dotClass = badgeToneClass(status);
  const meta = badgeLabel(status);

  return (
    <div data-testid="team-sidebar-slot" className="mb-1.5">
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            data-testid="sidebar-team-link"
            isActive={isActive}
            tooltip="团队频道"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              if (router) {
                void router.navigate({ to: "/team" as never });
              }
            }}
          >
            <UsersIcon />
            <span className="min-w-0 flex-1 truncate">团队</span>
            {dotClass ? (
              <span className="xtwork-tabular inline-flex items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                <span className={`size-1.5 rounded-full ${dotClass}`} />
                {meta ? <span className="xtwork-tabular">{meta}</span> : null}
              </span>
            ) : null}
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </div>
  );
}
