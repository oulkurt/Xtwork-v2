import {
  DEFAULT_TEAM_HOST_PORT,
  DEFAULT_TEAM_POLICY,
  DEFAULT_TEAM_RELAY_URL,
  TEAM_MAX_IMAGES_PER_POST,
  TEAM_MAX_MESSAGE_LENGTH,
  TEAM_ORGANIZER_ID,
  matchesTeamMention,
  parseTeamInviteLink,
  type TeamAttachment,
  type TeamChannel,
  type TeamImageUploadInput,
  type TeamInviteCreated,
  type TeamInviteRecord,
  type TeamMembersView,
  type TeamMessage,
  type TeamPolicy,
  type TeamPolicyMode,
  type TeamStatusResponse,
  type TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  CornerUpLeftIcon,
  GlobeIcon,
  HashIcon,
  ImagePlusIcon,
  Link2Icon,
  Loader2Icon,
  LogOutIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlusIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SearchIcon,
  SendHorizontalIcon,
  ServerIcon,
  ShieldIcon,
  SparklesIcon,
  Trash2Icon,
  UserPlusIcon,
  UsersIcon,
  WifiIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { cn } from "~/lib/utils";
import { isElectron } from "../../env";
import {
  notifyScrollProviderUpdated,
  registerScrollProvider,
  type ScrollLandmarkItem,
} from "../xtwork/xtworkScrollbars";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { KubaiHeroIcon } from "../ui/KubaiHeroIcon";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import {
  clearTeamDraft,
  compressTeamImageFile,
  createTeamChannel,
  createTeamHostInvite,
  disableTeamHost,
  dispatchTeamStatusChanged,
  enableTeamHost,
  fetchTeamAttachmentObjectUrl,
  fetchTeamChannelMessages,
  fetchTeamChannels,
  fetchTeamHostInvites,
  fetchTeamMembers,
  fetchTeamPolicy,
  fetchTeamStatus,
  getTeamErrorMessage,
  joinTeam,
  leaveTeam,
  revokeTeamHostInvite,
  revokeTeamMember,
  saveTeamDraft,
  searchTeamMessages,
  submitTeamChannelMessage,
  subscribeTeamEvents,
  updateTeamHostRelay,
  updateTeamPolicy,
  updateTeamProfile,
  type TeamSearchResult,
} from "./teamApiClient";
import {
  applyTeamMessageDelta,
  buildQuoteSnippet,
  clearStreamingDeltasForChannel,
  computeChannelUnreadCount,
  deriveTeamAvatarColor,
  deriveTeamConnectionSummary,
  describeTeamSubmitNotice,
  formatRelayHost,
  formatTeamMessageTime,
  formatTeamRelativeTime,
  formatTopicsText,
  getStreamingDeltasForChannel,
  getTeamInitials,
  mergeTeamMessages,
  parseTopicsText,
  pruneStreamingDeltasForMessage,
  resolveTeamAvatarUrl,
  type TeamStatusBadgeTone,
  type TeamStatusPill,
  type TeamStreamingDeltaMap,
} from "./teamViewHelpers";
import "./teamStyles.css";

export interface XtworkTeamViewProps {
  readonly initialChannelId?: string;
  readonly initialInviteLink?: string;
}

type OnboardingTab = "host" | "join";
type HostDrawerTab = "members" | "settings";

interface PendingReplyTarget {
  readonly messageId: string;
  readonly authorName: string;
  readonly quote: string;
}

interface PendingUploadImage {
  readonly localId: string;
  readonly input: TeamImageUploadInput;
  readonly byteSize: number;
}

interface OptimisticTeamMessage {
  readonly localId: string;
  readonly channelId: string;
  readonly text: string;
  readonly files: ReadonlyArray<TeamImageUploadInput>;
  readonly pendingImages: ReadonlyArray<PendingUploadImage>;
  readonly replyToId: string | null;
  readonly quote: string | null;
  readonly askTeamAi: boolean;
  readonly createdAt: string;
  readonly status: "sending" | "failed";
  readonly errorMessage?: string;
}

interface LightboxImageState {
  readonly src: string;
  readonly name: string;
  readonly size: number;
  readonly attachmentUrl?: string;
}

type ConfirmActionState =
  | { readonly kind: "revoke_member"; readonly memberId: string; readonly memberName: string }
  | { readonly kind: "disable_host" }
  | { readonly kind: "leave_team" };

const POLICY_MODE_OPTIONS: ReadonlyArray<{
  readonly value: TeamPolicyMode;
  readonly label: string;
  readonly description: string;
}> = [
  { value: "silent", label: "静默", description: "仅同步成员讨论，团队小瞳不主动回复。" },
  { value: "on_mention", label: "仅 @小瞳", description: "提及 @小瞳 或勾选询问开关时回复。" },
  { value: "topics", label: "关键词触发", description: "命中下方主题词或被提及时回复。" },
];

const INVITE_TTL_OPTIONS: ReadonlyArray<{ readonly hours: number; readonly label: string }> = [
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
  { hours: 720, label: "30 天" },
];

const STATUS_TONE_CLASSES: Readonly<Record<TeamStatusBadgeTone, string>> = {
  success:
    "border-emerald-500/25 bg-emerald-500/[0.08] text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/[0.1] dark:text-emerald-300",
  warning:
    "border-amber-500/25 bg-amber-500/[0.08] text-amber-700 dark:border-amber-400/25 dark:bg-amber-400/[0.1] dark:text-amber-300",
  danger:
    "border-rose-500/25 bg-rose-500/[0.08] text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/[0.1] dark:text-rose-300",
  muted: "border-border/70 bg-muted/60 text-muted-foreground",
};

const STATUS_DOT_CLASSES: Readonly<Record<TeamStatusBadgeTone, string>> = {
  success: "bg-emerald-500 dark:bg-emerald-400",
  warning: "bg-amber-500 dark:bg-amber-400",
  danger: "bg-rose-500 dark:bg-rose-400",
  muted: "bg-muted-foreground/60",
};

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function TeamStatusBadge({ pill }: { readonly pill: TeamStatusPill }) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-1 text-[11px] leading-none font-medium",
        STATUS_TONE_CLASSES[pill.tone],
      )}
      title={pill.detail ?? pill.label}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASSES[pill.tone])} />
      <span className="truncate">{pill.label}</span>
    </span>
  );
}

function TeamAvatar({
  name,
  avatarHash,
  isAssistant = false,
  size = "md",
}: {
  readonly name: string;
  readonly avatarHash?: string | null;
  readonly isAssistant?: boolean;
  readonly size?: "sm" | "md";
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const pixelSize = size === "sm" ? 48 : 64;
  const gravatarUrl = useMemo(
    () => (isAssistant ? null : resolveTeamAvatarUrl(avatarHash, pixelSize)),
    [avatarHash, isAssistant, pixelSize],
  );

  useEffect(() => {
    setImgFailed(false);
  }, [gravatarUrl]);

  const sizeClass = size === "sm" ? "size-6 text-[10px]" : "size-8 text-xs";

  if (isAssistant) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary",
          sizeClass,
        )}
      >
        <SparklesIcon className={size === "sm" ? "size-3" : "size-4"} />
      </span>
    );
  }

  if (gravatarUrl && !imgFailed) {
    return (
      <img
        alt={name}
        className={cn("shrink-0 rounded-lg border border-border/50 object-cover", sizeClass)}
        loading="lazy"
        onError={() => setImgFailed(true)}
        src={gravatarUrl}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg font-semibold text-white select-none",
        sizeClass,
      )}
      style={{ backgroundColor: deriveTeamAvatarColor(name) }}
    >
      {getTeamInitials(name)}
    </span>
  );
}

const TeamAttachmentImage = memo(function TeamAttachmentImage({
  attachment,
  pinnedForLightbox,
  onOpen,
}: {
  readonly attachment: TeamAttachment;
  readonly pinnedForLightbox: boolean;
  readonly onOpen: (image: LightboxImageState, trigger?: HTMLElement | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const element = containerRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInView(visible);
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const shouldLoad = inView || pinnedForLightbox;

  useEffect(() => {
    if (!shouldLoad) {
      setResolvedSrc(null);
      return;
    }
    const controller = new AbortController();
    let revokeFn: (() => void) | null = null;
    setFailed(false);
    setResolvedSrc(null);

    void fetchTeamAttachmentObjectUrl(attachment.url, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          result.revoke();
          return;
        }
        revokeFn = result.revoke;
        setResolvedSrc(result.src);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
        }
      });

    return () => {
      controller.abort();
      revokeFn?.();
    };
  }, [attachment.url, shouldLoad]);

  if (failed) {
    return (
      <div
        ref={containerRef}
        className="inline-flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <AlertCircleIcon className="size-3.5 shrink-0" />
        <span className="max-w-44 truncate">{attachment.name}</span>
      </div>
    );
  }

  if (!resolvedSrc) {
    return (
      <div
        ref={containerRef}
        className={cn(
          "h-28 w-40 rounded-lg border border-border/60 bg-muted/50",
          shouldLoad && "motion-safe:animate-pulse",
        )}
      />
    );
  }

  return (
    <div ref={containerRef} className="inline-flex">
      <button
        className="xtwork-team-press group relative overflow-hidden rounded-lg border border-border/70 bg-muted/30 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(event) =>
          onOpen(
            {
              src: resolvedSrc,
              name: attachment.name,
              size: attachment.size,
              attachmentUrl: attachment.url,
            },
            event.currentTarget,
          )
        }
        type="button"
      >
        <img
          alt={attachment.name}
          className="max-h-56 max-w-xs object-cover transition-opacity motion-reduce:transition-none group-hover:opacity-95"
          loading="lazy"
          src={resolvedSrc}
        />
        <span className="xtwork-tabular pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/65 via-black/30 to-transparent px-2 py-1 text-[10.5px] text-white tabular-nums opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-visible:opacity-100">
          {attachment.name} · {formatCompactBytes(attachment.size)}
        </span>
      </button>
    </div>
  );
});

const TeamMessageRow = memo(function TeamMessageRow({
  message,
  highlighted,
  readOnly,
  activeLightboxAttachmentUrl,
  onOpenLightbox,
  onReply,
}: {
  readonly message: TeamMessage;
  readonly highlighted: boolean;
  readonly readOnly: boolean;
  readonly activeLightboxAttachmentUrl: string | undefined;
  readonly onOpenLightbox: (image: LightboxImageState, trigger?: HTMLElement | null) => void;
  readonly onReply: (message: TeamMessage) => void;
}) {
  const isAssistant = message.role === "assistant";
  const isOrganizer = !isAssistant && message.author.memberId === TEAM_ORGANIZER_ID;
  return (
    <article
      className={cn(
        "group relative -mx-3 flex items-start gap-3 rounded-xl px-3 py-2 transition-colors hover:bg-muted/35",
        isAssistant && "bg-primary/[0.03] hover:bg-primary/[0.05]",
        highlighted && "ring-2 ring-primary/45 bg-primary/[0.06]",
      )}
      data-team-message-id={message.id}
    >
      <TeamAvatar
        avatarHash={message.author.avatar}
        isAssistant={isAssistant}
        name={message.author.name}
      />

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-foreground">
            {isAssistant ? message.author.name || "团队小瞳" : message.author.name}
          </span>
          {isAssistant ? (
            <span className="inline-flex h-4 items-center rounded border border-primary/25 bg-primary/10 px-1 text-[10px] leading-none font-medium text-primary">
              团队小瞳
            </span>
          ) : isOrganizer ? (
            <span className="inline-flex h-4 items-center rounded bg-muted px-1 text-[10px] leading-none font-medium text-muted-foreground">
              托管者
            </span>
          ) : null}
          <span className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
            {formatTeamMessageTime(message.createdAt)}
          </span>
        </div>

        {message.quote ? (
          <div className="rounded-lg border-l-2 border-border bg-muted/45 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            {message.quote}
          </div>
        ) : null}

        {message.text ? (
          <div
            data-xtwork-team-bubble={isAssistant ? "assistant" : "user"}
            className="xtwork-cjk-prose text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
          >
            {message.text}
          </div>
        ) : null}

        {message.attachments.length > 0 ? (
          <div className="flex flex-wrap gap-2 pt-1">
            {message.attachments.map((attachment) => (
              <TeamAttachmentImage
                attachment={attachment}
                key={attachment.id}
                onOpen={onOpenLightbox}
                pinnedForLightbox={activeLightboxAttachmentUrl === attachment.url}
              />
            ))}
          </div>
        ) : null}
      </div>

      {!readOnly ? (
        <div className="absolute top-2 right-2 opacity-0 transition-opacity motion-reduce:transition-none group-focus-within:opacity-100 group-hover:opacity-100">
          <Button
            onClick={() => onReply(message)}
            size="xs"
            variant="outline"
          >
            <CornerUpLeftIcon className="size-3" />
            引用回复
          </Button>
        </div>
      ) : null}
    </article>
  );
});

function CopyableLine({
  label,
  value,
  copiedKey,
  itemKey,
  onCopy,
}: {
  readonly label?: string;
  readonly value: string;
  readonly copiedKey: string | null;
  readonly itemKey: string;
  readonly onCopy: (key: string, text: string) => void;
}) {
  const copied = copiedKey === itemKey;
  return (
    <div className="space-y-1">
      {label ? (
        <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      ) : null}
      <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-background px-3 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground">
          {value}
        </code>
        <Button
          aria-label={`复制${label ?? "内容"}`}
          className="shrink-0"
          onClick={() => onCopy(itemKey, value)}
          size="icon-xs"
          variant="ghost"
        >
          <span className="xtwork-icon-swap" data-active={copied}>
            <CopyIcon className="xtwork-icon-a size-3.5" />
            <CheckIcon className="xtwork-icon-b size-3.5 text-emerald-600 dark:text-emerald-400" />
          </span>
        </Button>
      </div>
    </div>
  );
}

function TeamLoadingHeader() {
  return (
    <WorkspacePageHeader electron={isElectron} className="border-b border-border/60 bg-background">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <UsersIcon className="size-4 text-muted-foreground" />
        <span>团队</span>
      </div>
    </WorkspacePageHeader>
  );
}

function TeamLoadingSkeleton() {
  return (
    <div className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col bg-background">
      <TeamLoadingHeader />
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-lg space-y-6">
          <div className="space-y-2">
            <div className="h-7 w-28 motion-safe:animate-skeleton rounded-md bg-muted" />
            <div className="h-4 w-80 motion-safe:animate-skeleton rounded-md bg-muted/70" />
          </div>
          <div className="h-64 w-full motion-safe:animate-skeleton rounded-2xl border border-border/60 bg-muted/30" />
        </div>
      </div>
    </div>
  );
}

export function XtworkTeamView({
  initialChannelId,
  initialInviteLink,
}: XtworkTeamViewProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<TeamStatusResponse | null>(null);
  const [channels, setChannels] = useState<ReadonlyArray<TeamChannel>>([]);
  const [activeChannelId, setActiveChannelId] = useState<string | null>(initialChannelId ?? null);
  const [messagesByChannel, setMessagesByChannel] = useState<
    Readonly<Record<string, ReadonlyArray<TeamMessage>>>
  >({});
  const [offlineCachedByChannel, setOfflineCachedByChannel] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [lastReadSeqByChannel, setLastReadSeqByChannel] = useState<
    Readonly<Record<string, number>>
  >({});
  const [streamingDeltas, setStreamingDeltas] = useState<TeamStreamingDeltaMap>({});
  const [membersView, setMembersView] = useState<TeamMembersView | null>(null);
  const [policy, setPolicy] = useState<TeamPolicy | null>(null);
  const [invites, setInvites] = useState<ReadonlyArray<TeamInviteRecord>>([]);
  const [latestInvite, setLatestInvite] = useState<TeamInviteCreated | null>(null);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);

  const [bannerNotice, setBannerNotice] = useState<{
    readonly tone: "error" | "warning";
    readonly text: string;
  } | null>(null);

  const [onboardingTab, setOnboardingTab] = useState<OnboardingTab>(
    initialInviteLink ? "join" : "host",
  );
  const [hostNameInput, setHostNameInput] = useState("");
  const [teamNameInput, setTeamNameInput] = useState("");
  const [hostEmailInput, setHostEmailInput] = useState("");
  const [hostRelayEnabled, setHostRelayEnabled] = useState(true);
  const [hostRelayAdvancedOpen, setHostRelayAdvancedOpen] = useState(false);
  const [hostRelayUrlInput, setHostRelayUrlInput] = useState(DEFAULT_TEAM_RELAY_URL);
  const [hostRelayTokenInput, setHostRelayTokenInput] = useState("");
  const [hostPortInput, setHostPortInput] = useState(String(DEFAULT_TEAM_HOST_PORT));
  const [enablingHost, setEnablingHost] = useState(false);

  const [joinInviteInput, setJoinInviteInput] = useState(initialInviteLink ?? "");
  const [joinNameInput, setJoinNameInput] = useState("");
  const [joinEmailInput, setJoinEmailInput] = useState("");
  const [joiningTeam, setJoiningTeam] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [hostDrawerTab, setHostDrawerTab] = useState<HostDrawerTab>("members");

  const [creatingChannel, setCreatingChannel] = useState(false);
  const [newChannelName, setNewChannelName] = useState("");
  const [submittingChannel, setSubmittingChannel] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<ReadonlyArray<TeamSearchResult>>([]);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

  const [composerText, setComposerText] = useState("");
  const composerTextRef = useRef("");
  composerTextRef.current = composerText;
  const composerEditEpochRef = useRef(0);
  const draftMutationEpochRef = useRef(0);
  const pendingUndoDraftsRef = useRef<
    Array<{
      readonly channelId: string;
      readonly text: string;
      readonly epoch: number;
    }>
  >([]);
  const [askTeamAi, setAskTeamAi] = useState(false);
  const [replyTarget, setReplyTarget] = useState<PendingReplyTarget | null>(null);
  const [pendingImages, setPendingImages] = useState<ReadonlyArray<PendingUploadImage>>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const [optimisticMessages, setOptimisticMessages] = useState<
    ReadonlyArray<OptimisticTeamMessage>
  >([]);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [unseenBottomCount, setUnseenBottomCount] = useState(0);

  const [inviteNoteInput, setInviteNoteInput] = useState("");
  const [inviteTtlHours, setInviteTtlHours] = useState<number>(168);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [armedRevokeInviteId, setArmedRevokeInviteId] = useState<string | null>(null);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);

  const [policyModeDraft, setPolicyModeDraft] = useState<TeamPolicyMode>("on_mention");
  const [policyTopicsDraft, setPolicyTopicsDraft] = useState("");
  const [policyMemberRateDraft, setPolicyMemberRateDraft] = useState("20");
  const [policyChannelRateDraft, setPolicyChannelRateDraft] = useState("60");
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [drawerRelayEnabled, setDrawerRelayEnabled] = useState(true);
  const [togglingRelay, setTogglingRelay] = useState(false);
  const [drawerRelayAdvancedOpen, setDrawerRelayAdvancedOpen] = useState(false);
  const [drawerRelayUrl, setDrawerRelayUrl] = useState(DEFAULT_TEAM_RELAY_URL);
  const [drawerRelayToken, setDrawerRelayToken] = useState("");
  const [drawerRegenerateCode, setDrawerRegenerateCode] = useState(false);
  const [savingRelay, setSavingRelay] = useState(false);

  const [profileNameInput, setProfileNameInput] = useState("");
  const [profileEmailInput, setProfileEmailInput] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageState | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmActionState | null>(null);
  const [executingConfirm, setExecutingConfirm] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const drawerTriggerRef = useRef<HTMLElement | null>(null);
  const narrowNavToggleRef = useRef<HTMLButtonElement | null>(null);
  const asideCreateChannelBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOverlayDrawerRef = useRef(false);
  const [isNarrowDrawerContainer, setIsNarrowDrawerContainer] = useState(false);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const stickToBottomRef = useRef(true);
  const refreshingRef = useRef(false);
  const lastDraftIdRef = useRef<string | null>(null);
  const [liveDraftId, setLiveDraftId] = useState<string | null>(null);
  const [narrowNavOpen, setNarrowNavOpen] = useState(false);
  const activeChannelIdRef = useRef<string | null>(activeChannelId);
  const policyDirtyRef = useRef(false);
  const appliedDraftKeyRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const showTeamSkeleton = useDelayedBusy(loading && !status, { delayMs: 300, minVisibleMs: 500 });
  const activeMessages = useMemo(
    () => (activeChannelId ? (messagesByChannel[activeChannelId] ?? []) : []),
    [activeChannelId, messagesByChannel],
  );
  const showMessagesSkeleton = useDelayedBusy(
    loadingMessages && activeMessages.length === 0,
    { delayMs: 250, minVisibleMs: 400 },
  );

  const effectivePolicy = policy ?? status?.policy ?? DEFAULT_TEAM_POLICY;
  const isPolicyDirty = useMemo(() => {
    const serverTopics = formatTopicsText(effectivePolicy.topics);
    const serverMemberRate =
      effectivePolicy.ratePerMemberPerHour === null
        ? ""
        : String(effectivePolicy.ratePerMemberPerHour);
    const serverChannelRate =
      effectivePolicy.ratePerChannelPerHour === null
        ? ""
        : String(effectivePolicy.ratePerChannelPerHour);
    return (
      policyModeDraft !== effectivePolicy.mode ||
      policyTopicsDraft !== serverTopics ||
      policyMemberRateDraft !== serverMemberRate ||
      policyChannelRateDraft !== serverChannelRate
    );
  }, [
    effectivePolicy,
    policyChannelRateDraft,
    policyMemberRateDraft,
    policyModeDraft,
    policyTopicsDraft,
  ]);

  const isRelayConfigDirty = useMemo(() => {
    const serverRelayUrl = status?.host?.relay.serverUrl || DEFAULT_TEAM_RELAY_URL;
    return (
      drawerRelayUrl.trim() !== serverRelayUrl.trim() ||
      drawerRelayToken.trim().length > 0 ||
      drawerRegenerateCode
    );
  }, [drawerRegenerateCode, drawerRelayToken, drawerRelayUrl, status?.host?.relay.serverUrl]);

  const isProfileDirty = useMemo(() => {
    const currentName =
      status?.mode === "host"
        ? (status.host?.hostName ?? "")
        : (status?.client?.name ?? "");
    return (
      (profileNameInput.trim().length > 0 &&
        profileNameInput.trim() !== currentName.trim()) ||
      profileEmailInput.trim().length > 0
    );
  }, [profileEmailInput, profileNameInput, status]);

  activeChannelIdRef.current = activeChannelId;
  policyDirtyRef.current = isPolicyDirty;

  const mode = status?.mode ?? "none";
  const connectionSummary = useMemo(() => deriveTeamConnectionSummary(status), [status]);

  const activeChannel = useMemo(
    () => channels.find((item) => item.id === activeChannelId) ?? null,
    [channels, activeChannelId],
  );

  const activeOptimisticMessages = useMemo(
    () =>
      activeChannelId
        ? optimisticMessages.filter((item) => item.channelId === activeChannelId)
        : [],
    [activeChannelId, optimisticMessages],
  );

  const activeDeltas = useMemo(
    () => (activeChannelId ? getStreamingDeltasForChannel(streamingDeltas, activeChannelId) : []),
    [activeChannelId, streamingDeltas],
  );

  const parsedOnboardingInvite = useMemo(
    () => parseTeamInviteLink(joinInviteInput),
    [joinInviteInput],
  );

  const activeDraft = status?.draft ?? null;
  const activeDraftChannel = useMemo(
    () => (activeDraft ? channels.find((item) => item.id === activeDraft.channelId) ?? null : null),
    [activeDraft, channels],
  );

  const syncPolicyForm = useCallback((nextPolicy: TeamPolicy) => {
    setPolicyModeDraft(nextPolicy.mode);
    setPolicyTopicsDraft(formatTopicsText(nextPolicy.topics));
    setPolicyMemberRateDraft(
      nextPolicy.ratePerMemberPerHour === null ? "" : String(nextPolicy.ratePerMemberPerHour),
    );
    setPolicyChannelRateDraft(
      nextPolicy.ratePerChannelPerHour === null ? "" : String(nextPolicy.ratePerChannelPerHour),
    );
  }, []);

  const syncHostRelayAndProfileFromStatus = useCallback((nextStatus: TeamStatusResponse) => {
    if (nextStatus.mode === "host" && nextStatus.host) {
      setDrawerRelayEnabled(nextStatus.host.relay.enabled);
      setDrawerRelayUrl(nextStatus.host.relay.serverUrl || DEFAULT_TEAM_RELAY_URL);
      setProfileNameInput(nextStatus.host.hostName);
    } else if (nextStatus.mode === "member" && nextStatus.client) {
      setProfileNameInput(nextStatus.client.name ?? "");
    }
  }, []);

  const handleCopy = useCallback((key: string, value: string) => {
    void copyTextToClipboard(value).then((ok) => {
      if (!ok) {
        setBannerNotice({ tone: "error", text: "复制失败，请手动选中复制。" });
        return;
      }
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        copyTimerRef.current = null;
      }, 1800);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadWorkspaceData = useCallback(
    async (targetStatus: TeamStatusResponse, signal?: AbortSignal) => {
      if (targetStatus.mode === "none") {
        setChannels([]);
        setMembersView(null);
        setInvites([]);
        setLatestInvite(null);
        setPolicy(null);
        return;
      }

      const [channelsRes, membersRes, policyRes, invitesRes] = await Promise.allSettled([
        fetchTeamChannels(signal),
        fetchTeamMembers(signal),
        fetchTeamPolicy(signal),
        targetStatus.mode === "host" ? fetchTeamHostInvites(signal) : Promise.resolve(null),
      ]);

      if (signal?.aborted) return;

      if (channelsRes.status === "fulfilled") {
        const nextChannels = channelsRes.value.channels;
        setChannels(nextChannels);
        setActiveChannelId((prev) => {
          if (prev && nextChannels.some((item) => item.id === prev)) {
            return prev;
          }
          if (initialChannelId && nextChannels.some((item) => item.id === initialChannelId)) {
            return initialChannelId;
          }
          return nextChannels[0]?.id ?? null;
        });
      }

      if (membersRes.status === "fulfilled") {
        setMembersView(membersRes.value);
      }

      if (policyRes.status === "fulfilled") {
        setPolicy(policyRes.value.policy);
        if (!policyDirtyRef.current) {
          syncPolicyForm(policyRes.value.policy);
        }
      } else if (targetStatus.policy) {
        setPolicy(targetStatus.policy);
        if (!policyDirtyRef.current) {
          syncPolicyForm(targetStatus.policy);
        }
      }

      if (invitesRes.status === "fulfilled" && invitesRes.value) {
        setInvites(invitesRes.value.invites);
      }
    },
    [initialChannelId, syncPolicyForm],
  );

  const bootstrapTeam = useCallback(
    async (signal?: AbortSignal) => {
      setLoadError(null);
      try {
        const nextStatus = await fetchTeamStatus(signal);
        if (signal?.aborted) return;
        lastDraftIdRef.current = nextStatus.draft
          ? `${nextStatus.draft.channelId}:${nextStatus.draft.createdAt}`
          : null;
        setLiveDraftId(null);
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        if (nextStatus.policy && !policyDirtyRef.current) {
          setPolicy(nextStatus.policy);
          syncPolicyForm(nextStatus.policy);
        }
        await loadWorkspaceData(nextStatus, signal);
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setLoadError(getTeamErrorMessage(error, "无法读取团队状态，请稍后重试。"));
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [loadWorkspaceData, syncHostRelayAndProfileFromStatus, syncPolicyForm],
  );

  useEffect(() => {
    const controller = new AbortController();
    void bootstrapTeam(controller.signal);
    return () => controller.abort();
  }, [bootstrapTeam]);

  const loadChannelMessages = useCallback(
    async (channelId: string, signal?: AbortSignal) => {
      setLoadingMessages(true);
      try {
        const response = await fetchTeamChannelMessages(channelId, { afterSeq: 0, limit: 100 }, signal);
        if (signal?.aborted) return;
        setMessagesByChannel((prev) => ({
          ...prev,
          [channelId]: mergeTeamMessages(prev[channelId] ?? [], response.messages),
        }));
        setOfflineCachedByChannel((prev) => ({
          ...prev,
          [channelId]: Boolean(response.offlineCached),
        }));
        const maxSeq = response.messages.reduce((acc, item) => Math.max(acc, item.seq), 0);
        if (maxSeq > 0) {
          setLastReadSeqByChannel((prev) => ({
            ...prev,
            [channelId]: Math.max(prev[channelId] ?? 0, maxSeq),
          }));
        }
      } catch (error: unknown) {
        if (signal?.aborted) return;
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "加载频道消息失败。"),
        });
      } finally {
        if (!signal?.aborted) {
          setLoadingMessages(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (mode === "none" || !activeChannelId) return;
    const controller = new AbortController();
    void loadChannelMessages(activeChannelId, controller.signal);
    return () => controller.abort();
  }, [activeChannelId, loadChannelMessages, mode]);

  useEffect(() => {
    if (!activeChannel) return;
    setLastReadSeqByChannel((prev) => {
      const current = prev[activeChannel.id] ?? 0;
      if (activeChannel.lastMessageSeq <= current) return prev;
      return { ...prev, [activeChannel.id]: activeChannel.lastMessageSeq };
    });
  }, [activeChannel]);

  useEffect(() => {
    if (!activeDraft) {
      appliedDraftKeyRef.current = null;
      return;
    }
    const key = `${activeDraft.channelId}:${activeDraft.createdAt}:${activeDraft.text}`;
    if (appliedDraftKeyRef.current === key) return;
    appliedDraftKeyRef.current = key;
    setComposerText(activeDraft.text);
    if (activeDraft.channelId && channels.some((item) => item.id === activeDraft.channelId)) {
      setActiveChannelId(activeDraft.channelId);
    }
    if (activeDraft.replyToId) {
      const channelMsgs = messagesByChannel[activeDraft.channelId] ?? [];
      const referenced = channelMsgs.find((item) => item.id === activeDraft.replyToId);
      if (referenced) {
        setReplyTarget({
          messageId: referenced.id,
          authorName: referenced.author.name,
          quote: buildQuoteSnippet(referenced.text),
        });
      }
    }
    composerRef.current?.focus();
  }, [activeDraft, channels, messagesByChannel]);

  const handleWireEvent = useCallback(
    (event: TeamWireEvent) => {
      switch (event.type) {
        case "team_hello":
          setSseConnected(true);
          break;
        case "team_status": {
          const nextStatus = event.data;
          setStatus((prev) => {
            if (prev?.mode !== nextStatus.mode) {
              void loadWorkspaceData(nextStatus);
            }
            return nextStatus;
          });
          dispatchTeamStatusChanged(nextStatus);
          syncHostRelayAndProfileFromStatus(nextStatus);
          if (nextStatus.policy && !policyDirtyRef.current) {
            setPolicy(nextStatus.policy);
            syncPolicyForm(nextStatus.policy);
          }
          break;
        }
        case "team_channels_changed": {
          const nextChannels = event.data.channels;
          setChannels(nextChannels);
          setActiveChannelId((prev) => {
            if (prev && nextChannels.some((item) => item.id === prev)) return prev;
            return nextChannels[0]?.id ?? null;
          });
          break;
        }
        case "team_members_changed":
          setMembersView(event.data);
          break;
        case "team_policy_changed":
          setPolicy(event.data);
          if (!policyDirtyRef.current) {
            syncPolicyForm(event.data);
          }
          break;
        case "team_message_added": {
          const msg = event.data;
          setMessagesByChannel((prev) => ({
            ...prev,
            [msg.channelId]: mergeTeamMessages(prev[msg.channelId] ?? [], [msg]),
          }));
          setStreamingDeltas((prev) => pruneStreamingDeltasForMessage(prev, msg));
          setChannels((prev) =>
            prev.map((channel) =>
              channel.id === msg.channelId
                ? {
                    ...channel,
                    messageCount: Math.max(channel.messageCount + 1, msg.seq),
                    lastMessageSeq: Math.max(channel.lastMessageSeq, msg.seq),
                    lastMessageAt: msg.createdAt,
                  }
                : channel,
            ),
          );
          if (activeChannelIdRef.current === msg.channelId) {
            setLastReadSeqByChannel((prev) => ({
              ...prev,
              [msg.channelId]: Math.max(prev[msg.channelId] ?? 0, msg.seq),
            }));
            if (!stickToBottomRef.current) {
              setUnseenBottomCount((count) => count + 1);
              setShowScrollToBottom(true);
            }
          }
          break;
        }
        case "team_message_delta":
          setStreamingDeltas((prev) =>
            applyTeamMessageDelta(prev, event.data, event.timestamp),
          );
          break;
        case "team_channel_generating":
          setChannels((prev) =>
            prev.map((channel) =>
              channel.id === event.data.channelId
                ? { ...channel, generating: event.data.generating }
                : channel,
            ),
          );
          if (!event.data.generating) {
            setStreamingDeltas((prev) =>
              clearStreamingDeltasForChannel(prev, event.data.channelId),
            );
          }
          break;
        case "team_draft": {
          const incomingDraft = event.data;
          let restoredFromUndo = false;
          if (incomingDraft) {
            const incomingDraftId = `${incomingDraft.channelId}:${incomingDraft.createdAt}`;
            const matchIdx = pendingUndoDraftsRef.current.findIndex(
              (entry) =>
                entry.channelId === incomingDraft.channelId &&
                entry.text === incomingDraft.text,
            );
            if (matchIdx !== -1) {
              restoredFromUndo = true;
              const [matched] = pendingUndoDraftsRef.current.splice(matchIdx, 1);
              if (matched && draftMutationEpochRef.current !== matched.epoch) {
                break;
              }
              appliedDraftKeyRef.current = `${incomingDraft.channelId}:${incomingDraft.createdAt}:${incomingDraft.text}`;
              lastDraftIdRef.current = incomingDraftId;
            } else if (incomingDraftId !== lastDraftIdRef.current) {
              lastDraftIdRef.current = incomingDraftId;
              setLiveDraftId(incomingDraftId);
            }
          } else {
            lastDraftIdRef.current = null;
            setLiveDraftId(null);
          }
          if (restoredFromUndo) {
            setLiveDraftId(null);
          }
          setStatus((prev) => (prev ? { ...prev, draft: incomingDraft } : prev));
          break;
        }
      }
    },
    [loadWorkspaceData, syncHostRelayAndProfileFromStatus, syncPolicyForm],
  );

  useEffect(() => {
    const subscription = subscribeTeamEvents({
      onEvent: handleWireEvent,
      onConnectionChange: (connected) => setSseConnected(connected),
    });
    return () => subscription.close();
  }, [handleWireEvent]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed || mode === "none") {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchTeamMessages(trimmed, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setSearchResults(res.results);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchResults([]);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setSearching(false);
          }
        });
    }, 240);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [mode, searchQuery]);

  useEffect(() => {
    if (!highlightedMessageId) return;
    const node = messageListRef.current?.querySelector<HTMLElement>(
      `[data-team-message-id="${CSS.escape(highlightedMessageId)}"]`,
    );
    if (node) {
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
    const timer = window.setTimeout(() => setHighlightedMessageId(null), 2600);
    return () => window.clearTimeout(timer);
  }, [activeMessages, highlightedMessageId]);

  const isOverlayDrawer = drawerOpen && isNarrowDrawerContainer;

  useEffect(() => {
    const node = workspaceRootRef.current;
    if (!node) return;
    const syncWidth = (width: number) => {
      if (width > 0) setIsNarrowDrawerContainer(width < 960);
    };
    syncWidth(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        syncWidth(entry.contentRect.width);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading, mode]);

  useEffect(() => {
    const prevOverlay = wasOverlayDrawerRef.current;
    wasOverlayDrawerRef.current = isOverlayDrawer;
    if (isOverlayDrawer && !prevOverlay) {
      drawerRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!drawerOpen && prevOverlay) {
      const target = drawerTriggerRef.current;
      drawerTriggerRef.current = null;
      if (target && target.isConnected && target.offsetParent !== null) {
        target.focus({ preventScroll: true });
      } else if (narrowNavToggleRef.current && narrowNavToggleRef.current.offsetParent !== null) {
        narrowNavToggleRef.current.focus({ preventScroll: true });
      }
    }
  }, [drawerOpen, isOverlayDrawer]);

  const closeNarrowNavAndFocus = useCallback(() => {
    if (!narrowNavOpen) return;
    setNarrowNavOpen(false);
    requestAnimationFrame(() => {
      if (narrowNavToggleRef.current && narrowNavToggleRef.current.offsetParent !== null) {
        narrowNavToggleRef.current.focus({ preventScroll: true });
      }
    });
  }, [narrowNavOpen]);

  const cancelCreateChannel = useCallback(() => {
    setCreatingChannel(false);
    setNewChannelName("");
    requestAnimationFrame(() => {
      if (asideCreateChannelBtnRef.current && asideCreateChannelBtnRef.current.offsetParent !== null) {
        asideCreateChannelBtnRef.current.focus({ preventScroll: true });
      }
    });
  }, []);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.isComposing || event.defaultPrevented) return;
      if (lightboxImage || confirmAction) return;
      event.preventDefault();
      setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmAction, drawerOpen, lightboxImage]);

  useEffect(() => {
    if (!stickToBottomRef.current || highlightedMessageId) return;
    if (
      activeMessages.length === 0 &&
      activeOptimisticMessages.length === 0 &&
      activeDeltas.length === 0
    ) {
      return;
    }
    const container = messageListRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [
    activeChannelId,
    activeDeltas,
    activeMessages,
    activeOptimisticMessages.length,
    highlightedMessageId,
  ]);

  useEffect(() => {
    const scroller = messageListRef.current;
    if (!scroller) return;
    return registerScrollProvider(scroller, {
      getLandmarks: (): readonly ScrollLandmarkItem[] => {
        if (activeMessages.length < 3) return [];
        const scrollerRect = scroller.getBoundingClientRect();
        const baseTop = scroller.scrollTop - scrollerRect.top;
        const totalHeight = Math.max(1, scroller.scrollHeight);
        const items: ScrollLandmarkItem[] = [];
        const byId = new Map<string, TeamMessage>();
        for (const msg of activeMessages) byId.set(msg.id, msg);
        const nodes = scroller.querySelectorAll<HTMLElement>("[data-team-message-id]");
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i]!;
          const id = node.dataset.teamMessageId;
          if (!id) continue;
          const msg = byId.get(id);
          if (!msg || msg.role === "assistant") continue;
          const pos = Math.max(0, node.getBoundingClientRect().top + baseTop);
          const nextMsg = activeMessages[activeMessages.indexOf(msg) + 1];
          const primary = `${msg.author.name}: ${msg.text}`.replace(/\s+/g, " ").trim();
          const secondary =
            nextMsg && nextMsg.role === "assistant"
              ? nextMsg.text.replace(/\s+/g, " ").trim()
              : "";
          items.push({
            id: `team-msg-${msg.id}`,
            ratio: Math.max(0, Math.min(1, pos / totalHeight)),
            position: pos,
            primary,
            secondary,
            targetTop: Math.max(0, pos - 24),
          });
        }
        return items;
      },
    });
  }, [activeMessages]);

  useEffect(() => {
    notifyScrollProviderUpdated(messageListRef.current);
  }, [activeMessages, activeChannelId]);

  const handleMessageScroll = useCallback(() => {
    const container = messageListRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    const nearBottom = distanceFromBottom < 80;
    stickToBottomRef.current = nearBottom;
    setShowScrollToBottom(distanceFromBottom >= 160);
    if (nearBottom) {
      setUnseenBottomCount(0);
    }
  }, []);

  const scrollToBottom = useCallback(() => {
    const container = messageListRef.current;
    if (!container) return;
    stickToBottomRef.current = true;
    setShowScrollToBottom(false);
    setUnseenBottomCount(0);
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({
      top: container.scrollHeight,
      behavior: reduced ? "auto" : "smooth",
    });
  }, []);

  const handleOpenLightbox = useCallback(
    (image: LightboxImageState, trigger?: HTMLElement | null) => {
      lightboxTriggerRef.current =
        trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setLightboxImage(image);
    },
    [],
  );

  const handleReplyToMessage = useCallback((message: TeamMessage) => {
    const isAssistant = message.role === "assistant";
    setReplyTarget({
      messageId: message.id,
      authorName: isAssistant ? message.author.name || "团队小瞳" : message.author.name,
      quote: buildQuoteSnippet(
        message.text || (message.attachments.length > 0 ? "[图片]" : ""),
      ),
    });
    composerRef.current?.focus();
  }, []);

  const handleRefreshWorkspace = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setBannerNotice(null);
    try {
      const fetched = await fetchTeamStatus();
      lastDraftIdRef.current = fetched.draft
        ? `${fetched.draft.channelId}:${fetched.draft.createdAt}`
        : null;
      setLiveDraftId(null);
      setStatus(fetched);
      dispatchTeamStatusChanged(fetched);
      syncHostRelayAndProfileFromStatus(fetched);
      await loadWorkspaceData(fetched);
      if (activeChannelIdRef.current && fetched.mode !== "none") {
        await loadChannelMessages(activeChannelIdRef.current);
      }
    } catch (error: unknown) {
      setBannerNotice({
        tone: "error",
        text: getTeamErrorMessage(error, "刷新团队状态失败。"),
      });
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [loadChannelMessages, loadWorkspaceData, syncHostRelayAndProfileFromStatus]);

  const handleEnableHost = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const hostName = hostNameInput.trim();
      if (!hostName) {
        setBannerNotice({ tone: "error", text: "请先输入你的昵称。" });
        return;
      }
      const parsedPort = Number.parseInt(hostPortInput.trim(), 10);
      const validPort =
        Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
          ? parsedPort
          : DEFAULT_TEAM_HOST_PORT;

      setEnablingHost(true);
      setBannerNotice(null);
      try {
        const nextStatus = await enableTeamHost({
          port: validPort,
          hostName,
          ...(teamNameInput.trim() ? { teamName: teamNameInput.trim() } : {}),
          ...(hostEmailInput.trim() ? { email: hostEmailInput.trim() } : {}),
          relayEnabled: hostRelayEnabled,
          ...(hostRelayUrlInput.trim() ? { relayUrl: hostRelayUrlInput.trim() } : {}),
          ...(hostRelayTokenInput.trim() ? { relayToken: hostRelayTokenInput.trim() } : {}),
        });
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        await loadWorkspaceData(nextStatus);
        setDrawerOpen(true);
        setHostDrawerTab("members");
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "启动团队托管失败，请检查端口或中继配置。"),
        });
      } finally {
        setEnablingHost(false);
      }
    },
    [
      hostEmailInput,
      hostNameInput,
      hostPortInput,
      hostRelayEnabled,
      hostRelayTokenInput,
      hostRelayUrlInput,
      loadWorkspaceData,
      syncHostRelayAndProfileFromStatus,
      teamNameInput,
    ],
  );

  const handleJoinTeam = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const inviteLink = joinInviteInput.trim();
      const name = joinNameInput.trim();
      if (!inviteLink) {
        setBannerNotice({ tone: "error", text: "请粘贴团队邀请链接。" });
        return;
      }
      if (!name) {
        setBannerNotice({ tone: "error", text: "请输入你在团队中显示的昵称。" });
        return;
      }
      setJoiningTeam(true);
      setBannerNotice(null);
      try {
        const nextStatus = await joinTeam({
          inviteLink,
          name,
          ...(joinEmailInput.trim() ? { email: joinEmailInput.trim() } : {}),
        });
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        await loadWorkspaceData(nextStatus);
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "加入团队失败，请检查邀请链接是否有效或宿主是否在线。"),
        });
      } finally {
        setJoiningTeam(false);
      }
    },
    [
      joinEmailInput,
      joinInviteInput,
      joinNameInput,
      loadWorkspaceData,
      syncHostRelayAndProfileFromStatus,
    ],
  );

  const handleCreateChannel = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmed = newChannelName.trim();
      if (!trimmed) return;
      setSubmittingChannel(true);
      setBannerNotice(null);
      try {
        const { channel } = await createTeamChannel({ name: trimmed });
        setChannels((prev) =>
          prev.some((item) => item.id === channel.id) ? prev : [...prev, channel],
        );
        setActiveChannelId(channel.id);
        setNewChannelName("");
        setCreatingChannel(false);
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "创建频道失败。"),
        });
      } finally {
        setSubmittingChannel(false);
      }
    },
    [newChannelName],
  );

  const appendImageFiles = useCallback(async (fileList: ReadonlyArray<File>) => {
    const remainingSlots = TEAM_MAX_IMAGES_PER_POST - pendingImages.length;
    if (remainingSlots <= 0) {
      toastManager.add({
        type: "warning",
        title: `单条消息最多附带 ${TEAM_MAX_IMAGES_PER_POST} 张图片`,
      });
      return;
    }
    const candidates = fileList
      .filter((file) => file.type.startsWith("image/"))
      .slice(0, remainingSlots);
    if (candidates.length === 0) return;

    setProcessingImages(true);
    setBannerNotice(null);
    const created: Array<PendingUploadImage> = [];
    for (const file of candidates) {
      try {
        const compressed = await compressTeamImageFile(file);
        const estimatedBytes = Math.round((compressed.dataUrl.length * 3) / 4);
        created.push({
          localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          input: compressed,
          byteSize: estimatedBytes,
        });
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, `处理图片 ${file.name} 失败。`),
        });
      }
    }
    if (created.length > 0) {
      setPendingImages((prev) => [...prev, ...created].slice(0, TEAM_MAX_IMAGES_PER_POST));
    }
    setProcessingImages(false);
  }, [pendingImages.length]);

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files ? Array.from(event.target.files) : [];
      event.target.value = "";
      if (files.length > 0) {
        void appendImageFiles(files);
      }
    },
    [appendImageFiles],
  );

  const handleComposerPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData?.items ?? []);
      const imageFiles: Array<File> = [];
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        event.preventDefault();
        void appendImageFiles(imageFiles);
      }
    },
    [appendImageFiles],
  );

  const sendOptimisticMessage = useCallback(
    async (entry: OptimisticTeamMessage, hadMatchingDraft: boolean) => {
      try {
        const result = await submitTeamChannelMessage(entry.channelId, {
          text: entry.text,
          ...(entry.files.length > 0 ? { files: entry.files } : {}),
          ...(entry.replyToId
            ? {
                replyToId: entry.replyToId,
                ...(entry.quote !== null ? { quote: entry.quote } : {}),
              }
            : {}),
          ...(entry.askTeamAi ? { askTeamAi: true } : {}),
        });
        setOptimisticMessages((prev) =>
          prev.filter((item) => item.localId !== entry.localId),
        );
        setMessagesByChannel((prev) => ({
          ...prev,
          [entry.channelId]: mergeTeamMessages(prev[entry.channelId] ?? [], [result.message]),
        }));
        const notice = describeTeamSubmitNotice(result);
        if (notice) {
          toastManager.add({ type: "info", title: notice });
        }
        if (hadMatchingDraft) {
          void clearTeamDraft()
            .then(() => {
              setStatus((prev) => (prev ? { ...prev, draft: null } : prev));
            })
            .catch(() => undefined);
        }
      } catch (error: unknown) {
        const message = getTeamErrorMessage(error, "发送消息失败，请重试。");
        setOptimisticMessages((prev) =>
          prev.map((item) =>
            item.localId === entry.localId
              ? { ...item, status: "failed", errorMessage: message }
              : item,
          ),
        );
      }
    },
    [],
  );

  const handleSubmitMessage = useCallback(() => {
    if (!activeChannelId || connectionSummary.readOnly) return;
    const text = composerText.trim();
    if (!text && pendingImages.length === 0) return;
    if (text.length > TEAM_MAX_MESSAGE_LENGTH) {
      setBannerNotice({
        tone: "error",
        text: `消息长度不能超过 ${TEAM_MAX_MESSAGE_LENGTH} 字。`,
      });
      return;
    }

    setBannerNotice(null);
    const capturedImages = pendingImages;
    const filesPayload = capturedImages.map((item) => item.input);
    const capturedReply = replyTarget;
    const shouldAskAi = askTeamAi || matchesTeamMention(text);
    const hadMatchingDraft = activeDraft?.channelId === activeChannelId;

    const optimisticEntry: OptimisticTeamMessage = {
      localId: `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      channelId: activeChannelId,
      text,
      files: filesPayload,
      pendingImages: capturedImages,
      replyToId: capturedReply?.messageId ?? null,
      quote: capturedReply?.quote ?? null,
      askTeamAi: shouldAskAi,
      createdAt: new Date().toISOString(),
      status: "sending",
    };

    draftMutationEpochRef.current += 1;
    composerEditEpochRef.current += 1;
    stickToBottomRef.current = true;
    setShowScrollToBottom(false);
    setUnseenBottomCount(0);
    setOptimisticMessages((prev) => [...prev, optimisticEntry]);
    setComposerText("");
    setPendingImages([]);
    setReplyTarget(null);
    setAskTeamAi(false);

    void sendOptimisticMessage(optimisticEntry, hadMatchingDraft);
  }, [
    activeChannelId,
    activeDraft?.channelId,
    askTeamAi,
    composerText,
    connectionSummary.readOnly,
    pendingImages,
    replyTarget,
    sendOptimisticMessage,
  ]);

  const handleRetryOptimisticMessage = useCallback(
    (localId: string) => {
      const target = optimisticMessages.find((item) => item.localId === localId);
      if (!target || target.status === "sending") return;
      const retryingEntry: OptimisticTeamMessage = {
        ...target,
        status: "sending",
      };
      setOptimisticMessages((prev) =>
        prev.map((item) => (item.localId === localId ? retryingEntry : item)),
      );
      void sendOptimisticMessage(retryingEntry, false);
    },
    [optimisticMessages, sendOptimisticMessage],
  );

  const handleDismissOptimisticMessage = useCallback((localId: string) => {
    setOptimisticMessages((prev) => prev.filter((item) => item.localId !== localId));
  }, []);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === "Escape" && replyTarget && !event.nativeEvent.isComposing) {
        event.preventDefault();
        setReplyTarget(null);
        return;
      }
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        handleSubmitMessage();
      }
    },
    [handleSubmitMessage, replyTarget],
  );

  const handleDiscardDraft = useCallback(async () => {
    const draftSnapshot = activeDraft;
    const prevText = composerTextRef.current;
    const prevReply = replyTarget;
    const mutationEpoch = ++draftMutationEpochRef.current;
    const editEpochAtDiscard = composerEditEpochRef.current;
    setLiveDraftId(null);
    setStatus((prev) => (prev ? { ...prev, draft: null } : prev));
    setComposerText("");
    setReplyTarget(null);
    try {
      await clearTeamDraft();
      if (draftSnapshot) {
        const restoredText = prevText;
        let undone = false;
        const toastId = toastManager.add({
          type: "info",
          title: "已放弃 AI 回复草稿",
          actionProps: {
            children: "撤销",
            onClick: () => {
              if (undone) return;
              undone = true;
              toastManager.close(toastId);
              const saveEpoch = ++draftMutationEpochRef.current;
              composerEditEpochRef.current += 1;
              const currentTyped = composerTextRef.current;
              const mergedText =
                currentTyped.trim().length > 0 && restoredText.trim().length > 0
                  ? `${currentTyped}\n${restoredText}`
                  : currentTyped.trim().length > 0
                    ? currentTyped
                    : restoredText;
              setComposerText(mergedText);
              setReplyTarget(prevReply);
              if (mergedText.trim().length === 0) {
                appliedDraftKeyRef.current = null;
                setStatus((prev) => (prev ? { ...prev, draft: null } : prev));
                return;
              }
              const mergedDraft = { ...draftSnapshot, text: mergedText };
              const pendingEntry = {
                channelId: draftSnapshot.channelId,
                text: mergedText,
                epoch: saveEpoch,
              };
              pendingUndoDraftsRef.current = [
                ...pendingUndoDraftsRef.current.slice(-7),
                pendingEntry,
              ];
              appliedDraftKeyRef.current = `${mergedDraft.channelId}:${mergedDraft.createdAt}:${mergedDraft.text}`;
              setStatus((prev) => (prev ? { ...prev, draft: mergedDraft } : prev));
              void saveTeamDraft({
                channelId: draftSnapshot.channelId,
                text: mergedText,
                ...(draftSnapshot.replyToId ? { replyToId: draftSnapshot.replyToId } : {}),
              })
                .then((saved) => {
                  if (draftMutationEpochRef.current !== saveEpoch) return;
                  const savedDraft = saved.draft;
                  if (savedDraft) {
                    appliedDraftKeyRef.current = `${savedDraft.channelId}:${savedDraft.createdAt}:${savedDraft.text}`;
                    setStatus((prev) => (prev ? { ...prev, draft: savedDraft } : prev));
                  }
                })
                .catch(() => {
                  pendingUndoDraftsRef.current = pendingUndoDraftsRef.current.filter(
                    (entry) => entry.epoch !== saveEpoch,
                  );
                });
            },
          },
        });
      }
    } catch (error: unknown) {
      if (draftSnapshot && draftMutationEpochRef.current === mutationEpoch) {
        appliedDraftKeyRef.current = `${draftSnapshot.channelId}:${draftSnapshot.createdAt}:${draftSnapshot.text}`;
        setStatus((prev) => (prev ? { ...prev, draft: draftSnapshot } : prev));
      }
      if (composerEditEpochRef.current === editEpochAtDiscard) {
        setComposerText(prevText);
        setReplyTarget(prevReply);
      }
      setBannerNotice({
        tone: "error",
        text: getTeamErrorMessage(error, "放弃草稿失败。"),
      });
    }
  }, [activeDraft, replyTarget]);

  const handleCreateInvite = useCallback(async () => {
    setCreatingInvite(true);
    setBannerNotice(null);
    try {
      const created = await createTeamHostInvite({
        ...(inviteNoteInput.trim() ? { name: inviteNoteInput.trim() } : {}),
        ttlHours: inviteTtlHours,
      });
      setLatestInvite(created);
      setInviteNoteInput("");
      const listRes = await fetchTeamHostInvites().catch(() => null);
      if (listRes) {
        setInvites(listRes.invites);
      }
    } catch (error: unknown) {
      setBannerNotice({
        tone: "error",
        text: getTeamErrorMessage(error, "生成邀请链接失败。"),
      });
    } finally {
      setCreatingInvite(false);
    }
  }, [inviteNoteInput, inviteTtlHours]);

  const handleRevokeInvite = useCallback(async (inviteId: string) => {
    setRevokingInviteId(inviteId);
    setArmedRevokeInviteId(null);
    try {
      await revokeTeamHostInvite(inviteId);
      setInvites((prev) => prev.filter((item) => item.id !== inviteId));
      setLatestInvite((prev) => (prev?.id === inviteId ? null : prev));
      toastManager.add({ type: "success", title: "已撤销邀请链接" });
    } catch (error: unknown) {
      setBannerNotice({
        tone: "error",
        text: getTeamErrorMessage(error, "撤销邀请失败。"),
      });
    } finally {
      setRevokingInviteId(null);
    }
  }, []);

  const handleSavePolicy = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!isPolicyDirty) return;
      const parseRate = (raw: string): number | null => {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) return null;
        return Math.min(1000, parsed);
      };
      setSavingPolicy(true);
      setBannerNotice(null);
      try {
        const res = await updateTeamPolicy({
          mode: policyModeDraft,
          topics: parseTopicsText(policyTopicsDraft),
          ratePerMemberPerHour: parseRate(policyMemberRateDraft),
          ratePerChannelPerHour: parseRate(policyChannelRateDraft),
        });
        setPolicy(res.policy);
        syncPolicyForm(res.policy);
        toastManager.add({ type: "success", title: "团队 AI 策略已保存" });
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "保存 AI 策略失败。"),
        });
      } finally {
        setSavingPolicy(false);
      }
    },
    [
      isPolicyDirty,
      policyChannelRateDraft,
      policyMemberRateDraft,
      policyModeDraft,
      policyTopicsDraft,
      syncPolicyForm,
    ],
  );

  const handleToggleRelayEnabled = useCallback(
    async (checked: boolean) => {
      if (togglingRelay) return;
      const previous = drawerRelayEnabled;
      setDrawerRelayEnabled(checked);
      setTogglingRelay(true);
      setBannerNotice(null);
      try {
        const nextStatus = await updateTeamHostRelay({
          enabled: checked,
          ...(drawerRelayUrl.trim() ? { serverUrl: drawerRelayUrl.trim() } : {}),
        });
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        toastManager.add({
          type: "success",
          title: checked ? "已启用公网中继" : "已关闭公网中继",
        });
      } catch (error: unknown) {
        setDrawerRelayEnabled(previous);
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "切换公网中继失败。"),
        });
      } finally {
        setTogglingRelay(false);
      }
    },
    [drawerRelayEnabled, drawerRelayUrl, syncHostRelayAndProfileFromStatus, togglingRelay],
  );

  const handleSaveRelay = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!isRelayConfigDirty) return;
      setSavingRelay(true);
      setBannerNotice(null);
      try {
        const nextStatus = await updateTeamHostRelay({
          enabled: drawerRelayEnabled,
          ...(drawerRelayUrl.trim() ? { serverUrl: drawerRelayUrl.trim() } : {}),
          ...(drawerRelayToken.trim() ? { relayToken: drawerRelayToken.trim() } : {}),
          ...(drawerRegenerateCode ? { regenerateCode: true } : {}),
        });
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        setDrawerRelayToken("");
        setDrawerRegenerateCode(false);
        toastManager.add({ type: "success", title: "中继连接配置已更新" });
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "更新中继配置失败。"),
        });
      } finally {
        setSavingRelay(false);
      }
    },
    [
      drawerRegenerateCode,
      drawerRelayEnabled,
      drawerRelayToken,
      drawerRelayUrl,
      isRelayConfigDirty,
      syncHostRelayAndProfileFromStatus,
    ],
  );

  const handleSaveProfile = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!isProfileDirty) return;
      const trimmedName = profileNameInput.trim();
      const trimmedEmail = profileEmailInput.trim();
      if (!trimmedName && !trimmedEmail) return;
      setSavingProfile(true);
      setBannerNotice(null);
      try {
        const nextStatus = await updateTeamProfile({
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedEmail ? { email: trimmedEmail } : {}),
        });
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        syncHostRelayAndProfileFromStatus(nextStatus);
        setProfileEmailInput("");
        const updatedMembers = await fetchTeamMembers().catch(() => null);
        if (updatedMembers) {
          setMembersView(updatedMembers);
        }
        toastManager.add({ type: "success", title: "个人资料已更新" });
      } catch (error: unknown) {
        setBannerNotice({
          tone: "error",
          text: getTeamErrorMessage(error, "更新资料失败。"),
        });
      } finally {
        setSavingProfile(false);
      }
    },
    [isProfileDirty, profileEmailInput, profileNameInput, syncHostRelayAndProfileFromStatus],
  );

  const handleConfirmExecute = useCallback(async () => {
    if (!confirmAction) return;
    setExecutingConfirm(true);
    setBannerNotice(null);
    try {
      if (confirmAction.kind === "revoke_member") {
        await revokeTeamMember(confirmAction.memberId);
        const updatedMembers = await fetchTeamMembers().catch(() => null);
        if (updatedMembers) {
          setMembersView(updatedMembers);
        }
        toastManager.add({
          type: "success",
          title: `已移除成员 ${confirmAction.memberName}`,
        });
      } else if (confirmAction.kind === "disable_host") {
        const nextStatus = await disableTeamHost();
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        setChannels([]);
        setMembersView(null);
        setInvites([]);
        setLatestInvite(null);
        setDrawerOpen(false);
      } else if (confirmAction.kind === "leave_team") {
        const nextStatus = await leaveTeam();
        setStatus(nextStatus);
        dispatchTeamStatusChanged(nextStatus);
        setChannels([]);
        setMembersView(null);
        setDrawerOpen(false);
      }
      setConfirmAction(null);
    } catch (error: unknown) {
      setBannerNotice({
        tone: "error",
        text: getTeamErrorMessage(error, "操作未能完成，请重试。"),
      });
    } finally {
      setExecutingConfirm(false);
    }
  }, [confirmAction]);

  const teamDisplayName =
    status?.mode === "host"
      ? status.host?.teamName || "我的团队"
      : status?.mode === "member"
        ? status.client?.teamName || membersView?.teamName || "团队"
        : "团队";

  const selfDisplayName =
    status?.mode === "host"
      ? status.host?.hostName || "托管者"
      : status?.client?.name || "成员";

  const selfAvatarHash =
    status?.mode === "host"
      ? status.host?.hostAvatar ?? null
      : status?.client?.avatar ?? null;

  const activeMembers = useMemo(
    () => (membersView?.members ?? []).filter((item) => item.status === "active"),
    [membersView],
  );

  const revokedMembers = useMemo(
    () => (membersView?.members ?? []).filter((item) => item.status === "revoked"),
    [membersView],
  );

  const onlineCount = useMemo(() => {
    const activeOnline = activeMembers.filter((item) => item.online).length;
    return activeOnline + (membersView?.organizer ? 1 : 0);
  }, [activeMembers, membersView]);

  const totalRosterCount = activeMembers.length + (membersView?.organizer ? 1 : 0);

  if (loading && !status) {
    if (showTeamSkeleton) {
      return <TeamLoadingSkeleton />;
    }
    return (
      <div className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col bg-background text-foreground">
        <TeamLoadingHeader />
        <div className="min-h-0 flex-1" />
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col bg-background text-foreground">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60 bg-background">
          <div className="flex items-center gap-2 text-sm font-medium">
            <UsersIcon className="size-4 text-muted-foreground" />
            <span>团队</span>
          </div>
        </WorkspacePageHeader>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <div className="flex flex-col items-center gap-2">
            <AlertCircleIcon className="size-8 text-muted-foreground" />
            <p className="max-w-sm text-sm text-muted-foreground">{loadError}</p>
          </div>
          <Button
            onClick={() => {
              setLoading(true);
              void bootstrapTeam();
            }}
            size="sm"
            variant="outline"
          >
            <RefreshCwIcon className="size-3.5" />
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (mode === "none") {
    return (
      <div
        className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
        data-testid="xtwork-team-onboarding"
      >
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60 bg-background">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <UsersIcon className="size-4 text-muted-foreground" />
            <span>团队</span>
          </div>
        </WorkspacePageHeader>

        <div className="xtwork-team-scroll flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-6 py-8 sm:py-12">
          <div className="w-full max-w-[500px] space-y-6">
            <header className="space-y-2">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">团队</h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                小瞳之间共享的频道。只有发到频道里的内容会被共享，你自己的对话永远不会离开这台电脑。
              </p>
            </header>

            {bannerNotice ? (
              <div
                className={cn(
                  "flex items-start gap-2 rounded-xl border px-4 py-3 text-xs leading-relaxed",
                  bannerNotice.tone === "error"
                    ? "border-rose-500/30 bg-rose-500/[0.08] text-rose-700 dark:border-rose-400/30 dark:text-rose-300"
                    : "border-amber-500/30 bg-amber-500/[0.08] text-amber-800 dark:border-amber-400/30 dark:text-amber-200",
                )}
              >
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                <span className="flex-1">{bannerNotice.text}</span>
                <button
                  aria-label="关闭提示"
                  className="shrink-0 opacity-70 hover:opacity-100"
                  onClick={() => setBannerNotice(null)}
                  type="button"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            ) : null}

            <div className="rounded-2xl border border-border/75 bg-card p-6 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
              <div
                aria-label="团队配置方式"
                className="grid grid-cols-2 gap-1 rounded-xl bg-muted/70 p-1"
                role="tablist"
              >
                <button
                  aria-selected={onboardingTab === "host"}
                  className={cn(
                    "cursor-pointer rounded-lg px-3 py-2 text-sm font-medium transition-colors motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    onboardingTab === "host"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => {
                    setOnboardingTab("host");
                    setBannerNotice(null);
                  }}
                  onKeyDown={(event) =>
                    handleRovingKeyDown(
                      event,
                      0,
                      2,
                      (nextIndex) => {
                        setOnboardingTab(nextIndex === 0 ? "host" : "join");
                        setBannerNotice(null);
                      },
                      "horizontal",
                    )
                  }
                  role="tab"
                  tabIndex={onboardingTab === "host" ? 0 : -1}
                  type="button"
                >
                  托管团队
                </button>
                <button
                  aria-selected={onboardingTab === "join"}
                  className={cn(
                    "cursor-pointer rounded-lg px-3 py-2 text-sm font-medium transition-colors motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    onboardingTab === "join"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => {
                    setOnboardingTab("join");
                    setBannerNotice(null);
                  }}
                  onKeyDown={(event) =>
                    handleRovingKeyDown(
                      event,
                      1,
                      2,
                      (nextIndex) => {
                        setOnboardingTab(nextIndex === 0 ? "host" : "join");
                        setBannerNotice(null);
                      },
                      "horizontal",
                    )
                  }
                  role="tab"
                  tabIndex={onboardingTab === "join" ? 0 : -1}
                  type="button"
                >
                  通过链接加入
                </button>
              </div>

              {onboardingTab === "host" ? (
                <form className="mt-6 space-y-4" onSubmit={handleEnableHost}>
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-host-name">
                      昵称
                    </label>
                    <Input
                      autoFocus
                      id="team-host-name"
                      onChange={(event) => setHostNameInput(event.target.value)}
                      placeholder="你在频道里显示的名字"
                      value={hostNameInput}
                    />
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-name">
                      团队名称
                    </label>
                    <Input
                      id="team-name"
                      onChange={(event) => setTeamNameInput(event.target.value)}
                      placeholder="例如：产品研发组（可选）"
                      value={teamNameInput}
                    />
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-host-email">
                      邮箱（可选）
                    </label>
                    <Input
                      id="team-host-email"
                      onChange={(event) => setHostEmailInput(event.target.value)}
                      placeholder="邮箱，用于 Gravatar 头像，只保存在这台电脑上"
                      type="email"
                      value={hostEmailInput}
                    />
                  </div>

                  <div className="rounded-xl border border-border/70 bg-muted/25 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                          <GlobeIcon className="size-3.5 text-muted-foreground" />
                          <span>启用中继连接</span>
                        </div>
                        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                          默认通过 {formatRelayHost(hostRelayUrlInput)} 中转，同局域网时仍优先直连。
                        </p>
                      </div>
                      <Switch
                        checked={hostRelayEnabled}
                        onCheckedChange={(checked) => setHostRelayEnabled(checked)}
                      />
                    </div>

                    <button
                      className="mt-3 inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
                      onClick={() => setHostRelayAdvancedOpen((prev) => !prev)}
                      type="button"
                    >
                      {hostRelayAdvancedOpen ? (
                        <ChevronDownIcon className="size-3.5" />
                      ) : (
                        <ChevronRightIcon className="size-3.5" />
                      )}
                      自定义中继地址与端口
                    </button>

                    {hostRelayAdvancedOpen ? (
                      <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                        <div className="space-y-1">
                          <label
                            className="block text-[11.5px] font-medium text-muted-foreground"
                            htmlFor="team-host-relay-url"
                          >
                            中继服务地址
                          </label>
                          <Input
                            disabled={!hostRelayEnabled}
                            font="mono"
                            id="team-host-relay-url"
                            onChange={(event) => setHostRelayUrlInput(event.target.value)}
                            placeholder={DEFAULT_TEAM_RELAY_URL}
                            size="sm"
                            value={hostRelayUrlInput}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            className="block text-[11.5px] font-medium text-muted-foreground"
                            htmlFor="team-host-relay-token"
                          >
                            访问密钥（可选）
                          </label>
                          <Input
                            disabled={!hostRelayEnabled}
                            font="mono"
                            id="team-host-relay-token"
                            onChange={(event) => setHostRelayTokenInput(event.target.value)}
                            placeholder="自建私有中继时填写"
                            size="sm"
                            type="password"
                            value={hostRelayTokenInput}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            className="block text-[11.5px] font-medium text-muted-foreground"
                            htmlFor="team-host-port"
                          >
                            局域网监听端口
                          </label>
                          <Input
                            font="mono"
                            id="team-host-port"
                            onChange={(event) => setHostPortInput(event.target.value)}
                            placeholder={String(DEFAULT_TEAM_HOST_PORT)}
                            size="sm"
                            type="number"
                            value={hostPortInput}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="space-y-2 pt-2">
                    <Button className="w-full" disabled={enablingHost} type="submit">
                      {enablingHost ? (
                        <>
                          <Loader2Icon className="size-4 motion-safe:animate-spin" />
                          正在启动托管...
                        </>
                      ) : (
                        "开始托管"
                      )}
                    </Button>
                    <p className="text-center text-xs text-muted-foreground">之后即可邀请成员。</p>
                  </div>
                </form>
              ) : (
                <form className="mt-6 space-y-4" onSubmit={handleJoinTeam}>
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-invite-link">
                      邀请链接
                    </label>
                    <Input
                      autoFocus
                      font="mono"
                      id="team-invite-link"
                      onChange={(event) => setJoinInviteInput(event.target.value)}
                      placeholder="粘贴托管者发送的邀请链接"
                      value={joinInviteInput}
                    />
                    {joinInviteInput.trim().length > 0 ? (
                      parsedOnboardingInvite ? (
                        <p className="text-[11.5px] text-emerald-700 dark:text-emerald-400">
                          已识别邀请码 · 检测到 {parsedOnboardingInvite.urls.length} 个候选连接地址
                        </p>
                      ) : (
                        <p className="text-[11.5px] text-amber-700 dark:text-amber-400">
                          未识别出标准邀请格式，仍可尝试提交或检查链接是否完整。
                        </p>
                      )
                    ) : null}
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-join-name">
                      昵称
                    </label>
                    <Input
                      id="team-join-name"
                      onChange={(event) => setJoinNameInput(event.target.value)}
                      placeholder="你在团队频道中显示的名字"
                      value={joinNameInput}
                    />
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground" htmlFor="team-join-email">
                      邮箱（可选）
                    </label>
                    <Input
                      id="team-join-email"
                      onChange={(event) => setJoinEmailInput(event.target.value)}
                      placeholder="邮箱，用于 Gravatar 头像，只保存在这台电脑上"
                      type="email"
                      value={joinEmailInput}
                    />
                    <p className="text-[11px] text-muted-foreground">
                      仅在本地计算头像哈希，原始邮箱不会上传给团队宿主。
                    </p>
                  </div>

                  <div className="pt-2">
                    <Button className="w-full" disabled={joiningTeam} type="submit">
                      {joiningTeam ? (
                        <>
                          <Loader2Icon className="size-4 motion-safe:animate-spin" />
                          正在连接团队...
                        </>
                      ) : (
                        "加入团队"
                      )}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="xtwork-team-root @container flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      data-testid="xtwork-team-workspace"
      ref={workspaceRootRef}
    >
      <div className="shrink-0" inert={isOverlayDrawer}>
        <WorkspacePageHeader
          electron={isElectron}
          className="border-b border-border/60 bg-background"
        >
        <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
          <div className="flex min-w-0 items-center gap-2">
            <UsersIcon className="size-4 shrink-0 text-muted-foreground" />
            <h1 className="truncate text-sm font-semibold text-foreground">{teamDisplayName}</h1>
          </div>
          <div className="hidden min-w-0 items-center gap-2 @[640px]:flex">
            <TeamStatusBadge pill={connectionSummary.primary} />
            {mode === "host" && status?.host?.running ? (
              <span className="hidden shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/50 px-2 py-1 text-[11px] leading-none font-medium text-muted-foreground @[820px]:inline-flex">
                <WifiIcon className="size-3 shrink-0" />
                局域网直连
              </span>
            ) : null}
            {connectionSummary.secondary ? (
              <span className="hidden min-w-0 @[940px]:inline-flex">
                <TeamStatusBadge pill={connectionSummary.secondary} />
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          {!sseConnected ? (
            <span
              className="hidden shrink-0 items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/[0.08] px-2 py-1 text-[11px] leading-none font-medium text-amber-700 @[720px]:inline-flex dark:text-amber-300"
              title="正在重新建立本地实时推送通道"
            >
              <Loader2Icon className="size-3 motion-safe:animate-spin" />
              同步中
            </span>
          ) : null}

          <Button
            aria-busy={refreshing}
            aria-label="刷新团队状态"
            className="shrink-0"
            disabled={refreshing}
            onClick={() => void handleRefreshWorkspace()}
            size="icon-sm"
            variant="ghost"
          >
            <RefreshCwIcon className={cn("size-3.5", refreshing && "motion-safe:animate-spin")} />
          </Button>

          <Button
            className="shrink-0 whitespace-nowrap"
            onClick={(event) => {
              if (!drawerOpen) {
                drawerTriggerRef.current = event.currentTarget;
              }
              setDrawerOpen((prev) => !prev);
            }}
            size="sm"
            variant={drawerOpen ? "secondary" : "outline"}
          >
            {drawerOpen ? (
              <PanelRightCloseIcon className="size-3.5" />
            ) : (
              <PanelRightOpenIcon className="size-3.5" />
            )}
            <span>{mode === "host" ? "管理与成员" : "团队信息"}</span>
            {totalRosterCount > 0 ? (
              <span className="xtwork-tabular inline-flex h-4 items-center rounded bg-muted px-1 font-mono text-[10.5px] leading-none text-muted-foreground tabular-nums">
                {onlineCount}/{totalRosterCount}
              </span>
            ) : null}
          </Button>
        </div>
      </WorkspacePageHeader>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @[720px]:flex-row"
          inert={isOverlayDrawer}
        >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-muted/20 px-3 py-1.5 @[720px]:hidden">
          <Button
            aria-expanded={narrowNavOpen}
            aria-label={narrowNavOpen ? "收起频道与搜索" : "展开频道与搜索"}
            onClick={() => setNarrowNavOpen((prev) => !prev)}
            ref={narrowNavToggleRef}
            size="icon-xs"
            variant={narrowNavOpen || searchQuery.trim().length > 0 ? "secondary" : "ghost"}
          >
            {narrowNavOpen ? (
              <XIcon className="size-3.5" />
            ) : (
              <SearchIcon className="size-3.5" />
            )}
          </Button>
          {narrowNavOpen ? (
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              频道与消息搜索
            </span>
          ) : (
            <>
              <div
                aria-label="快速切换频道"
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5"
              >
                {channels.map((channel) => {
                  const selected = channel.id === activeChannelId;
                  const unread = selected
                    ? 0
                    : computeChannelUnreadCount(channel, lastReadSeqByChannel[channel.id]);
                  return (
                    <button
                      aria-current={selected ? "true" : undefined}
                      data-xtwork-scroll-group={`#${channel.name}`}
                      className={cn(
                        "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "bg-accent font-medium text-foreground"
                          : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                      )}
                      key={channel.id}
                      onClick={() => {
                        stickToBottomRef.current = true;
                        setShowScrollToBottom(false);
                        setUnseenBottomCount(0);
                        setActiveChannelId(channel.id);
                        setNarrowNavOpen(false);
                      }}
                      type="button"
                    >
                      <HashIcon className="size-3 shrink-0 opacity-70" />
                      <span className="max-w-28 truncate">{channel.name}</span>
                      {channel.generating ? (
                        <span
                          aria-label="团队小瞳回复中"
                          className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse"
                        />
                      ) : unread > 0 ? (
                        <span className="xtwork-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 font-mono text-[10px] leading-none font-semibold text-primary-foreground tabular-nums">
                          {unread > 99 ? "99+" : unread}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {mode === "host" ? (
                <Button
                  aria-label="新建频道"
                  onClick={() => {
                    setNarrowNavOpen(true);
                    setCreatingChannel(true);
                  }}
                  size="icon-xs"
                  variant="ghost"
                >
                  <PlusIcon className="size-3.5" />
                </Button>
              ) : null}
            </>
          )}
        </div>

        <aside
          className={cn(
            "min-h-0 shrink-0 flex-col overflow-hidden border-border/60 bg-muted/20 @[720px]:flex @[720px]:w-60 @[720px]:border-r",
            narrowNavOpen
              ? "flex @max-[720px]:max-h-[45%] @max-[720px]:w-full @max-[720px]:border-b"
              : "hidden",
          )}
        >
          <div className="flex h-10 shrink-0 items-center border-b border-border/60 px-3 @[720px]:h-12">
            <div className="relative w-full">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className={cn("pl-8", searchQuery && "pr-8")}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape" && searchQuery.length > 0) {
                    event.preventDefault();
                    setSearchQuery("");
                  }
                }}
                placeholder="搜索频道消息..."
                size="compact"
                value={searchQuery}
              />
              {searchQuery ? (
                <button
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-2 z-10 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                  onClick={() => setSearchQuery("")}
                  type="button"
                >
                  <XIcon className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>

          {searchQuery.trim().length > 0 ? (
            <div className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto p-2 @[720px]:p-3">
              <div className="mb-2 flex items-center justify-between px-2 py-1 text-[11px] font-medium text-muted-foreground">
                <span>搜索结果</span>
                {searching ? (
                  <Loader2Icon className="size-3 motion-safe:animate-spin" />
                ) : (
                  <span className="xtwork-tabular tabular-nums">{searchResults.length}</span>
                )}
              </div>
              {!searching && searchResults.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  没有找到匹配的消息。
                </p>
              ) : null}
              <div className="space-y-2">
                {searchResults.map((hit) => (
                  <button
                    className="w-full cursor-pointer space-y-1 rounded-lg border border-transparent px-3 py-2 text-left transition-colors hover:border-border/60 hover:bg-background"
                    key={`${hit.channelId}-${hit.id}`}
                    onClick={() => {
                      setActiveChannelId(hit.channelId);
                      setShowScrollToBottom(false);
                      setUnseenBottomCount(0);
                      setHighlightedMessageId(hit.id);
                      setSearchQuery("");
                      closeNarrowNavAndFocus();
                    }}
                    type="button"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="truncate font-medium text-foreground/80">#{hit.channelName}</span>
                      <span className="xtwork-tabular shrink-0 tabular-nums">
                        {formatTeamRelativeTime(hit.createdAt)}
                      </span>
                    </div>
                    <div className="truncate text-xs text-foreground">{hit.author.name}</div>
                    <p className="line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">
                      {hit.text}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto p-2 @[720px]:p-3"
              data-xtwork-scroll-groups="auto"
            >
              <div
                className="mb-2 flex items-center justify-between px-2 py-1"
                data-xtwork-scroll-group="频道"
              >
                <span className="text-[11px] font-medium tracking-wide text-muted-foreground">
                  频道
                </span>
                {mode === "host" ? (
                  <button
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-[11px] leading-none font-medium text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setCreatingChannel((prev) => !prev)}
                    ref={asideCreateChannelBtnRef}
                    type="button"
                  >
                    <PlusIcon className="size-3" />
                    新建频道
                  </button>
                ) : null}
              </div>

              {creatingChannel && mode === "host" ? (
                <form className="mb-3 space-y-2 rounded-lg border border-border/70 bg-background p-3" onSubmit={handleCreateChannel}>
                  <Input
                    autoFocus
                    onChange={(event) => setNewChannelName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelCreateChannel();
                      }
                    }}
                    placeholder="频道名称，如 release"
                    size="compact"
                    value={newChannelName}
                  />
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      onClick={cancelCreateChannel}
                      size="xs"
                      variant="ghost"
                    >
                      取消
                    </Button>
                    <Button
                      disabled={submittingChannel || !newChannelName.trim()}
                      size="xs"
                      type="submit"
                    >
                      {submittingChannel ? (
                        <Loader2Icon className="size-3 motion-safe:animate-spin" />
                      ) : (
                        "创建"
                      )}
                    </Button>
                  </div>
                </form>
              ) : null}

              <div className="space-y-1">
                {channels.map((channel) => {
                  const selected = channel.id === activeChannelId;
                  const unread = selected
                    ? 0
                    : computeChannelUnreadCount(channel, lastReadSeqByChannel[channel.id]);
                  return (
                    <button
                      aria-current={selected ? "true" : undefined}
                      data-xtwork-scroll-group={`#${channel.name}`}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "bg-accent font-medium text-foreground"
                          : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                      )}
                      key={channel.id}
                      onClick={() => {
                        stickToBottomRef.current = true;
                        setShowScrollToBottom(false);
                        setUnseenBottomCount(0);
                        setActiveChannelId(channel.id);
                        closeNarrowNavAndFocus();
                      }}
                      type="button"
                    >
                      <HashIcon className="size-3.5 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                      {channel.generating ? (
                        <span
                          aria-label="团队小瞳回复中"
                          className="size-2 shrink-0 rounded-full bg-primary motion-safe:animate-pulse"
                        />
                      ) : unread > 0 ? (
                        <span className="xtwork-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 font-mono text-[10px] leading-none font-semibold text-primary-foreground tabular-nums">
                          {unread > 99 ? "99+" : unread}
                        </span>
                      ) : channel.messageCount > 0 ? (
                        <span className="xtwork-tabular shrink-0 font-mono text-[10.5px] text-muted-foreground/75 tabular-nums">
                          {channel.messageCount}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {channels.length === 0 ? (
                <p className="px-2 py-6 text-xs text-muted-foreground">暂无频道。</p>
              ) : null}
            </div>
          )}

          <div className="shrink-0 border-t border-border/60 p-2 @[720px]:p-3">
            <button
              className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                drawerTriggerRef.current = event.currentTarget;
                setDrawerOpen(true);
                if (mode === "host") setHostDrawerTab("settings");
              }}
              type="button"
            >
              <TeamAvatar avatarHash={selfAvatarHash} name={selfDisplayName} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-foreground">
                  {selfDisplayName}
                </div>
                <div className="text-[10.5px] text-muted-foreground">
                  {mode === "host" ? "团队托管者" : "团队成员"}
                </div>
              </div>
            </button>
          </div>
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border/60 px-3 @[720px]:h-12 @[720px]:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <HashIcon className="size-4 shrink-0 text-muted-foreground" />
                <h2 className="truncate text-sm font-semibold text-foreground">
                  {activeChannel?.name ?? "请选择频道"}
                </h2>
              </div>
              {activeChannel ? (
                <span className="xtwork-tabular text-xs text-muted-foreground tabular-nums">
                  {activeMessages.length} 条消息
                </span>
              ) : null}
            </div>
            {activeChannel?.generating ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/[0.08] px-2 py-1 text-[11px] leading-none font-medium text-primary">
                <Loader2Icon className="size-3 motion-safe:animate-spin" />
                团队小瞳回复中
              </span>
            ) : null}
          </div>

          {connectionSummary.revoked ? (
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-rose-500/25 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-700 @[720px]:px-6 dark:text-rose-300">
              <div className="flex items-center gap-2">
                <WifiOffIcon className="size-3.5 shrink-0" />
                <span>你的成员资格已被托管者撤销，当前仅可浏览本地缓存消息。</span>
              </div>
              <Button
                onClick={() => setConfirmAction({ kind: "leave_team" })}
                size="xs"
                variant="destructive-outline"
              >
                退出团队
              </Button>
            </div>
          ) : connectionSummary.readOnly || (activeChannelId && offlineCachedByChannel[activeChannelId]) ? (
            <div className="flex shrink-0 items-center gap-2 border-b border-amber-500/25 bg-amber-500/[0.07] px-3 py-2 text-xs text-amber-800 @[720px]:px-6 dark:text-amber-300">
              <WifiOffIcon className="size-3.5 shrink-0" />
              <span>宿主当前离线，正在浏览本地缓存内容（只读），恢复连接后即可继续发言。</span>
            </div>
          ) : null}

          {bannerNotice ? (
            <div
              className={cn(
                "flex shrink-0 items-center justify-between gap-3 border-b px-3 py-2 text-xs @[720px]:px-6",
                bannerNotice.tone === "error"
                  ? "border-rose-500/25 bg-rose-500/[0.07] text-rose-700 dark:text-rose-300"
                  : "border-amber-500/25 bg-amber-500/[0.07] text-amber-800 dark:text-amber-200",
              )}
              role="alert"
            >
              <span className="min-w-0 flex-1">{bannerNotice.text}</span>
              <button
                aria-label="关闭通知"
                className="shrink-0 cursor-pointer opacity-70 hover:opacity-100"
                onClick={() => setBannerNotice(null)}
                type="button"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          ) : null}

          <div className="relative flex min-h-[min(5.5rem,30%)] flex-1 flex-col overflow-hidden">
            <div
              className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto px-3 py-2.5 @[720px]:px-6 @[720px]:py-4"
              onScroll={handleMessageScroll}
              ref={messageListRef}
            >
              {loadingMessages && activeMessages.length === 0 ? (
                showMessagesSkeleton ? (
                  <div className="space-y-4 py-2">
                    {[1, 2, 3].map((row) => (
                      <div className="flex items-start gap-3" key={row}>
                        <div className="size-8 motion-safe:animate-skeleton rounded-lg bg-muted" />
                        <div className="flex-1 space-y-2">
                          <div className="h-3.5 w-32 motion-safe:animate-skeleton rounded bg-muted" />
                          <div className="h-4 w-3/4 motion-safe:animate-skeleton rounded bg-muted/70" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null
              ) : activeMessages.length === 0 &&
                activeOptimisticMessages.length === 0 &&
                activeDeltas.length === 0 &&
                !activeChannel?.generating ? (
                <div className="flex h-full min-h-56 flex-col items-center justify-center gap-4 px-6 py-8 text-center">
                  <div className="inline-flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-muted/40">
                    <KubaiHeroIcon name="message-circle" size={34} />
                  </div>
                  <div className="space-y-2">
                    <p className="text-sm font-medium text-foreground">
                      #{activeChannel?.name ?? "general"} 还没有消息
                    </p>
                    <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                      直接发消息与团队同步进度，或输入 @小瞳 / 勾选下方开关让团队小瞳参与讨论。
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {activeMessages.map((message) => (
                    <TeamMessageRow
                      activeLightboxAttachmentUrl={
                        message.attachments.some((a) => a.url === lightboxImage?.attachmentUrl)
                          ? lightboxImage?.attachmentUrl
                          : undefined
                      }
                      highlighted={highlightedMessageId === message.id}
                      key={message.id}
                      message={message}
                      onOpenLightbox={handleOpenLightbox}
                      onReply={handleReplyToMessage}
                      readOnly={connectionSummary.readOnly}
                    />
                  ))}

                  {activeOptimisticMessages.map((entry) => (
                    <article
                      className="-mx-3 flex items-start gap-3 rounded-xl px-3 py-2"
                      data-testid={`team-optimistic-message-${entry.localId}`}
                      key={entry.localId}
                    >
                      <TeamAvatar avatarHash={selfAvatarHash} name={selfDisplayName} />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-foreground">
                            {selfDisplayName}
                          </span>
                          <span className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
                            {formatTeamMessageTime(entry.createdAt)}
                          </span>
                          {entry.status === "sending" ? (
                            <span className="text-[11px] text-muted-foreground">发送中</span>
                          ) : (
                            <span className="inline-flex items-center gap-2 text-[11px] text-destructive">
                              <span>发送失败</span>
                              <span aria-hidden="true">·</span>
                              <button
                                className="cursor-pointer font-medium underline underline-offset-2 hover:text-destructive/80"
                                onClick={() => handleRetryOptimisticMessage(entry.localId)}
                                type="button"
                              >
                                重试
                              </button>
                              <button
                                aria-label="移除发送失败消息"
                                className="inline-flex cursor-pointer items-center text-muted-foreground hover:text-foreground"
                                onClick={() => handleDismissOptimisticMessage(entry.localId)}
                                type="button"
                              >
                                <XIcon className="size-3" />
                              </button>
                            </span>
                          )}
                        </div>

                        {entry.quote ? (
                          <div className="rounded-lg border-l-2 border-border bg-muted/45 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                            {entry.quote}
                          </div>
                        ) : null}

                        {entry.text ? (
                          <div
                            data-xtwork-team-bubble="user"
                            className={cn(
                              "xtwork-cjk-prose text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground",
                              entry.status === "sending" && "opacity-75",
                            )}
                          >
                            {entry.text}
                          </div>
                        ) : null}

                        {entry.pendingImages.length > 0 ? (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {entry.pendingImages.map((img) => (
                              <button
                                className="xtwork-team-press relative overflow-hidden rounded-lg border border-border/70 bg-muted/30 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                key={img.localId}
                                onClick={(event) =>
                                  handleOpenLightbox(
                                    {
                                      src: img.input.dataUrl,
                                      name: img.input.filename ?? "图片",
                                      size: img.byteSize,
                                    },
                                    event.currentTarget,
                                  )
                                }
                                type="button"
                              >
                                <img
                                  alt={img.input.filename ?? "待发送图片"}
                                  className="max-h-56 max-w-xs object-cover"
                                  src={img.input.dataUrl}
                                />
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </article>
                  ))}

                  {activeDeltas.map((delta) => (
                    <article
                      className="-mx-3 flex items-start gap-3 rounded-xl bg-primary/[0.03] px-3 py-2"
                      key={delta.messageId}
                    >
                      <TeamAvatar isAssistant name="团队小瞳" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-foreground">团队小瞳</span>
                          <span className="inline-flex h-4 items-center rounded border border-primary/25 bg-primary/10 px-1 text-[10px] leading-none font-medium text-primary">
                            生成中
                          </span>
                        </div>
                        <div
                          data-xtwork-team-bubble="assistant"
                          className="xtwork-cjk-prose text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
                        >
                          {delta.text}
                          <span aria-hidden="true" className="xtwork-team-stream-cursor" />
                        </div>
                      </div>
                    </article>
                  ))}

                  {activeChannel?.generating && activeDeltas.length === 0 ? (
                    <article className="xtwork-team-panel-enter -mx-3 flex items-start gap-3 rounded-xl bg-primary/[0.03] px-3 py-2">
                      <TeamAvatar isAssistant name="团队小瞳" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-foreground">团队小瞳</span>
                          <span className="inline-flex h-4 items-center rounded border border-primary/25 bg-primary/10 px-1 text-[10px] leading-none font-medium text-primary">
                            生成中
                          </span>
                        </div>
                        <div className="text-[13.5px] leading-relaxed text-muted-foreground">
                          <span className="xtwork-shimmer-text">正在思考回复</span>
                          <span aria-hidden="true" className="xtwork-team-stream-cursor" />
                        </div>
                      </div>
                    </article>
                  ) : null}
                </div>
              )}
            </div>

            {showScrollToBottom ? (
              <Button
                className="xtwork-panel-enter-bottom absolute right-3 bottom-2 z-10 shadow-md @[720px]:right-6 @[720px]:bottom-4"
                data-testid="team-scroll-to-bottom"
                onClick={scrollToBottom}
                size="xs"
                variant="outline"
              >
                <ChevronDownIcon className="size-3.5" />
                <span className="xtwork-tabular tabular-nums">
                  {unseenBottomCount > 0 ? `回到底部 (${unseenBottomCount})` : "回到底部"}
                </span>
              </Button>
            ) : null}
          </div>

          <div className="xtwork-team-scroll min-h-0 shrink space-y-2.5 overflow-y-auto border-t border-border/60 bg-background px-3 py-2.5 @[720px]:space-y-3 @[720px]:px-6 @[720px]:py-4">
            {activeDraft ? (
              <div
                key={liveDraftId ?? "draft-banner"}
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/[0.06] px-3 py-2 text-xs",
                  liveDraftId === `${activeDraft.channelId}:${activeDraft.createdAt}`
                    ? "xtwork-ai-reveal"
                    : "xtwork-team-panel-enter",
                )}
              >
                <div className="flex items-center gap-2 text-foreground">
                  <SparklesIcon className="size-3.5 shrink-0 text-primary" />
                  <span className="font-medium">个人小瞳为你起草了回复，请确认后发送</span>
                  {activeDraft.channelId !== activeChannelId && activeDraftChannel ? (
                    <Button
                      onClick={() => setActiveChannelId(activeDraft.channelId)}
                      size="xs"
                      variant="outline"
                    >
                      前往 #{activeDraftChannel.name}
                    </Button>
                  ) : null}
                </div>
                <Button onClick={() => void handleDiscardDraft()} size="xs" variant="ghost">
                  放弃草稿
                </Button>
              </div>
            ) : null}

            {replyTarget ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
                  <CornerUpLeftIcon className="size-3.5 shrink-0" />
                  <span className="shrink-0 font-medium text-foreground">
                    回复 {replyTarget.authorName}：
                  </span>
                  <span className="truncate">{replyTarget.quote}</span>
                </div>
                <button
                  aria-label="取消引用"
                  className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
                  onClick={() => setReplyTarget(null)}
                  type="button"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            ) : null}

            {pendingImages.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {pendingImages.map((item) => (
                  <div
                    className="group relative overflow-hidden rounded-lg border border-border/70 bg-muted/30"
                    key={item.localId}
                  >
                    <img
                      alt={item.input.filename ?? "待发送图片"}
                      className="size-16 object-cover"
                      src={item.input.dataUrl}
                    />
                    <button
                      aria-label="移除图片"
                      className="absolute top-1 right-1 inline-flex size-5 cursor-pointer items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/85"
                      onClick={() =>
                        setPendingImages((prev) =>
                          prev.filter((entry) => entry.localId !== item.localId),
                        )
                      }
                      type="button"
                    >
                      <XIcon className="size-3" />
                    </button>
                    <span className="xtwork-tabular absolute inset-x-0 bottom-0 truncate bg-black/55 px-1 text-[9.5px] leading-snug text-white tabular-nums">
                      {formatCompactBytes(item.byteSize)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="space-y-2">
              <Textarea
                className="[&_textarea]:max-h-[min(12rem,28vh)]"
                disabled={connectionSummary.readOnly || !activeChannelId}
                onChange={(event) => {
                  composerEditEpochRef.current += 1;
                  setComposerText(event.target.value);
                }}
                onKeyDown={handleComposerKeyDown}
                onPaste={handleComposerPaste}
                placeholder={
                  connectionSummary.readOnly
                    ? "当前为只读模式，恢复连接后可继续发言"
                    : activeChannel
                      ? `发消息到 #${activeChannel.name}（Enter 发送，Shift+Enter 换行，支持粘贴截图）`
                      : "请先选择一个频道"
                }
                ref={composerRef}
                rows={2}
                value={composerText}
              />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    accept="image/*"
                    className="hidden"
                    multiple
                    onChange={handleFileInputChange}
                    ref={fileInputRef}
                    type="file"
                  />
                  <Button
                    disabled={
                      connectionSummary.readOnly ||
                      !activeChannelId ||
                      processingImages ||
                      pendingImages.length >= TEAM_MAX_IMAGES_PER_POST
                    }
                    onClick={() => fileInputRef.current?.click()}
                    size="sm"
                    variant="outline"
                  >
                    {processingImages ? (
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                    ) : (
                      <ImagePlusIcon className="size-3.5" />
                    )}
                    <span className="xtwork-tabular tabular-nums">
                      图片{pendingImages.length > 0 ? ` (${pendingImages.length}/${TEAM_MAX_IMAGES_PER_POST})` : ""}
                    </span>
                  </Button>

                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none hover:text-foreground">
                    <Checkbox
                      checked={askTeamAi}
                      disabled={connectionSummary.readOnly || !activeChannelId}
                      onCheckedChange={(checked) => setAskTeamAi(checked === true)}
                    />
                    <span>询问团队小瞳 (@小瞳)</span>
                  </label>
                </div>

                <div className="flex items-center gap-2">
                  {composerText.length > TEAM_MAX_MESSAGE_LENGTH * 0.85 ? (
                    <span
                      className={cn(
                        "xtwork-tabular font-mono text-[11px] tabular-nums",
                        composerText.length > TEAM_MAX_MESSAGE_LENGTH
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {composerText.length}/{TEAM_MAX_MESSAGE_LENGTH}
                    </span>
                  ) : null}

                  <Button
                    disabled={
                      connectionSummary.readOnly ||
                      !activeChannelId ||
                      (!composerText.trim() && pendingImages.length === 0)
                    }
                    onClick={handleSubmitMessage}
                    size="sm"
                  >
                    <SendHorizontalIcon className="size-3.5" />
                    发送
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>
        </div>

        {drawerOpen ? (
          <>
            <div
              aria-hidden="true"
              className="absolute inset-0 z-20 bg-black/20 @[960px]:hidden"
              onClick={() => setDrawerOpen(false)}
            />
            <aside
              aria-label={mode === "host" ? "团队管理" : "团队信息"}
              aria-modal={isOverlayDrawer ? true : undefined}
              className="xtwork-panel-enter-right flex w-[min(20rem,100%)] shrink-0 flex-col border-l border-border/60 bg-background outline-none @[960px]:bg-muted/15 @max-[960px]:absolute @max-[960px]:inset-y-0 @max-[960px]:right-0 @max-[960px]:z-30 @max-[960px]:shadow-xl"
              ref={drawerRef}
              role={isOverlayDrawer ? "dialog" : undefined}
              tabIndex={isOverlayDrawer ? -1 : undefined}
            >
              <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4">
                <span className="text-xs font-semibold text-foreground">
                  {mode === "host" ? "团队管理" : "团队信息"}
                </span>
                <Button
                  aria-label="关闭侧栏"
                  onClick={() => setDrawerOpen(false)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>

              {mode === "host" ? (
                <>
                  <div className="border-b border-border/60 px-4 py-2">
                    <div
                      aria-label="团队管理视图"
                      className="grid grid-cols-2 gap-1 rounded-lg bg-muted/70 p-1"
                      role="tablist"
                    >
                      <button
                        aria-selected={hostDrawerTab === "members"}
                        className={cn(
                          "cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          hostDrawerTab === "members"
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => {
                          setHostDrawerTab("members");
                          setArmedRevokeInviteId(null);
                        }}
                        onKeyDown={(event) =>
                          handleRovingKeyDown(
                            event,
                            0,
                            2,
                            (nextIndex) => {
                              setHostDrawerTab(nextIndex === 0 ? "members" : "settings");
                              setArmedRevokeInviteId(null);
                            },
                            "horizontal",
                          )
                        }
                        role="tab"
                        tabIndex={hostDrawerTab === "members" ? 0 : -1}
                        type="button"
                      >
                        成员与邀请
                      </button>
                      <button
                        aria-selected={hostDrawerTab === "settings"}
                        className={cn(
                          "cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          hostDrawerTab === "settings"
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => {
                          setHostDrawerTab("settings");
                          setArmedRevokeInviteId(null);
                        }}
                        onKeyDown={(event) =>
                          handleRovingKeyDown(
                            event,
                            1,
                            2,
                            (nextIndex) => {
                              setHostDrawerTab(nextIndex === 0 ? "members" : "settings");
                              setArmedRevokeInviteId(null);
                            },
                            "horizontal",
                          )
                        }
                        role="tab"
                        tabIndex={hostDrawerTab === "settings" ? 0 : -1}
                        type="button"
                      >
                        策略与连接
                      </button>
                    </div>
                  </div>

                  <div className="xtwork-team-scroll flex-1 space-y-6 overflow-y-auto p-4">
                    {hostDrawerTab === "members" ? (
                      <>
                        <section className="space-y-2">
                          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                            <UserPlusIcon className="size-3.5 text-muted-foreground" />
                            <span>一次性邀请链接</span>
                          </div>

                          <div className="space-y-3 rounded-xl border border-border/70 bg-card p-3">
                            <div className="flex gap-2">
                              <Input
                                onChange={(event) => setInviteNoteInput(event.target.value)}
                                placeholder="备注（可选，如成员名）"
                                size="compact"
                                value={inviteNoteInput}
                              />
                              <Select
                                onValueChange={(value) => {
                                  if (value) {
                                    setInviteTtlHours(Number.parseInt(value, 10) || 168);
                                  }
                                }}
                                value={String(inviteTtlHours)}
                              >
                                <SelectTrigger
                                  aria-label="邀请有效期"
                                  className="w-24 shrink-0"
                                  size="compact"
                                >
                                  <SelectValue>
                                    {INVITE_TTL_OPTIONS.find((opt) => opt.hours === inviteTtlHours)
                                      ?.label ?? "7 天"}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectPopup align="end" alignItemWithTrigger={false}>
                                  {INVITE_TTL_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.hours} value={String(opt.hours)}>
                                      {opt.label}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </div>

                          <Button
                            className="w-full"
                            disabled={creatingInvite}
                            onClick={() => void handleCreateInvite()}
                            size="sm"
                          >
                            {creatingInvite ? (
                              <>
                                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                                生成中...
                              </>
                            ) : (
                              <>
                                <Link2Icon className="size-3.5" />
                                生成一次性邀请链接
                              </>
                            )}
                          </Button>

                          {latestInvite ? (
                            <div className="space-y-2 border-t border-border/60 pt-3">
                              <CopyableLine
                                copiedKey={copiedKey}
                                itemKey={`invite-${latestInvite.id}`}
                                label="邀请链接（一次性有效）"
                                onCopy={handleCopy}
                                value={latestInvite.link}
                              />
                              {latestInvite.lanUrls.length > 0 ? (
                                <CopyableLine
                                  copiedKey={copiedKey}
                                  itemKey={`invite-lan-${latestInvite.id}`}
                                  label="局域网直连地址"
                                  onCopy={handleCopy}
                                  value={latestInvite.lanUrls.join(" , ")}
                                />
                              ) : null}
                              {latestInvite.relayUrl ? (
                                <CopyableLine
                                  copiedKey={copiedKey}
                                  itemKey={`invite-relay-${latestInvite.id}`}
                                  label="公网中继地址"
                                  onCopy={handleCopy}
                                  value={latestInvite.relayUrl}
                                />
                              ) : null}
                            </div>
                          ) : null}
                        </div>

                        {invites.length > 0 ? (
                          <div className="space-y-2 pt-2">
                            <div className="xtwork-tabular text-[11px] font-medium text-muted-foreground tabular-nums">
                              邀请记录 ({invites.length})
                            </div>
                            {invites.map((invite) => {
                              const isArmed = armedRevokeInviteId === invite.id;
                              return (
                                <div
                                  className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-2 text-xs"
                                  key={invite.id}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-medium text-foreground">
                                      {invite.name || `邀请 ${invite.id.slice(0, 8)}`}
                                    </div>
                                    <div className="xtwork-tabular text-[10.5px] text-muted-foreground tabular-nums">
                                      {invite.usedAt
                                        ? `已使用 (${invite.usedBy ?? "成员"})`
                                        : `到期：${formatTeamMessageTime(invite.expiresAt)}`}
                                    </div>
                                  </div>
                                  {!invite.usedAt ? (
                                    isArmed ? (
                                      <div className="flex shrink-0 items-center gap-2">
                                        <Button
                                          onClick={() => setArmedRevokeInviteId(null)}
                                          size="xs"
                                          variant="ghost"
                                        >
                                          取消
                                        </Button>
                                        <Button
                                          disabled={revokingInviteId === invite.id}
                                          onClick={() => void handleRevokeInvite(invite.id)}
                                          size="xs"
                                          variant="destructive"
                                        >
                                          确认撤销
                                        </Button>
                                      </div>
                                    ) : (
                                      <Button
                                        disabled={revokingInviteId === invite.id}
                                        onClick={() => setArmedRevokeInviteId(invite.id)}
                                        size="xs"
                                        variant="ghost-destructive"
                                      >
                                        {revokingInviteId === invite.id ? (
                                          <Loader2Icon className="size-3 motion-safe:animate-spin" />
                                        ) : (
                                          <Trash2Icon className="size-3" />
                                        )}
                                        撤销
                                      </Button>
                                    )
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </section>

                      <section className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="xtwork-tabular text-xs font-semibold text-foreground tabular-nums">
                            成员列表 ({totalRosterCount})
                          </span>
                          <span className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
                            {onlineCount} 在线
                          </span>
                        </div>

                        <div className="space-y-2">
                          {membersView?.organizer ? (
                            <div className="flex items-center gap-3 rounded-lg border border-border/60 bg-card px-3 py-2">
                              <div className="relative">
                                <TeamAvatar
                                  avatarHash={membersView.organizer.avatar}
                                  name={membersView.organizer.name}
                                  size="sm"
                                />
                                <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-500 ring-2 ring-card" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-foreground">
                                  {membersView.organizer.name}
                                </div>
                                <div className="text-[10.5px] text-muted-foreground">托管者 · 本机</div>
                              </div>
                            </div>
                          ) : null}

                          {activeMembers.map((member) => (
                            <div
                              className="flex items-center gap-3 rounded-lg border border-border/60 bg-card px-3 py-2"
                              key={member.id}
                            >
                              <div className="relative">
                                <TeamAvatar
                                  avatarHash={member.avatar}
                                  name={member.name}
                                  size="sm"
                                />
                                <span
                                  className={cn(
                                    "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
                                    member.online ? "bg-emerald-500" : "bg-muted-foreground/45",
                                  )}
                                />
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-foreground">
                                  {member.name}
                                </div>
                                <div className="text-[10.5px] text-muted-foreground">
                                  {member.online
                                    ? "在线"
                                    : member.lastSeenAt
                                      ? `上次活跃 ${formatTeamRelativeTime(member.lastSeenAt)}`
                                      : "离线"}
                                </div>
                              </div>
                              <Button
                                onClick={() =>
                                  setConfirmAction({
                                    kind: "revoke_member",
                                    memberId: member.id,
                                    memberName: member.name,
                                  })
                                }
                                size="xs"
                                variant="ghost-destructive"
                              >
                                移除成员
                              </Button>
                            </div>
                          ))}

                          {activeMembers.length === 0 ? (
                            <p className="rounded-lg border border-dashed border-border/70 p-4 text-center text-xs text-muted-foreground">
                              还没有成员加入，生成上方链接分享给同事即可。
                            </p>
                          ) : null}
                        </div>

                        {revokedMembers.length > 0 ? (
                          <div className="space-y-2 pt-2">
                            <div className="xtwork-tabular text-[11px] font-medium text-muted-foreground tabular-nums">
                              已移除 ({revokedMembers.length})
                            </div>
                            {revokedMembers.map((member) => (
                              <div
                                className="flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                                key={member.id}
                              >
                                <span className="truncate line-through">{member.name}</span>
                                <span className="shrink-0 text-[10.5px]">已撤销</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </section>
                    </>
                  ) : (
                    <>
                      <section className="space-y-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                          <ShieldIcon className="size-3.5 text-muted-foreground" />
                          <span>团队小瞳响应策略</span>
                        </div>
                        <form
                          className="space-y-3 rounded-xl border border-border/70 bg-card p-3"
                          onSubmit={handleSavePolicy}
                        >
                          <div className="space-y-2">
                            {POLICY_MODE_OPTIONS.map((option) => (
                              <label
                                className={cn(
                                  "flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors",
                                  policyModeDraft === option.value
                                    ? "border-primary/40 bg-primary/[0.06]"
                                    : "border-border/60 hover:bg-muted/40",
                                )}
                                key={option.value}
                              >
                                <input
                                  checked={policyModeDraft === option.value}
                                  className="mt-0.5 accent-primary"
                                  name="team-policy-mode"
                                  onChange={() => setPolicyModeDraft(option.value)}
                                  type="radio"
                                  value={option.value}
                                />
                                <span className="space-y-1">
                                  <span className="block font-medium text-foreground">
                                    {option.label}
                                  </span>
                                  <span className="block text-[11px] text-muted-foreground">
                                    {option.description}
                                  </span>
                                </span>
                              </label>
                            ))}
                          </div>

                          {policyModeDraft === "topics" ? (
                            <div className="space-y-1">
                              <label
                                className="block text-[11.5px] font-medium text-muted-foreground"
                                htmlFor="team-policy-topics"
                              >
                                触发关键词（逗号或换行分隔）
                              </label>
                              <Textarea
                                id="team-policy-topics"
                                onChange={(event) => setPolicyTopicsDraft(event.target.value)}
                                placeholder="例如：部署，线上故障，告警"
                                rows={2}
                                size="sm"
                                value={policyTopicsDraft}
                              />
                            </div>
                          ) : null}

                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <label
                                className="block text-[11px] font-medium text-muted-foreground"
                                htmlFor="team-rate-member"
                              >
                                每人/小时上限
                              </label>
                              <Input
                                font="mono"
                                id="team-rate-member"
                                onChange={(event) => setPolicyMemberRateDraft(event.target.value)}
                                placeholder="不限"
                                size="compact"
                                type="number"
                                value={policyMemberRateDraft}
                              />
                            </div>
                            <div className="space-y-1">
                              <label
                                className="block text-[11px] font-medium text-muted-foreground"
                                htmlFor="team-rate-channel"
                              >
                                每频道/小时上限
                              </label>
                              <Input
                                font="mono"
                                id="team-rate-channel"
                                onChange={(event) => setPolicyChannelRateDraft(event.target.value)}
                                placeholder="不限"
                                size="compact"
                                type="number"
                                value={policyChannelRateDraft}
                              />
                            </div>
                          </div>

                          <Button className="w-full" disabled={savingPolicy || !isPolicyDirty} size="sm" type="submit">
                            {savingPolicy ? (
                              <>
                                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                                保存中...
                              </>
                            ) : (
                              "保存策略"
                            )}
                          </Button>
                        </form>
                      </section>

                      <section className="space-y-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                          <ServerIcon className="size-3.5 text-muted-foreground" />
                          <span>网络与中继</span>
                        </div>
                        <form
                          className="space-y-3 rounded-xl border border-border/70 bg-card p-3"
                          onSubmit={handleSaveRelay}
                        >
                          {status?.host?.lanUrls && status.host.lanUrls.length > 0 ? (
                            <CopyableLine
                              copiedKey={copiedKey}
                              itemKey="host-lan-urls"
                              label="局域网地址"
                              onCopy={handleCopy}
                              value={status.host.lanUrls.join(" , ")}
                            />
                          ) : null}

                          {status?.host?.relay.publicUrl ? (
                            <CopyableLine
                              copiedKey={copiedKey}
                              itemKey="host-relay-public"
                              label="当前中继入口"
                              onCopy={handleCopy}
                              value={status.host.relay.publicUrl}
                            />
                          ) : null}

                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-foreground">启用公网中继</span>
                            <Switch
                              aria-label="启用公网中继"
                              checked={drawerRelayEnabled}
                              disabled={togglingRelay}
                              onCheckedChange={(checked) => void handleToggleRelayEnabled(checked)}
                              size="sm"
                            />
                          </div>

                          {status?.host?.relay.lastError ? (
                            <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                              {status.host.relay.lastError}
                            </p>
                          ) : null}

                          <button
                            className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
                            onClick={() => setDrawerRelayAdvancedOpen((prev) => !prev)}
                            type="button"
                          >
                            {drawerRelayAdvancedOpen ? (
                              <ChevronDownIcon className="size-3.5" />
                            ) : (
                              <ChevronRightIcon className="size-3.5" />
                            )}
                            自定义中继地址
                          </button>

                          {drawerRelayAdvancedOpen ? (
                            <div className="space-y-2 border-t border-border/60 pt-3">
                              <Input
                                disabled={!drawerRelayEnabled}
                                font="mono"
                                onChange={(event) => setDrawerRelayUrl(event.target.value)}
                                placeholder={DEFAULT_TEAM_RELAY_URL}
                                size="compact"
                                value={drawerRelayUrl}
                              />
                              <Input
                                disabled={!drawerRelayEnabled}
                                font="mono"
                                onChange={(event) => setDrawerRelayToken(event.target.value)}
                                placeholder={
                                  status?.host?.relay.hasToken
                                    ? "留空保持现有访问密钥"
                                    : "可选访问密钥"
                                }
                                size="compact"
                                type="password"
                                value={drawerRelayToken}
                              />
                              <label className="inline-flex cursor-pointer items-center gap-2 text-[11.5px] text-muted-foreground">
                                <Checkbox
                                  checked={drawerRegenerateCode}
                                  disabled={!drawerRelayEnabled}
                                  onCheckedChange={(checked) =>
                                    setDrawerRegenerateCode(checked === true)
                                  }
                                />
                                <span>同时重置中继访问路径</span>
                              </label>
                            </div>
                          ) : null}

                          <Button
                            className="w-full"
                            disabled={savingRelay || !isRelayConfigDirty || !drawerRelayEnabled}
                            size="sm"
                            type="submit"
                            variant="outline"
                          >
                            {savingRelay ? (
                              <>
                                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                                更新中...
                              </>
                            ) : (
                              "更新中继配置"
                            )}
                          </Button>
                        </form>
                      </section>

                      <section className="space-y-2">
                        <span className="block text-xs font-semibold text-foreground">我的资料</span>
                        <form
                          className="space-y-3 rounded-xl border border-border/70 bg-card p-3"
                          onSubmit={handleSaveProfile}
                        >
                          <Input
                            onChange={(event) => setProfileNameInput(event.target.value)}
                            placeholder="昵称"
                            size="compact"
                            value={profileNameInput}
                          />
                          <Input
                            onChange={(event) => setProfileEmailInput(event.target.value)}
                            placeholder="新邮箱（本地算头像哈希）"
                            size="compact"
                            type="email"
                            value={profileEmailInput}
                          />
                          <Button className="w-full" disabled={savingProfile || !isProfileDirty} size="sm" type="submit" variant="outline">
                            {savingProfile ? "保存中..." : "保存资料"}
                          </Button>
                        </form>
                      </section>

                      <section className="border-t border-border/60 pt-4">
                        <Button
                          className="w-full"
                          onClick={() => setConfirmAction({ kind: "disable_host" })}
                          size="sm"
                          variant="destructive-outline"
                        >
                          <PowerOffIcon className="size-3.5" />
                          停止托管
                        </Button>
                      </section>
                    </>
                  )}
                </div>
              </>
            ) : (
              <div className="xtwork-team-scroll flex-1 space-y-6 overflow-y-auto p-4">
                <section className="space-y-2">
                  <span className="block text-xs font-semibold text-foreground">连接状态</span>
                  <div className="space-y-3 rounded-xl border border-border/70 bg-card p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">当前链路</span>
                      <TeamStatusBadge pill={connectionSummary.primary} />
                    </div>
                    {status?.client?.activeUrl ? (
                      <CopyableLine
                        copiedKey={copiedKey}
                        itemKey="member-active-url"
                        label="当前连接地址"
                        onCopy={handleCopy}
                        value={status.client.activeUrl}
                      />
                    ) : null}
                    <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
                      <span>本地离线缓存</span>
                      <span>{status?.client?.offlineCacheReady ? "已就绪" : "同步中"}</span>
                    </div>
                    {status?.client?.candidateUrls && status.client.candidateUrls.length > 0 ? (
                      <div className="space-y-1 border-t border-border/60 pt-3">
                        <div className="text-[11px] text-muted-foreground">
                          候选路由（优先局域网直连）
                        </div>
                        {status.client.candidateUrls.map((url) => (
                          <div
                            className="truncate font-mono text-[11px] text-foreground/80"
                            key={url}
                            title={url}
                          >
                            {url}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </section>

                <section className="space-y-2">
                  <span className="block text-xs font-semibold text-foreground">我的资料</span>
                  <form
                    className="space-y-3 rounded-xl border border-border/70 bg-card p-3"
                    onSubmit={handleSaveProfile}
                  >
                    <Input
                      onChange={(event) => setProfileNameInput(event.target.value)}
                      placeholder="昵称"
                      size="compact"
                      value={profileNameInput}
                    />
                    <Input
                      onChange={(event) => setProfileEmailInput(event.target.value)}
                      placeholder="邮箱（用于 Gravatar，本地哈希不上传）"
                      size="compact"
                      type="email"
                      value={profileEmailInput}
                    />
                    <Button className="w-full" disabled={savingProfile || !isProfileDirty} size="sm" type="submit" variant="outline">
                      {savingProfile ? "保存中..." : "更新资料"}
                    </Button>
                  </form>
                </section>

                {policy ? (
                  <section className="space-y-2">
                    <span className="block text-xs font-semibold text-foreground">团队 AI 策略</span>
                    <div className="space-y-2 rounded-xl border border-border/70 bg-card p-3 text-xs text-muted-foreground">
                      <div className="flex items-center justify-between gap-2">
                        <span>触发模式</span>
                        <span className="font-medium text-foreground">
                          {POLICY_MODE_OPTIONS.find((item) => item.value === policy.mode)?.label ??
                            DEFAULT_TEAM_POLICY.mode}
                        </span>
                      </div>
                      {policy.mode === "topics" && policy.topics.length > 0 ? (
                        <div className="text-[11.5px]">
                          关键词：{formatTopicsText(policy.topics)}
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between gap-2 text-[11.5px]">
                        <span>每小时限流</span>
                        <span className="xtwork-tabular tabular-nums">
                          {policy.ratePerMemberPerHour ?? "不限"} /人 ·{" "}
                          {policy.ratePerChannelPerHour ?? "不限"} /频道
                        </span>
                      </div>
                    </div>
                  </section>
                ) : null}

                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="xtwork-tabular text-xs font-semibold text-foreground tabular-nums">
                      团队成员 ({totalRosterCount})
                    </span>
                    <span className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
                      {onlineCount} 在线
                    </span>
                  </div>
                  <div className="space-y-2">
                    {membersView?.organizer ? (
                      <div className="flex items-center gap-3 rounded-lg border border-border/60 bg-card px-3 py-2">
                        <TeamAvatar
                          avatarHash={membersView.organizer.avatar}
                          name={membersView.organizer.name}
                          size="sm"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">
                            {membersView.organizer.name}
                          </div>
                          <div className="text-[10.5px] text-muted-foreground">托管者</div>
                        </div>
                      </div>
                    ) : null}
                    {activeMembers.map((member) => (
                      <div
                        className="flex items-center gap-3 rounded-lg border border-border/60 bg-card px-3 py-2"
                        key={member.id}
                      >
                        <div className="relative">
                          <TeamAvatar avatarHash={member.avatar} name={member.name} size="sm" />
                          <span
                            className={cn(
                              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
                              member.online ? "bg-emerald-500" : "bg-muted-foreground/45",
                            )}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">
                            {member.name}
                          </div>
                          <div className="text-[10.5px] text-muted-foreground">
                            {member.online ? "在线" : "离线"}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="border-t border-border/60 pt-4">
                  <Button
                    className="w-full"
                    onClick={() => setConfirmAction({ kind: "leave_team" })}
                    size="sm"
                    variant="destructive-outline"
                  >
                    <LogOutIcon className="size-3.5" />
                    退出团队
                  </Button>
                </section>
              </div>
            )}
            </aside>
          </>
        ) : null}
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) setLightboxImage(null);
        }}
        open={lightboxImage !== null}
      >
        <DialogPopup
          className="max-w-3xl overflow-hidden p-0"
          finalFocus={lightboxTriggerRef}
        >
          {lightboxImage ? (
            <>
              <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3 pr-12">
                <span className="truncate text-sm font-medium text-foreground">
                  {lightboxImage.name}
                </span>
                <span className="xtwork-tabular shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {formatCompactBytes(lightboxImage.size)}
                </span>
              </div>
              <div className="flex max-h-[75vh] items-center justify-center bg-muted/30 p-4">
                <img
                  alt={lightboxImage.name}
                  className="max-h-[68vh] max-w-full rounded-lg object-contain"
                  src={lightboxImage.src}
                />
              </div>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open && !executingConfirm) setConfirmAction(null);
        }}
        open={confirmAction !== null}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {confirmAction?.kind === "revoke_member"
                ? `移除成员「${confirmAction.memberName}」？`
                : confirmAction?.kind === "disable_host"
                  ? "确定停止托管团队？"
                  : "确定退出当前团队？"}
            </DialogTitle>
            <DialogDescription>
              {confirmAction?.kind === "revoke_member"
                ? "移除后该成员将立即断开连接，无法继续查看新消息或发言。"
                : confirmAction?.kind === "disable_host"
                  ? "停止托管后局域网服务与中继隧道会立即关闭，其他成员将进入只读离线状态。本地频道历史会被保留。"
                  : "退出后本机将断开与团队宿主的连接并清除成员凭证。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button disabled={executingConfirm} variant="outline" />}>
              取消
            </DialogClose>
            <Button
              disabled={executingConfirm}
              onClick={() => void handleConfirmExecute()}
              variant="destructive"
            >
              {executingConfirm ? (
                <>
                  <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                  处理中...
                </>
              ) : confirmAction?.kind === "revoke_member" ? (
                "确认移除"
              ) : confirmAction?.kind === "disable_host" ? (
                "确认停止托管"
              ) : (
                "确认退出"
              )}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
