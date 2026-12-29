import type { TeamDraft } from "@t3tools/shared/xtworkTeam";
import { useEffect, useRef, useState } from "react";
import { toastManager } from "../ui/toast";
import {
  clearTeamDraft,
  fetchTeamDraft,
  getTeamErrorMessage,
  saveTeamDraft,
} from "./teamApiClient";

type Drafts = Record<string, TeamDraft | null>;

export function useTeamDrafts(channelId: string | undefined, initial: TeamDraft | null) {
  const [drafts, setDrafts] = useState<Drafts>(() =>
    initial ? { [initial.channelId]: initial } : {},
  );
  const current = useRef(drafts);
  const draftEpochRef = useRef(0);
  const newest = useRef(initial?.createdAt ?? "");
  const undoing = useRef<TeamDraft | null>(null);
  const [revealed, setRevealed] = useState<TeamDraft | null>(null);
  const draft = channelId ? drafts[channelId] : undefined;
  const hasDrafts = Object.values(drafts).some(Boolean);

  function latest() {
    return Object.values(current.current).reduce<TeamDraft | null>(
      (last, item) => (item && (!last || item.createdAt > last.createdAt) ? item : last),
      null,
    );
  }

  function store(next: Drafts) {
    current.current = next;
    setDrafts(next);
  }

  function receive(next: TeamDraft | null, live: boolean) {
    draftEpochRef.current++;
    if (!next) {
      store({});
      setRevealed(null);
      return;
    }
    const previous = current.current[next.channelId];
    if (previous && previous.createdAt >= next.createdAt) return;
    const fresh = next.createdAt > newest.current;
    if (fresh) newest.current = next.createdAt;
    store({ ...current.current, [next.channelId]: next });
    const undo = undoing.current;
    const restored = undo && next.channelId === undo.channelId && next.text === undo.text;
    if (next.channelId === channelId) setRevealed(live && fresh && !restored ? next : null);
  }

  useEffect(
    () => () => {
      draftEpochRef.current++;
    },
    [],
  );

  useEffect(() => {
    setRevealed(null);
  }, [channelId]);

  useEffect(() => {
    if (!channelId || draft !== undefined || !hasDrafts) return;
    const controller = new AbortController();
    void fetchTeamDraft(channelId, controller.signal)
      .then(({ draft: saved }) => {
        if (controller.signal.aborted || current.current[channelId] !== undefined) return;
        if (saved) receive(saved, false);
        else store({ ...current.current, [channelId]: null });
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          toastManager.add({
            type: "error",
            title: getTeamErrorMessage(cause, "无法读取频道草稿。"),
          });
      });
    return () => controller.abort();
  }, [channelId, draft, hasDrafts]);

  async function clear(snapshot: TeamDraft) {
    const id = snapshot.channelId;
    if (current.current[id] !== snapshot) return;
    draftEpochRef.current++;
    await clearTeamDraft(id);
    draftEpochRef.current++;
    if (current.current[id] === snapshot) store({ ...current.current, [id]: null });
  }

  async function restore(snapshot: TeamDraft) {
    draftEpochRef.current++;
    undoing.current = snapshot;
    try {
      const saved = await saveTeamDraft({
        channelId: snapshot.channelId,
        text: snapshot.text,
        ...(snapshot.replyToId ? { replyToId: snapshot.replyToId } : {}),
      });
      receive(saved.draft, false);
    } finally {
      undoing.current = null;
    }
  }

  return {
    draft: draft ?? null,
    liveDraftId: draft && revealed === draft ? draft.createdAt : null,
    getEpoch: () => draftEpochRef.current,
    latest,
    receive,
    clear,
    restore,
  };
}
