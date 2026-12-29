import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type MessageId,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { CopyIcon, RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type DraftId,
  type DraftThreadEnvMode,
  finalizePromotedDraftThreadByRef,
  type PendingSendRecord,
  useComposerDraftStore,
  usePendingSendRecords,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { connectionAtomRuntime } from "../../connection/runtime";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import { newDraftId, newThreadId } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject, readThreadShell, useQuietThreadShells } from "../../state/entities";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNavigatorLang } from "../leader/leaderTypes";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { armFreshSession, disarmFreshSession } from "./freshSessionArms";

const pendingSendDeliveryStatusRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:pending-send-delivery-status-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
  concurrency: { mode: "parallel" },
});

const PENDING_RECHECK_DELAY_MS = 800;

type SlotProbeOutcome = {
  readonly version: string;
  readonly status: "verified-absent" | "pending" | "failed";
};

type RecordVerificationStatus = "checking" | "verified-absent" | "failed";

function projectionHasMessageId(
  projection: Pick<ThreadStructure, "messages" | "runs"> | null | undefined,
  messageId: MessageId | undefined,
): boolean {
  if (!projection || messageId === undefined) {
    return false;
  }
  return (
    projection.messages.some((message) => message.id === messageId) ||
    projection.runs.some((run) => run.userMessageId === messageId)
  );
}

function findPendingRecordById(recordId: string): PendingSendRecord | null {
  const byKey = useComposerDraftStore.getState().pendingSendsByThreadKey;
  for (const list of Object.values(byKey)) {
    const match = list.find((item) => item.id === recordId);
    if (match) {
      return match;
    }
  }
  return null;
}

function summarizePendingSend(
  record: PendingSendRecord,
  status: RecordVerificationStatus,
  isEn: boolean,
): string {
  const parts: string[] = [];
  if (status === "checking") {
    parts.push(isEn ? "Verifying delivery status…" : "正在核验是否已送达…");
  } else if (status === "failed") {
    parts.push(
      isEn
        ? "Could not verify delivery — retry check before restoring"
        : "核验失败，为避免重复发送暂不可恢复",
    );
  }
  if (record.kind === "multi" && record.pendingTargets && record.pendingTargets.length > 0) {
    const models = record.pendingTargets.map((target) => target.modelSelection.model).join(" / ");
    parts.push(isEn ? `Pending targets: ${models}` : `待确认目标：${models}`);
  } else if (record.modelSelection) {
    parts.push(
      isEn ? `Model: ${record.modelSelection.model}` : `原模型：${record.modelSelection.model}`,
    );
  }
  if (record.freshContext) {
    parts.push(isEn ? "Fresh topic" : "新话题");
  }
  const imageCount = record.draft.attachments.length;
  const fileCount = record.draft.files?.length ?? 0;
  if (imageCount > 0) {
    parts.push(isEn ? `${imageCount} image${imageCount > 1 ? "s" : ""}` : `含 ${imageCount} 张图片`);
  }
  if (fileCount > 0) {
    parts.push(isEn ? `${fileCount} file${fileCount > 1 ? "s" : ""}` : `含 ${fileCount} 个文件`);
  }
  const trimmed = record.draft.prompt.replace(/\s+/g, " ").trim();
  if (trimmed.length > 0) {
    const snippet = trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed;
    parts.push(isEn ? `Content: "${snippet}"` : `内容：“${snippet}”`);
  }
  return parts.join(" · ");
}

export function usePendingSendRecoveryBanners(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly isServerThread: boolean;
  readonly activeServerThreadId: ThreadId | null;
  readonly activeThreadStatus: EnvironmentThreadStatus;
  readonly activeProjectId: ProjectId | null;
  readonly activeLogicalProjectKey: string | null;
  readonly activeThreadBranch: string | null;
  readonly activeThreadWorktreePath: string | null;
  readonly activeThreadEnvMode: DraftThreadEnvMode;
  readonly activeThreadRuntimeMode: RuntimeMode;
  readonly serverProjection: Pick<ThreadStructure, "messages" | "runs"> | null | undefined;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly composerImagesRef: { current: ComposerImageAttachment[] };
  readonly composerFilesRef: { current: ComposerFileAttachment[] };
  readonly composerTerminalContextsRef: { current: TerminalContextDraft[] };
  readonly onNavigateToDraft: (draftId: DraftId) => void;
}): ReadonlyArray<ComposerBannerStackItem> {
  const {
    environmentId,
    routeThreadKey,
    composerDraftTarget,
    isServerThread,
    activeServerThreadId,
    activeThreadStatus,
    activeProjectId,
    activeLogicalProjectKey,
    activeThreadBranch,
    activeThreadWorktreePath,
    activeThreadEnvMode,
    activeThreadRuntimeMode,
    serverProjection,
    composerRef,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    onNavigateToDraft,
  } = input;
  const isEn = useNavigatorLang() === "en";
  const pendingRecords = usePendingSendRecords(composerDraftTarget);
  const persistedFanoutSelections = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.fanoutModelSelections ?? null,
  );
  const quietThreadShells = useQuietThreadShells();
  const liveShellEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const readDeliveryStatus = useAtomCommand(pendingSendDeliveryStatusRead, {
    reportFailure: false,
    reportDefect: false,
  });
  const readDeliveryStatusRef = useRef(readDeliveryStatus);
  readDeliveryStatusRef.current = readDeliveryStatus;
  const mountedRef = useRef(true);
  const inFlightProbesRef = useRef(new Map<string, string>());
  const [probeOutcomesBySlot, setProbeOutcomesBySlot] = useState<Record<string, SlotProbeOutcome>>(
    () => ({}),
  );
  const [recheckNonce, setRecheckNonce] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightProbesRef.current.clear();
    };
  }, []);

  const hasPendingOutcome = Object.values(probeOutcomesBySlot).some(
    (outcome) => outcome.status === "pending",
  );
  useEffect(() => {
    if (!hasPendingOutcome) {
      return;
    }
    const timer = window.setTimeout(() => {
      setProbeOutcomesBySlot((previous) => {
        let changed = false;
        const next: Record<string, SlotProbeOutcome> = {};
        for (const [key, value] of Object.entries(previous)) {
          if (value.status === "pending") {
            changed = true;
          } else {
            next[key] = value;
          }
        }
        return changed ? next : previous;
      });
    }, PENDING_RECHECK_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [hasPendingOutcome, probeOutcomesBySlot]);

  useEffect(() => {
    if (!persistedFanoutSelections || persistedFanoutSelections.length === 0) {
      return;
    }
    const atom = draftFanoutSelectionsAtom(routeThreadKey);
    if (appAtomRegistry.get(atom) === null) {
      appAtomRegistry.set(atom, persistedFanoutSelections);
    }
  }, [persistedFanoutSelections, routeThreadKey]);

  const findLiveShell = (recordEnvId: EnvironmentId, targetThreadId: ThreadId) =>
    quietThreadShells.find(
      (shell) => shell.environmentId === recordEnvId && shell.id === targetThreadId,
    ) ?? readThreadShell(scopeThreadRef(recordEnvId, targetThreadId));

  const buildProbeVersion = (
    recordEnvId: EnvironmentId,
    targetThreadId: ThreadId,
    messageId: MessageId,
    shellVersion: string,
  ) => `${recordEnvId}:${targetThreadId}:${messageId}:${shellVersion}`;

  const getTargetSlotStatus = (
    recordEnvId: EnvironmentId,
    targetThreadId: ThreadId | undefined,
    messageId: MessageId | undefined,
    slotKey: string,
    requiresActiveThreadLive: boolean,
  ): RecordVerificationStatus => {
    if (targetThreadId === undefined || messageId === undefined) {
      return "failed";
    }
    if (!liveShellEnvironmentIds.has(recordEnvId)) {
      return "checking";
    }
    if (requiresActiveThreadLive && (activeThreadStatus !== "live" || serverProjection == null)) {
      return "checking";
    }
    const shell = findLiveShell(recordEnvId, targetThreadId);
    const shellVersion = shell ? `${shell.updatedAt ?? ""}:${shell.latestRun?.runId ?? ""}` : "none";
    const probeVersion = buildProbeVersion(recordEnvId, targetThreadId, messageId, shellVersion);
    const outcome = probeOutcomesBySlot[slotKey];
    if (outcome?.version === probeVersion) {
      return outcome.status === "pending" ? "checking" : outcome.status;
    }
    return "checking";
  };

  const getRecordVerificationStatus = (record: PendingSendRecord): RecordVerificationStatus => {
    if (record.verifiedAbsent === true) {
      return "verified-absent";
    }
    const recordEnvId = record.environmentId ?? environmentId;
    if (record.kind === "turn") {
      if (record.messageId === undefined) {
        return "failed";
      }
      const matchesActiveServerThread =
        !record.isLocalDraftThread &&
        recordEnvId === environmentId &&
        isServerThread &&
        (record.targetThreadId === undefined || record.targetThreadId === activeServerThreadId);
      const effectiveTargetThreadId = matchesActiveServerThread
        ? (record.targetThreadId ?? activeServerThreadId ?? undefined)
        : record.targetThreadId;
      if (
        matchesActiveServerThread &&
        liveShellEnvironmentIds.has(recordEnvId) &&
        activeThreadStatus === "live" &&
        projectionHasMessageId(serverProjection, record.messageId)
      ) {
        return "checking";
      }
      return getTargetSlotStatus(
        recordEnvId,
        effectiveTargetThreadId,
        record.messageId,
        record.id,
        matchesActiveServerThread,
      );
    }
    if (record.kind === "side") {
      return getTargetSlotStatus(
        recordEnvId,
        record.targetThreadId,
        record.messageId,
        record.id,
        false,
      );
    }
    const targets = record.pendingTargets ?? [];
    if (targets.length === 0) {
      return "failed";
    }
    let hasFailed = false;
    for (const target of targets) {
      const targetStatus = getTargetSlotStatus(
        recordEnvId,
        target.targetThreadId,
        target.messageId,
        `${record.id}:${target.targetKey}`,
        false,
      );
      if (targetStatus === "checking") {
        return "checking";
      }
      if (targetStatus === "failed") {
        hasFailed = true;
      }
    }
    return hasFailed ? "failed" : "verified-absent";
  };

  useEffect(() => {
    const activeSlotKeys = new Set<string>();
    for (const record of pendingRecords) {
      if (!record.recovered || record.verifiedAbsent === true) {
        continue;
      }
      if (record.kind === "multi") {
        for (const target of record.pendingTargets ?? []) {
          activeSlotKeys.add(`${record.id}:${target.targetKey}`);
        }
      } else {
        activeSlotKeys.add(record.id);
      }
    }
    setProbeOutcomesBySlot((previous) => {
      let changed = false;
      const next: Record<string, SlotProbeOutcome> = {};
      for (const [key, value] of Object.entries(previous)) {
        if (activeSlotKeys.has(key)) {
          next[key] = value;
        } else {
          changed = true;
        }
      }
      return changed ? next : previous;
    });
    if (pendingRecords.length === 0) {
      return;
    }
    const store = useComposerDraftStore.getState();

    const verifyTargetExact = (
      recordEnvId: EnvironmentId,
      targetThreadId: ThreadId,
      messageId: MessageId,
      slotKey: string,
      onConfirmed: () => void,
    ) => {
      if (!liveShellEnvironmentIds.has(recordEnvId)) {
        return;
      }
      const shell = findLiveShell(recordEnvId, targetThreadId);
      const shellVersion = shell ? `${shell.updatedAt ?? ""}:${shell.latestRun?.runId ?? ""}` : "none";
      const probeVersion = buildProbeVersion(recordEnvId, targetThreadId, messageId, shellVersion);
      if (
        inFlightProbesRef.current.get(slotKey) === probeVersion ||
        probeOutcomesBySlot[slotKey]?.version === probeVersion
      ) {
        return;
      }
      inFlightProbesRef.current.set(slotKey, probeVersion);
      const runProbe = async (): Promise<"confirmed" | "verified-absent" | "pending" | "failed"> => {
        try {
          const result = await readDeliveryStatusRef.current({
            environmentId: recordEnvId,
            input: {
              threadId: targetThreadId,
              messageId,
            },
          });
          if (result._tag !== "Success") {
            return "failed";
          }
          if (result.value.status === "confirmed") {
            return "confirmed";
          }
          if (result.value.status === "pending") {
            return "pending";
          }
          return "verified-absent";
        } catch {
          return "failed";
        }
      };
      void runProbe()
        .then((outcome) => {
          if (!mountedRef.current) {
            return;
          }
          if (outcome === "confirmed") {
            setProbeOutcomesBySlot((previous) => {
              if (!(slotKey in previous)) {
                return previous;
              }
              const { [slotKey]: _removed, ...rest } = previous;
              return rest;
            });
            onConfirmed();
            return;
          }
          setProbeOutcomesBySlot((previous) => ({
            ...previous,
            [slotKey]: { version: probeVersion, status: outcome },
          }));
        })
        .finally(() => {
          if (inFlightProbesRef.current.get(slotKey) === probeVersion) {
            inFlightProbesRef.current.delete(slotKey);
          }
        });
    };

    for (const record of pendingRecords) {
      if (!record.recovered || record.verifiedAbsent === true) {
        continue;
      }
      const recordEnvId = record.environmentId ?? environmentId;
      if (record.kind === "turn") {
        if (record.messageId === undefined) {
          continue;
        }
        const matchesActiveServerThread =
          !record.isLocalDraftThread &&
          recordEnvId === environmentId &&
          isServerThread &&
          (record.targetThreadId === undefined || record.targetThreadId === activeServerThreadId);
        if (matchesActiveServerThread) {
          if (
            !liveShellEnvironmentIds.has(recordEnvId) ||
            activeThreadStatus !== "live" ||
            serverProjection == null ||
            activeServerThreadId === null
          ) {
            continue;
          }
          if (projectionHasMessageId(serverProjection, record.messageId)) {
            store.dismissPendingSendRecord(composerDraftTarget, record.id);
            if (record.freshSessionArm !== undefined) {
              disarmFreshSession(routeThreadKey, record.freshSessionArm);
            }
            continue;
          }
          const targetThreadId = record.targetThreadId ?? activeServerThreadId;
          verifyTargetExact(
            recordEnvId,
            targetThreadId,
            record.messageId,
            record.id,
            () => {
              const currentRecord = findPendingRecordById(record.id);
              if (!currentRecord) {
                return;
              }
              useComposerDraftStore.getState().dismissPendingSendRecord(composerDraftTarget, record.id);
              if (currentRecord.freshSessionArm !== undefined) {
                disarmFreshSession(routeThreadKey, currentRecord.freshSessionArm);
              }
            },
          );
          continue;
        }
        if (record.targetThreadId !== undefined) {
          const targetThreadId = record.targetThreadId;
          verifyTargetExact(
            recordEnvId,
            targetThreadId,
            record.messageId,
            record.id,
            () => {
              const currentRecord = findPendingRecordById(record.id);
              if (!currentRecord) {
                return;
              }
              useComposerDraftStore.getState().dismissPendingSendRecord(composerDraftTarget, record.id);
              if (currentRecord.freshSessionArm !== undefined) {
                disarmFreshSession(routeThreadKey, currentRecord.freshSessionArm);
              }
              if (currentRecord.isLocalDraftThread) {
                finalizePromotedDraftThreadByRef(scopeThreadRef(recordEnvId, targetThreadId));
              }
            },
          );
        }
        continue;
      }
      if (record.kind === "side") {
        if (record.targetThreadId === undefined || record.messageId === undefined) {
          continue;
        }
        verifyTargetExact(
          recordEnvId,
          record.targetThreadId,
          record.messageId,
          record.id,
          () => {
            if (!findPendingRecordById(record.id)) {
              return;
            }
            useComposerDraftStore.getState().dismissPendingSendRecord(composerDraftTarget, record.id);
          },
        );
        continue;
      }
      if (record.kind === "multi" && record.pendingTargets && record.pendingTargets.length > 0) {
        for (const target of record.pendingTargets) {
          verifyTargetExact(
            recordEnvId,
            target.targetThreadId,
            target.messageId,
            `${record.id}:${target.targetKey}`,
            () => {
              const currentRecord = findPendingRecordById(record.id);
              if (
                !currentRecord?.pendingTargets?.some((entry) => entry.targetKey === target.targetKey)
              ) {
                return;
              }
              useComposerDraftStore
                .getState()
                .commitPendingSendTargetAck(composerDraftTarget, record.id, target.targetKey);
            },
          );
        }
      }
    }
  }, [
    activeServerThreadId,
    activeThreadStatus,
    composerDraftTarget,
    environmentId,
    isServerThread,
    liveShellEnvironmentIds,
    pendingRecords,
    probeOutcomesBySlot,
    quietThreadShells,
    recheckNonce,
    routeThreadKey,
    serverProjection,
  ]);

  const recoverable = pendingRecords.filter((record) => record.recovered);
  if (recoverable.length === 0) {
    return [];
  }

  const handleRetryVerification = (record: PendingSendRecord) => {
    const slotKeys =
      record.kind === "multi"
        ? (record.pendingTargets ?? []).map((target) => `${record.id}:${target.targetKey}`)
        : [record.id];
    for (const slotKey of slotKeys) {
      inFlightProbesRef.current.delete(slotKey);
    }
    setProbeOutcomesBySlot((previous) => {
      const next = { ...previous };
      let changed = false;
      for (const slotKey of slotKeys) {
        if (slotKey in next) {
          delete next[slotKey];
          changed = true;
        }
      }
      return changed ? next : previous;
    });
    setRecheckNonce((count) => count + 1);
  };

  return recoverable.map((record) => {
    const verificationStatus = getRecordVerificationStatus(record);
    const hasText = record.draft.prompt.trim().length > 0;
    const targetEnvId = record.environmentId ?? environmentId;
    const targetProjectId =
      record.projectId ?? (targetEnvId === environmentId ? activeProjectId : null);
    const targetContextMismatch =
      targetEnvId !== environmentId ||
      (record.projectId !== undefined && record.projectId !== activeProjectId);
    const restoresMultiToNewDraft =
      record.kind === "multi" && (isServerThread || targetContextMismatch);
    const title =
      record.kind === "multi"
        ? isEn
          ? "Unconfirmed multi-model send"
          : "有未确认的多模型发送"
        : record.kind === "side"
          ? isEn
            ? "Unconfirmed side-chat message"
            : "有未确认的侧边对话消息"
          : record.freshContext
            ? isEn
              ? "Unconfirmed fresh-topic message"
              : "有未确认的新话题消息"
            : isEn
              ? "Unconfirmed message"
              : "有未确认的消息";
    const description = summarizePendingSend(record, verificationStatus, isEn);

    const handleRestore = () => {
      if (getRecordVerificationStatus(record) !== "verified-absent") {
        return;
      }
      if (restoresMultiToNewDraft) {
        const targetProject =
          targetProjectId !== null
            ? readProject(scopeProjectRef(targetEnvId, targetProjectId))
            : null;
        if (targetProjectId === null || targetProject === null) {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: isEn
                ? "Original environment or project unavailable"
                : "原环境或原项目当前不可用",
              description: isEn
                ? "This unconfirmed send stays preserved here without switching environments or projects. Copy it or wait until the original project is available."
                : "已保留原待确认记录且不会静默切换到其他环境或项目；可先复制内容，或待原项目恢复后再重试。",
            }),
          );
          return;
        }
        const nextDraftId = newDraftId();
        const nextThreadId = newThreadId();
        const sameEnv = targetEnvId === environmentId;
        const result = useComposerDraftStore
          .getState()
          .restoreMultiPendingSendToNewDraftThread(composerDraftTarget, record.id, {
            draftId: nextDraftId,
            threadId: nextThreadId,
            environmentId: targetEnvId,
            projectId: targetProjectId,
            logicalProjectKey:
              record.logicalProjectKey ??
              (sameEnv ? activeLogicalProjectKey : null) ??
              `${targetEnvId}:${targetProjectId}`,
            branch: record.branch !== undefined ? record.branch : sameEnv ? activeThreadBranch : null,
            worktreePath:
              record.worktreePath !== undefined
                ? record.worktreePath
                : sameEnv
                  ? activeThreadWorktreePath
                  : null,
            envMode: record.envMode ?? (sameEnv ? activeThreadEnvMode : "local"),
            runtimeMode: record.runtimeMode ?? null,
          });
        if (result.status !== "restored") {
          return;
        }
        const nextRouteKey = scopedThreadKey(scopeThreadRef(targetEnvId, nextThreadId));
        appAtomRegistry.set(
          draftFanoutSelectionsAtom(nextRouteKey),
          (result.record.pendingTargets ?? []).map((target) => target.modelSelection),
        );
        onNavigateToDraft(nextDraftId);
        return;
      }
      if (targetContextMismatch) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: isEn
              ? "Original environment or project changed"
              : "原环境或原项目已变更",
            description: isEn
              ? "This unconfirmed send stays preserved here without switching environments or projects. Switch back to the original environment or copy its content."
              : "已保留原待确认记录且不会静默切换到当前环境或项目；请切回原环境或原项目后再恢复，或先复制内容。",
          }),
        );
        return;
      }
      const result = useComposerDraftStore
        .getState()
        .restorePendingSendRecordToDraft(composerDraftTarget, record.id);
      if (result.status === "composer-not-empty") {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: isEn ? "Clear current draft first" : "请先处理当前草稿",
            description: isEn
              ? "Send, stash, or clear your current draft before restoring so the two messages stay separate."
              : "当前输入框已有草稿，请先发送、暂存或清空后再恢复，避免与未确认消息混在一起。",
          }),
        );
        return;
      }
      if (result.status !== "restored") {
        return;
      }
      if (result.record.freshContext) {
        armFreshSession(routeThreadKey);
      }
      if (
        result.record.kind === "multi" &&
        result.record.pendingTargets &&
        result.record.pendingTargets.length > 0
      ) {
        appAtomRegistry.set(
          draftFanoutSelectionsAtom(routeThreadKey),
          result.record.pendingTargets.map((target) => target.modelSelection),
        );
      } else {
        appAtomRegistry.set(draftFanoutSelectionsAtom(routeThreadKey), null);
      }
      promptRef.current = result.liveDraft.prompt;
      composerImagesRef.current = result.liveDraft.images;
      composerFilesRef.current = result.liveDraft.files;
      composerTerminalContextsRef.current = result.liveDraft.terminalContexts;
      composerRef.current?.resetCursorState({
        cursor: collapseExpandedComposerCursor(
          result.liveDraft.prompt,
          result.liveDraft.prompt.length,
        ),
        prompt: result.liveDraft.prompt,
        detectTrigger: true,
      });
    };

    const handleCopy = () => {
      void writeTextToClipboard(record.draft.prompt, {
        target: "unconfirmed message",
        unavailableMessage: msg("Clipboard API is unavailable while copying message."),
        failureMessage: msg("Failed to copy message to the clipboard."),
      }).catch(() => undefined);
    };

    const handleDismiss = () => {
      useComposerDraftStore.getState().dismissPendingSendRecord(composerDraftTarget, record.id);
    };

    return {
      id: `pending-send-recovery:${record.id}`,
      variant: "warning",
      icon: <TriangleAlertIcon aria-hidden="true" />,
      title,
      description,
      dismissLabel: isEn ? "Discard unconfirmed message" : "丢弃这条未确认消息",
      onDismiss: handleDismiss,
      actions: (
        <div className="flex items-center gap-1">
          {verificationStatus === "failed" ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`pending-send-recheck-${record.id}`}
              onClick={() => handleRetryVerification(record)}
            >
              <RotateCcwIcon className="size-3" aria-hidden="true" />
              {isEn ? "Retry check" : "重新核验"}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={verificationStatus === "checking"}
              data-testid={`pending-send-restore-${record.id}`}
              onClick={handleRestore}
            >
              <RotateCcwIcon className="size-3" aria-hidden="true" />
              {verificationStatus === "checking"
                ? isEn
                  ? "Checking…"
                  : "核验中…"
                : restoresMultiToNewDraft
                  ? isEn
                    ? "Restore in new draft"
                    : "恢复到新草稿"
                  : isEn
                    ? "Restore"
                    : "恢复到输入框"}
            </Button>
          )}
          {hasText ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid={`pending-send-copy-${record.id}`}
              onClick={handleCopy}
            >
              <CopyIcon className="size-3" aria-hidden="true" />
              {isEn ? "Copy" : "复制"}
            </Button>
          ) : null}
        </div>
      ),
    } satisfies ComposerBannerStackItem;
  });
}
