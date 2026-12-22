import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import type { ModelChannelsStoreSnapshot } from "../xtwork/modelChannelsStore";

export type OnboardingChapterId = "dispatch" | "cards" | "planning" | "workspace";

export interface OnboardingChapter {
  readonly id: OnboardingChapterId;
  readonly tabLabelZh: string;
  readonly tabLabelEn: string;
  readonly headlineZh: string;
  readonly headlineEn: string;
  readonly newInV2Zh: string;
  readonly newInV2En: string;
}

export const ONBOARDING_DEMO_PROMPT_ZH =
  "周五 15:00，三楼会议室，部门分享会共 45 分钟。先讲季度进展，再演示新流程，最后留 10 分钟答疑。帮我排一份议程，列出要提前确认的事。";

export const ONBOARDING_DEMO_PROMPT_EN =
  "Friday 15:00, Room 3F, 45-min team sharing: Q2 update, new workflow demo, and 10-min Q&A. Draft an agenda and list what I need to confirm first.";

export const ONBOARDING_CHAPTERS: readonly OnboardingChapter[] = [
  {
    id: "dispatch",
    tabLabelZh: "交办",
    tabLabelEn: "Assign",
    headlineZh: "周五的分享会，怎么准备？",
    headlineEn: "How should we prep Friday's sharing?",
    newInV2Zh: "新版可由总主管统一拆解和跟进事项，进展收在同一处查看。",
    newInV2En: "New: a Chief Navigator breaks down and tracks multi-step work in one place.",
  },
  {
    id: "cards",
    tabLabelZh: "跟进",
    tabLabelEn: "Track",
    headlineZh: "议程定了，演示用哪份数据？",
    headlineEn: "Agenda set—which data for the demo?",
    newInV2Zh: "新版把分派进展收在对话内任务卡里，点卡片就能直接引用回复。",
    newInV2En: "New: delegated progress lives in inline task cards with direct quote replies.",
  },
  {
    id: "planning",
    tabLabelZh: "安排",
    tabLabelEn: "Plan",
    headlineZh: "周四交提纲，周五开会",
    headlineEn: "Outline due Thursday, session on Friday",
    newInV2Zh: "新版内置侧栏待办与日程，在待办里排好时间的事项也会显示在日程里。",
    newInV2En: "New: built-in sidebar Todo and Calendar panels; scheduled todos also appear in Calendar.",
  },
  {
    id: "workspace",
    tabLabelZh: "整理",
    tabLabelEn: "Files",
    headlineZh: "做好的提纲放在哪？",
    headlineEn: "Where does the finished outline go?",
    newInV2Zh: "新版可把无项目成果原地存成项目，也能在侧栏授权接入本地笔记库。",
    newInV2En: "New: save a No-project workspace as a project in place, or authorize a local notes folder in the sidebar.",
  },
];

export type OnboardingModelStatusKind =
  | "checking"
  | "error"
  | "waiting"
  | "ready"
  | "sync-failed"
  | "signed-in-no-model"
  | "disconnected";

export interface OnboardingModelStatus {
  readonly kind: OnboardingModelStatusKind;
  readonly summaryText: string;
  readonly detailError: string | null;
}

export function isValidChannelsState(
  state: ModelChannelsStateView | null,
): state is ModelChannelsStateView {
  return (
    state !== null &&
    typeof state === "object" &&
    Array.isArray(state.channels) &&
    typeof state.companyAuth === "object" &&
    state.companyAuth !== null &&
    typeof state.companyAuth.phase === "string"
  );
}

function resolveReadyChannelLabel(state: ModelChannelsStateView, isEn: boolean): string {
  if (state.enabledModelCount === 0 && state.defaultModelSlug === "xtwork/standard") {
    return isEn ? "Standard" : "标准";
  }
  let channelName: string | null = null;
  if (state.defaultModelSlug) {
    const channelId = state.defaultModelSlug.split("/")[0];
    const matched = state.channels.find((channel) => channel.id === channelId && channel.enabled);
    if (matched?.name.trim()) channelName = matched.name.trim();
  }
  if (!channelName) {
    const firstEnabled = state.channels.find(
      (channel) => channel.enabled && channel.models.some((model) => model.enabled),
    );
    if (firstEnabled?.name.trim()) channelName = firstEnabled.name.trim();
  }
  if (channelName) {
    return state.enabledModelCount > 1
      ? isEn
        ? `${channelName} · ${state.enabledModelCount} models`
        : `${channelName} · ${state.enabledModelCount} 个模型`
      : channelName;
  }
  return isEn ? `${state.enabledModelCount} models` : `${state.enabledModelCount} 个模型`;
}

export function resolveOnboardingModelStatus(
  store: Pick<
    ModelChannelsStoreSnapshot,
    "state" | "loaded" | "loading" | "loadError" | "syncingCompany" | "lastSyncError"
  >,
  isEn: boolean,
): OnboardingModelStatus {
  const validState = isValidChannelsState(store.state) ? store.state : null;
  if (!store.loaded || (store.loading && validState === null)) {
    return {
      kind: "checking",
      summaryText: isEn ? "Checking model status…" : "正在检查模型状态…",
      detailError: null,
    };
  }
  if (store.loadError !== null || validState === null) {
    return {
      kind: "error",
      summaryText: isEn ? "Could not check model status." : "没能读取模型状态。",
      detailError: store.loadError,
    };
  }
  const hasEnabledModel =
    validState.enabledModelCount > 0 || validState.defaultModelSlug === "xtwork/standard";
  if (hasEnabledModel) {
    const readyLabel = resolveReadyChannelLabel(validState, isEn);
    return {
      kind: "ready",
      summaryText: isEn ? `Model ready · ${readyLabel}` : `模型已就绪 · ${readyLabel}`,
      detailError: null,
    };
  }
  if (validState.companyAuth.phase === "waiting" || validState.companyAuth.phase === "connecting") {
    return {
      kind: "waiting",
      summaryText: isEn ? "Waiting for WeCom verification…" : "正在等待企业微信扫码验证…",
      detailError: null,
    };
  }
  const syncError = validState.companyAuth.error?.trim() || store.lastSyncError?.trim() || null;
  if (validState.companyAuth.phase === "signed-in" && syncError) {
    return {
      kind: "sync-failed",
      summaryText: store.syncingCompany
        ? isEn
          ? "Syncing company models…"
          : "正在同步公司模型…"
        : isEn
          ? "Verified with WeCom, but model sync failed."
          : "已验证企业微信，模型同步失败。",
      detailError: store.syncingCompany ? null : syncError,
    };
  }
  if (validState.companyAuth.phase === "signed-in") {
    return {
      kind: "signed-in-no-model",
      summaryText: isEn
        ? "Verified with WeCom, but no company models are enabled."
        : "已验证企业微信，暂无可用公司模型。",
      detailError: null,
    };
  }
  return {
    kind: "disconnected",
    summaryText: isEn
      ? "Connect to send. You can write drafts first."
      : "连接后才能发送。也可以先写草稿。",
    detailError: null,
  };
}
