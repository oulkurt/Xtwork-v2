import type { TeamChannel, TeamShareableThread } from "@t3tools/shared/xtworkTeam";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { fetchShareableThreads, getTeamErrorMessage, shareTeamThread } from "./teamApiClient";
import { useTeamAction } from "./TeamControls";

export function useTeamThreads(channels: readonly TeamChannel[]) {
  const [threads, setThreads] = useState<readonly TeamShareableThread[] | null>(null);
  const [error, setError] = useState("");
  const { run, pending } = useTeamAction();
  const request = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    void fetchShareableThreads(controller.signal)
      .then(({ threads }) => {
        if (!controller.signal.aborted) setThreads(threads);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(getTeamErrorMessage(cause, "无法读取本地对话。"));
      })
      .finally(() => {
        if (request.current === controller) request.current = null;
      });
  }, []);
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );
  const available = threads?.filter(
    (thread) =>
      !channels.some(
        (channel) => channel.kind === "thread" && channel.linkedThreadId === thread.id,
      ),
  );
  return { available, load, error, run, pending };
}

export type TeamThreads = ReturnType<typeof useTeamThreads>;

export function TeamThreadPicker({
  source,
  onShare,
}: {
  source: TeamThreads;
  onShare: (channel: TeamChannel) => void;
}) {
  const { available, load, error, run, pending } = source;
  const [filter, setFilter] = useState("");
  useEffect(load, [load]);
  const matches = available?.filter((thread) =>
    [thread.title, thread.projectTitle].some((value) =>
      value?.toLowerCase().includes(filter.trim().toLowerCase()),
    ),
  );
  return (
    <div className="space-y-2 text-xs">
      <p className="leading-relaxed text-muted-foreground">
        共享后，团队成员可以阅读这段对话已有的文字消息。
      </p>
      <Input
        size="compact"
        placeholder="搜索本地对话"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
          <Button variant="ghost" size="xs" onClick={load}>
            重试
          </Button>
        </p>
      ) : !matches ? (
        <p>正在读取对话…</p>
      ) : !matches.length ? (
        <p className="text-muted-foreground">没有可共享的对话</p>
      ) : (
        matches.map((thread) => (
          <div className="flex items-center gap-1 border-b border-border/50 py-2" key={thread.id}>
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium" title={thread.title}>
                {thread.title}
              </p>
              {thread.projectTitle && (
                <p className="truncate text-muted-foreground">{thread.projectTitle}</p>
              )}
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() =>
                void run(async () => {
                  const { channel } = await shareTeamThread({ threadId: thread.id });
                  onShare(channel);
                })
              }
            >
              共享到团队
            </Button>
          </div>
        ))
      )}
    </div>
  );
}
