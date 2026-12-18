import { useRouter, useRouterState } from "@tanstack/react-router";
import type { TeamStatusResponse } from "@t3tools/shared/xtworkTeam";
import { ChevronRightIcon, UsersRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useSidebar } from "../ui/sidebar";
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
    <div data-testid="team-sidebar-slot" className="my-1.5">
      <button
        type="button"
        data-testid="sidebar-team-link"
        aria-current={isActive ? "page" : undefined}
        className="group/team flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-[10px] border border-sidebar-border bg-background px-2.5 text-[13px] font-semibold text-sidebar-foreground shadow-xs hover:border-primary/30 hover:bg-primary/5 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-[current=page]:border-primary/30 aria-[current=page]:bg-primary/12 aria-[current=page]:text-primary aria-[current=page]:shadow-[inset_3px_0_var(--primary)] motion-safe:transition-transform motion-safe:duration-[130ms] motion-safe:active:not-focus-visible:scale-[.99]"
        onClick={() => {
          if (isMobile) setOpenMobile(false);
          void router?.navigate({ to: "/team" as never });
        }}
      >
        <UsersRoundIcon aria-hidden="true" className="size-[17px] text-primary" />
        <span className="mr-auto">团队</span>
        {dotClass ? (
          <span className="xtwork-tabular inline-flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
            <span className={`size-1.5 rounded-full ${dotClass}`} />
            {meta}
          </span>
        ) : null}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 transition-transform duration-150 ease-out motion-safe:group-hover/team:translate-x-0.5 motion-reduce:transition-none"
        />
      </button>
    </div>
  );
}
