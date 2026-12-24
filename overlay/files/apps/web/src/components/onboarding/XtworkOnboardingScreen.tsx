import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  DEFAULT_SERVER_SETTINGS,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  AlertCircleIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  FileTextIcon,
  Loader2Icon,
  PlusIcon,
  PointerIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { composerRequiresModifier } from "../../composer-logic";
import {
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import {
  createComposerImageThumbnail,
  inheritComposerImageThumbnail,
  prepareImageForAttachment,
} from "../../lib/imageCompression";
import { isMacPlatform, randomUUID } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  composerImageDedupKey,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
  rememberComposerImageSource,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import {
  extractCompanyInvitationFromPaste,
  hasCompanyAccess,
  isCompanyInvitationText,
} from "../chat/companyBadge";
import { stripCompanyInvitationIgnoringContextReferences } from "../chat/companyInvitationSanitizer";
import {
  measureTextareaCaretAnchor,
  useCompanyInvitationClaim,
} from "../chat/useCompanyInvitationClaim";
import {
  XtworkInvitationClaimErrorBanner,
  XtworkInvitationClaimOverlay,
} from "../chat/XtworkInvitationClaimOverlay";
import { useNavigatorLang } from "../leader/leaderTypes";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { XtworkBrandWordmark } from "../xtwork/XtworkBrandWordmark";
import {
  refreshModelChannelsState,
  useModelChannelsState,
} from "../xtwork/modelChannelsStore";
import "../xtwork/xtworkMotion.css";
import type { ChiefProfileDraft } from "./XtworkChiefPersonalizeDialog";
import { XtworkBluePlush } from "./XtworkBluePlush";
import {
  preventRepeatedEnterActivation,
  XtworkOnboardingConnectDialog,
} from "./XtworkOnboardingConnectDialog";
import {
  isValidChannelsState,
  ONBOARDING_DEFAULT_SUGGESTION_EN,
  ONBOARDING_DEFAULT_SUGGESTION_ZH,
  ONBOARDING_INITIAL_PLACEHOLDER_EN,
  ONBOARDING_INITIAL_PLACEHOLDER_ZH,
  ONBOARDING_QUESTION_EN,
  ONBOARDING_QUESTION_ZH,
  ONBOARDING_WELCOME_MESSAGES_EN,
  ONBOARDING_WELCOME_MESSAGES_ZH,
  resolveOnboardingModelOptions,
  resolveOnboardingModelSelection,
  resolveOnboardingModelStatus,
} from "./xtworkOnboardingContent";
import {
  resolvePromotedOnboardingDraftId,
  trackOnboardingAttachmentTask,
} from "./xtworkOnboardingStore";
import "./xtworkOnboarding.css";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const EMPTY_FILES: ReadonlyArray<ComposerFileAttachment> = [];

export interface XtworkOnboardingScreenProps {
  readonly mode: "initial" | "reopened";
  readonly draftId: DraftId;
  readonly chiefDraft: ChiefProfileDraft;
  readonly submitting: boolean;
  readonly submittingLabel?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly submitError?: string | undefined;
  readonly retrySubmitLabel?: string | undefined;
  readonly retrySubmitMode?: "target" | "send" | undefined;
  readonly onRetrySubmit?: (() => void) | undefined;
  readonly onOpenCustomize: () => void;
  readonly onOpenLegacyImport: () => void;
  readonly onOpenChannels?: (() => void) | undefined;
  readonly onSendDraft: (selection: ModelSelection) => void;
  readonly onPrimaryAction: (selection?: ModelSelection | null) => void;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
}

function extractClipboardFiles(clipboard: DataTransfer): File[] {
  if (clipboard.files.length > 0) {
    return Array.from(clipboard.files);
  }
  const collected: File[] = [];
  for (const item of Array.from(clipboard.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) collected.push(file);
  }
  return collected;
}

function unreadableImageErrorMessage(fileName: string, isEn: boolean): string {
  return isEn
    ? `"${fileName}" could not be read as an image.`
    : `无法读取图片“${fileName}”。`;
}

function maxAttachmentsErrorMessage(isEn: boolean): string {
  return isEn
    ? `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`
    : `单条消息最多添加 ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} 个附件。`;
}

async function verifyOnboardingImagePreviewable(file: File): Promise<boolean> {
  if (file.size <= 0) return false;
  if (
    typeof createImageBitmap === "function" &&
    (typeof OffscreenCanvas === "function" || typeof document !== "undefined")
  ) {
    return (await createComposerImageThumbnail(file)) !== null;
  }
  if (typeof Image === "undefined") return false;
  const probeUrl = URL.createObjectURL(file);
  try {
    return await new Promise<boolean>((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve(probe.naturalWidth > 0 && probe.naturalHeight > 0);
      probe.onerror = () => resolve(false);
      probe.src = probeUrl;
    });
  } finally {
    URL.revokeObjectURL(probeUrl);
  }
}

export function XtworkOnboardingScreen({
  mode,
  draftId,
  chiefDraft,
  submitting,
  submittingLabel = "",
  statusNotice = "",
  submitError = "",
  retrySubmitLabel = "",
  retrySubmitMode = "target",
  onRetrySubmit,
  onOpenCustomize,
  onOpenLegacyImport,
  onSendDraft,
  onPrimaryAction,
  textareaRef: externalTextareaRef,
}: XtworkOnboardingScreenProps) {
  const isEn = useNavigatorLang() === "en";
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const providersByEnvironment = useEnvironmentProviders();
  const primaryServerSettings = useAtomValue(primaryServerSettingsAtom) ?? DEFAULT_SERVER_SETTINGS;
  const refreshProviderStatuses = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const modelStore = useModelChannelsState(true);
  const modelStatus = resolveOnboardingModelStatus(modelStore, isEn);

  const draft = useComposerDraftStore((store) => store.getComposerDraft(draftId));
  const prompt = draft?.prompt ?? "";
  const images = draft?.images ?? EMPTY_IMAGES;
  const files = draft?.files ?? EMPTY_FILES;
  const draftModelSelection = draft?.activeProvider
    ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
    : null;

  const hasUserContent = prompt.trim().length > 0 || images.length > 0 || files.length > 0;

  const [plushQuiet, setPlushQuiet] = useState(() => hasUserContent);
  const [suggestionCueDismissed, setSuggestionCueDismissed] = useState(() => hasUserContent);
  const [suggestionCueSettled, setSuggestionCueSettled] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [preparingImagesCount, setPreparingImagesCount] = useState(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [a11yAnnouncement, setA11yAnnouncement] = useState("");
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectInitialStep, setConnectInitialStep] = useState<"choose" | "company" | "personal">(
    "choose",
  );
  const [connectPlushVisible, setConnectPlushVisible] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(min-width: 960px), (min-height: 760px)").matches;
  });
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [selectionPrompted, setSelectionPrompted] = useState(false);
  const [windowFullscreen, setWindowFullscreen] = useState(() => {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    return typeof bridge?.getWindowFullscreenState === "function"
      ? bridge.getWindowFullscreenState()
      : false;
  });
  const isMacosDesktop =
    typeof window !== "undefined" && Boolean(window.desktopBridge) && isMacPlatform(navigator.platform);

  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = externalTextareaRef ?? internalTextareaRef;
  const inputRowRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const connectButtonRef = useRef<HTMLButtonElement | null>(null);
  const modelPickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const connectReturnFocusRef = useRef<HTMLElement | null>(null);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);
  const retrySubmitButtonRef = useRef<HTMLButtonElement | null>(null);
  const composingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingAttachmentSlotsRef = useRef(0);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 960px), (min-height: 760px)");
    const sync = () => setConnectPlushVisible(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (!isMacosDesktop) return;
    const bridge = window.desktopBridge;
    if (typeof bridge?.onWindowFullscreenStateChange !== "function") return;
    const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
      setWindowFullscreen(fullscreen);
    });
    if (typeof bridge.getWindowFullscreenState === "function") {
      setWindowFullscreen(bridge.getWindowFullscreenState());
    }
    return unsubscribe;
  }, [isMacosDesktop]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const active = document.activeElement;
    if (
      active instanceof Element &&
      active !== document.body &&
      active !== document.documentElement &&
      active.closest('[role="dialog"]:not([data-ending-style])') &&
      !active.closest('[data-testid="reopened-onboarding-dialog"]')
    ) {
      return;
    }
    input.focus({ preventScroll: true });
  }, [inputRef]);

  useEffect(() => {
    if (hasUserContent) {
      setPlushQuiet(true);
      setSuggestionCueDismissed(true);
    }
  }, [hasUserContent]);

  useEffect(() => {
    if (!submitError) return;
    errorAlertRef.current?.scrollIntoView({ block: "nearest", behavior: "auto" });
    if (retrySubmitMode !== "send" && !onRetrySubmit) return;
    const frame = window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        active instanceof Element &&
        active.closest('[role="dialog"]:not([data-ending-style])') &&
        !active.closest('[data-testid="reopened-onboarding-dialog"]')
      ) {
        return;
      }
      retrySubmitButtonRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [submitError, onRetrySubmit, retrySubmitMode]);

  const providerStatuses = primaryEnvironmentId
    ? (providersByEnvironment.get(primaryEnvironmentId) ?? EMPTY_PROVIDERS)
    : EMPTY_PROVIDERS;

  const providerEntries = useMemo(
    () => providerInstanceEntriesFor(providerStatuses, primaryServerSettings, null),
    [providerStatuses, primaryServerSettings],
  );

  const validChannelsState = isValidChannelsState(modelStore.state) ? modelStore.state : null;
  const companyEligible = hasCompanyAccess(validChannelsState);

  const modelOptions = useMemo(
    () =>
      resolveOnboardingModelOptions({
        channelsState: validChannelsState,
        providerEntries,
        isPrimaryDesktop: true,
        isEn,
      }),
    [validChannelsState, providerEntries, isEn],
  );

  const resolvedModels = useMemo(
    () =>
      resolveOnboardingModelSelection({
        options: modelOptions,
        channelsState: validChannelsState,
        providerEntries,
        draftSelection: draftModelSelection,
        draftHasContent: hasUserContent,
        isPrimaryDesktop: true,
        isEn,
      }),
    [modelOptions, validChannelsState, providerEntries, draftModelSelection, hasUserContent, isEn],
  );

  useEffect(() => {
    if (resolvedModels.canSend) {
      setSelectionPrompted(false);
    }
  }, [resolvedModels.canSend]);

  const latchQuiet = useCallback(() => {
    setPlushQuiet(true);
  }, []);

  const refreshOnboardingProviders = useCallback(async (): Promise<boolean> => {
    if (!primaryEnvironmentId) return false;
    const result = await refreshProviderStatuses({
      environmentId: primaryEnvironmentId,
      input: { refreshModels: true },
    });
    return AsyncResult.isSuccess(result);
  }, [primaryEnvironmentId, refreshProviderStatuses]);

  const openConnectDialog = useCallback(
    (triggerEl: HTMLElement | null, step: "choose" | "company" | "personal" = "choose") => {
      connectReturnFocusRef.current = triggerEl;
      setSuggestionCueSettled(true);
      setA11yAnnouncement("");
      setConnectInitialStep(step);
      setConnectOpen(true);
    },
    [],
  );

  const invitationClaim = useCompanyInvitationClaim({
    enabled: !submitting,
    blocked: connectOpen,
    lang: isEn ? "en" : "zh",
    scopeKey: String(draftId),
    onSuccess: (_state, triggerEl) => {
      openConnectDialog(triggerEl ?? inputRef.current, "company");
    },
    onRestoreFocus: () => {
      inputRef.current?.focus({ preventScroll: true });
    },
  });

  const handleOpenModelSetup = useCallback(
    (triggerEl: HTMLElement | null) => {
      invitationClaim.cancel({ restoreFocus: false, announce: false });
      openConnectDialog(triggerEl, companyEligible ? "choose" : "personal");
    },
    [companyEligible, invitationClaim, openConnectDialog],
  );

  const addAttachmentFiles = useCallback(
    async (incomingFiles: File[]) => {
      if (incomingFiles.length === 0 || submitting) return;
      latchQuiet();
      const targetDraftId = draftIdRef.current;
      const commitNowDraftId = resolvePromotedOnboardingDraftId(targetDraftId);
      const store = useComposerDraftStore.getState();
      const current = store.getComposerDraft(commitNowDraftId);
      let reservedCount =
        (current?.images.length ?? 0) +
        (current?.files.length ?? 0) +
        pendingAttachmentSlotsRef.current;

      const reattachMarkers = (current?.files ?? []).filter(composerFileNeedsReattach);
      const claimedMarkerIds = new Set<string>();
      const acceptedImages: File[] = [];
      const reattachFiles: ComposerFileAttachment[] = [];
      const regularFiles: ComposerFileAttachment[] = [];
      let nextError: string | null = null;

      for (const rawFile of incomingFiles) {
        const kind = classifyComposerAttachmentFile(rawFile);
        const fileMimeType =
          kind === "file" ? composerFileAttachmentMimeType(rawFile) : rawFile.type;
        const matchingReattachMarker =
          kind === "file"
            ? reattachMarkers.find(
                (marker) =>
                  !claimedMarkerIds.has(marker.id) &&
                  composerFileMatchesReattachMarker(marker, {
                    name: rawFile.name || "file",
                    mimeType: fileMimeType,
                    sizeBytes: rawFile.size,
                  }),
              )
            : undefined;

        if (!matchingReattachMarker && reservedCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
          nextError = maxAttachmentsErrorMessage(isEn);
          continue;
        }
        if (kind === "unsupported-image") {
          nextError = isEn
            ? `"${rawFile.name}" is not a supported image type.`
            : `“${rawFile.name}”不是受支持的图片格式。`;
          continue;
        }
        if (kind === "image") {
          if (rawFile.size <= 0) {
            nextError = unreadableImageErrorMessage(rawFile.name, isEn);
            continue;
          }
          acceptedImages.push(normalizeComposerImageFileMimeType(rawFile));
          reservedCount += 1;
          continue;
        }
        if (rawFile.size <= 0) {
          nextError = isEn
            ? `"${rawFile.name}" is empty or could not be read.`
            : `“${rawFile.name}”为空或无法读取。`;
          continue;
        }
        if (rawFile.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          nextError = isEn
            ? `"${rawFile.name}" exceeds the file size limit.`
            : `“${rawFile.name}”超过了单个附件大小限制。`;
          continue;
        }
        const normalizedFile =
          rawFile.type === fileMimeType
            ? rawFile
            : new File([rawFile], rawFile.name, {
                type: fileMimeType,
                lastModified: rawFile.lastModified,
              });
        const attachment: ComposerFileAttachment = {
          type: "file",
          id: randomUUID(),
          name: normalizedFile.name || "file",
          mimeType: fileMimeType,
          sizeBytes: normalizedFile.size,
          file: normalizedFile,
        };
        if (matchingReattachMarker) {
          claimedMarkerIds.add(matchingReattachMarker.id);
          reattachFiles.push(attachment);
          continue;
        }
        regularFiles.push(attachment);
        reservedCount += 1;
      }

      if (reattachFiles.length > 0) {
        store.addFiles(commitNowDraftId, reattachFiles);
      }
      if (regularFiles.length > 0) {
        const storedIds = store.addFiles(commitNowDraftId, regularFiles, {
          allowDuplicates: true,
        });
        if (storedIds.length < regularFiles.length) {
          nextError = maxAttachmentsErrorMessage(isEn);
        }
      }
      setAttachmentError(nextError);
      if (acceptedImages.length === 0) return;
      {
        pendingAttachmentSlotsRef.current += acceptedImages.length;
        if (mountedRef.current) {
          setPreparingImagesCount((count) => count + acceptedImages.length);
        }

        const imageTask = (async () => {
          const readyImages: ComposerImageAttachment[] = [];
          const readyImageKeys = new Set<string>();
          const unreadableImageKeys = new Set<string>();
          let imageError: string | null = null;
          try {
            for (const imageFile of acceptedImages) {
              const prepared = await prepareImageForAttachment(
                imageFile,
                PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
              ).catch(() => ({ ok: false, reason: "unreadable" }) as const);
              if (!prepared.ok) {
                imageError =
                  prepared.reason === "unreadable"
                    ? unreadableImageErrorMessage(imageFile.name, isEn)
                    : isEn
                      ? `"${imageFile.name}" is too large even after compression.`
                      : `图片“${imageFile.name}”压缩后仍超过限制。`;
                continue;
              }
              if (prepared.file.size <= 0) {
                imageError = unreadableImageErrorMessage(imageFile.name, isEn);
                continue;
              }
              await readComposerImageBytes(prepared.file);
              rememberComposerImageSource(imageFile, prepared.file);
              const candidateMeta = {
                name: prepared.file.name || "image",
                mimeType: prepared.file.type,
                sizeBytes: prepared.file.size,
                file: prepared.file,
              };
              const dedupKey = composerImageDedupKey(candidateMeta);
              if (unreadableImageKeys.has(dedupKey)) {
                imageError = unreadableImageErrorMessage(imageFile.name, isEn);
                continue;
              }
              const liveDraft = useComposerDraftStore
                .getState()
                .getComposerDraft(resolvePromotedOnboardingDraftId(targetDraftId));
              const alreadyPresent =
                readyImageKeys.has(dedupKey) ||
                (liveDraft?.images.some(
                  (existing) => composerImageDedupKey(existing) === dedupKey,
                ) ??
                  false);
              if (alreadyPresent) {
                continue;
              }
              if (prepared.recompressed) {
                await inheritComposerImageThumbnail(imageFile, prepared.file);
              } else {
                const previewable = await verifyOnboardingImagePreviewable(prepared.file);
                if (!previewable) {
                  unreadableImageKeys.add(dedupKey);
                  imageError = unreadableImageErrorMessage(imageFile.name, isEn);
                  continue;
                }
              }
              readyImageKeys.add(dedupKey);
              readyImages.push({
                type: "image",
                id: randomUUID(),
                ...candidateMeta,
                previewUrl: URL.createObjectURL(prepared.file),
              });
            }
            if (readyImages.length > 0) {
              const commitDraftId = resolvePromotedOnboardingDraftId(targetDraftId);
              const storedIds = new Set(
                useComposerDraftStore.getState().addImages(commitDraftId, readyImages),
              );
              const afterDraft = useComposerDraftStore
                .getState()
                .getComposerDraft(commitDraftId);
              const afterKeys = new Set(
                (afterDraft?.images ?? []).map((existing) => composerImageDedupKey(existing)),
              );
              for (const image of readyImages) {
                if (!storedIds.has(image.id)) {
                  URL.revokeObjectURL(image.previewUrl);
                  if (!afterKeys.has(composerImageDedupKey(image))) {
                    imageError = maxAttachmentsErrorMessage(isEn);
                  }
                }
              }
            }
          } finally {
            pendingAttachmentSlotsRef.current = Math.max(
              0,
              pendingAttachmentSlotsRef.current - acceptedImages.length,
            );
            if (mountedRef.current) {
              setPreparingImagesCount((count) => Math.max(0, count - acceptedImages.length));
            }
          }
          if (imageError && mountedRef.current) {
            setAttachmentError(imageError);
          }
        })();

        trackOnboardingAttachmentTask(targetDraftId, imageTask);
        await imageTask;
      }
    },
    [isEn, latchQuiet, submitting],
  );

  const handleTextareaChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    latchQuiet();
    useComposerDraftStore.getState().setPrompt(draftId, event.target.value);
  };

  const handleTextareaPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = extractClipboardFiles(event.clipboardData);
    const plainText = event.clipboardData.getData("text/plain");
    if (shouldHandleComposerAttachmentPaste({ files: pastedFiles, plainText })) {
      event.preventDefault();
      void addAttachmentFiles(pastedFiles);
      return;
    }
    const pastedInvitation =
      pastedFiles.length === 0
        ? extractCompanyInvitationFromPaste(plainText, event.clipboardData)
        : null;
    if (pastedInvitation !== null) {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation?.();
      latchQuiet();
      setSuggestionCueDismissed(true);
      invitationClaim.submit(pastedInvitation, {
        triggerEl: inputRef.current,
        anchor: measureTextareaCaretAnchor(inputRef.current, inputRowRef.current),
      });
      return;
    }
    latchQuiet();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length > 0) {
      void addAttachmentFiles(selected);
    }
  };

  const handleBubbleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleBubbleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleBubbleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleBubbleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const droppedFiles = Array.from(event.dataTransfer.files);
    if (droppedFiles.length > 0) {
      void addAttachmentFiles(droppedFiles);
    }
  };

  const chiefDisplayName = chiefDraft.name.trim() || (isEn ? "Xiaotong" : "小瞳");
  const isPreparingAttachments = preparingImagesCount > 0;
  const claimingInvitation = invitationClaim.state.phase === "verifying";
  const promptIsCompanyInvitation = isCompanyInvitationText(prompt);
  const canDispatchSend =
    !submitting &&
    !claimingInvitation &&
    (promptIsCompanyInvitation ||
      (resolvedModels.canSend &&
        resolvedModels.selectedModelSelection !== null &&
        hasUserContent &&
        !isPreparingAttachments &&
        Boolean(chiefDraft.name.trim())));

  const handleAttemptSend = () => {
    if (submitting || claimingInvitation) return;
    if (isCompanyInvitationText(prompt)) {
      const invitationText = prompt;
      const anchor = measureTextareaCaretAnchor(inputRef.current, inputRowRef.current);
      latchQuiet();
      useComposerDraftStore.getState().setPrompt(draftId, "");
      invitationClaim.submit(invitationText, { triggerEl: inputRef.current, anchor });
      return;
    }
    if (stripCompanyInvitationIgnoringContextReferences(prompt).matched) {
      useComposerDraftStore.getState().setPrompt(draftId, "");
      return;
    }
    if (!hasUserContent || isPreparingAttachments || !chiefDraft.name.trim()) {
      return;
    }
    latchQuiet();
    invitationClaim.cancel({ restoreFocus: false, announce: false });
    if (resolvedModels.canSend && resolvedModels.selectedModelSelection) {
      onSendDraft(resolvedModels.selectedModelSelection);
      return;
    }
    if (resolvedModels.options.length > 0) {
      setSelectionPrompted(true);
      setModelMenuOpen(true);
      return;
    }
    const activeTrigger =
      document.activeElement instanceof HTMLElement ? document.activeElement : inputRef.current;
    handleOpenModelSetup(activeTrigger);
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process"
    ) {
      return;
    }
    if (event.key === "Escape" && claimingInvitation && !connectOpen && !modelMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      invitationClaim.cancel({ restoreFocus: true, announce: true });
      return;
    }
    if (event.key !== "Enter") return;
    const requiresModifier = composerRequiresModifier(sendShortcut, prompt);
    const isModEnter = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    const isPlainEnter = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    const shouldSubmit = requiresModifier ? isModEnter : isPlainEnter || isModEnter;
    if (!shouldSubmit) return;
    event.preventDefault();
    if (event.repeat) return;
    handleAttemptSend();
  };

  const connectButtonLabel =
    companyEligible && modelStatus.kind === "waiting"
      ? isEn
        ? "Verifying badge"
        : "验证工牌中"
      : companyEligible && modelStatus.kind === "sync-failed"
        ? isEn
          ? "Retry model sync"
          : "重试模型同步"
        : isEn
          ? "Connect model"
          : "连接模型";

  const questionPlaceholder =
    mode === "initial"
      ? isEn
        ? ONBOARDING_INITIAL_PLACEHOLDER_EN
        : ONBOARDING_INITIAL_PLACEHOLDER_ZH
      : isEn
        ? ONBOARDING_QUESTION_EN
        : ONBOARDING_QUESTION_ZH;
  const welcomeMessages = isEn ? ONBOARDING_WELCOME_MESSAGES_EN : ONBOARDING_WELCOME_MESSAGES_ZH;
  const defaultSuggestion = isEn
    ? ONBOARDING_DEFAULT_SUGGESTION_EN
    : ONBOARDING_DEFAULT_SUGGESTION_ZH;

  const showDefaultSuggestion = prompt.trim().length === 0;
  const showSuggestionCue =
    mode === "initial" &&
    showDefaultSuggestion &&
    !suggestionCueDismissed &&
    !submitting &&
    !claimingInvitation;

  const handleApplySuggestion = () => {
    if (submitting || claimingInvitation) return;
    latchQuiet();
    setSuggestionCueDismissed(true);
    const store = useComposerDraftStore.getState();
    const currentPrompt = store.getComposerDraft(draftId)?.prompt ?? "";
    if (currentPrompt.trim().length > 0) return;
    store.setPrompt(draftId, defaultSuggestion);
    const focusEnd = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      const end = el.value.length || defaultSuggestion.length;
      try {
        el.setSelectionRange(end, end);
      } catch {}
    };
    focusEnd();
    window.requestAnimationFrame(focusEnd);
  };
  const needsModelSelection =
    resolvedModels.options.length > 0 &&
    (resolvedModels.selectedModelUnavailable || resolvedModels.modelSelectionRequired);
  const pickerLabel = resolvedModels.selectedOption
    ? resolvedModels.selectedOption.displayLabel
    : resolvedModels.selectedModelUnavailable
      ? isEn
        ? "Choose another model"
        : "重选模型"
      : isEn
        ? "Choose model"
        : "选择模型";

  const showUnavailableHint =
    resolvedModels.selectedModelUnavailable && (hasUserContent || selectionPrompted);
  const showSelectionRequiredHint =
    resolvedModels.modelSelectionRequired && selectionPrompted;
  const hasClaimError = invitationClaim.state.phase === "error";
  const connectShowsPlush = mode === "initial" && connectPlushVisible;
  const hasFeedback =
    Boolean(submitting && submittingLabel) ||
    Boolean(statusNotice) ||
    Boolean(submitError) ||
    Boolean(attachmentError) ||
    hasClaimError ||
    modelStatus.kind === "error" ||
    showUnavailableHint ||
    showSelectionRequiredHint;
  const engaged = hasUserContent || composing || hasFeedback || claimingInvitation;

  const handleSelectOnboardingModel = (selection: ModelSelection, displayLabel?: string) => {
    latchQuiet();
    setSelectionPrompted(false);
    useComposerDraftStore
      .getState()
      .setModelSelection(draftId, selection, { explicit: true });
    setA11yAnnouncement(
      displayLabel
        ? isEn
          ? `Selected ${displayLabel}. Your draft is unchanged.`
          : `已选择 ${displayLabel}，当前草稿已保留。`
        : isEn
          ? "Model connected. Your draft is unchanged and ready to send."
          : "个人模型已连接，当前草稿已保留，由你决定何时发送。",
    );
  };

  const renderModelMenu = (elevated: boolean) => (
    <Menu
      open={modelMenuOpen}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          latchQuiet();
          invitationClaim.cancel({ restoreFocus: false, announce: false });
        }
        setModelMenuOpen(nextOpen);
      }}
    >
      <MenuTrigger
        ref={modelPickerTriggerRef}
        type="button"
        disabled={submitting}
        data-testid="onboarding-model-picker-btn"
        data-unavailable={elevated ? "true" : "false"}
        className="xt-onb-btn xt-onb-model-trigger"
      >
        <span className="xt-onb-model-trigger-label">{pickerLabel}</span>
        <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup
        align={elevated ? "end" : "start"}
        side="top"
        sideOffset={8}
        onKeyDownCapture={(event) => {
        if (
          event.key === "Escape" &&
          claimingInvitation &&
          !connectOpen &&
          !modelMenuOpen &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.preventDefault();
          event.stopPropagation();
          invitationClaim.cancel({ restoreFocus: true, announce: true });
          return;
        }
        preventRepeatedEnterActivation(event);
      }}
      >
        {resolvedModels.options.map((option) => {
          const isSelected = resolvedModels.selectedOption?.key === option.key;
          return (
            <MenuItem
              key={option.key}
              data-testid={`onboarding-model-option-${option.model}`}
              onClick={() => {
                handleSelectOnboardingModel(
                  createModelSelection(option.instanceId, option.model),
                  option.displayLabel,
                );
                setModelMenuOpen(false);
                window.requestAnimationFrame(() => {
                  inputRef.current?.focus({ preventScroll: true });
                });
              }}
            >
              <span className="min-w-0 flex-1 truncate">{option.displayLabel}</span>
              {isSelected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" /> : null}
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <MenuItem
          data-testid="onboarding-model-manage-item"
          onClick={() => {
            latchQuiet();
            setModelMenuOpen(false);
            handleOpenModelSetup(modelPickerTriggerRef.current ?? inputRef.current);
          }}
        >
          <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{isEn ? "Connect or manage models…" : "连接或管理模型…"}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );

  return (
    <div
      data-testid={mode === "initial" ? "chief-navigator-onboarding" : "reopened-onboarding-view"}
      data-mode={mode}
      data-connect-open={connectOpen ? "true" : "false"}
      data-macos-desktop={mode === "initial" && isMacosDesktop && !windowFullscreen ? "true" : "false"}
      className="xt-onb-shell"
      onKeyDownCapture={(event) => {
        if (
          event.key === "Escape" &&
          claimingInvitation &&
          !connectOpen &&
          !modelMenuOpen &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.preventDefault();
          event.stopPropagation();
          invitationClaim.cancel({ restoreFocus: true, announce: true });
          return;
        }
        preventRepeatedEnterActivation(event);
      }}
    >
      <header className={mode === "initial" ? "xt-onb-header drag-region" : "xt-onb-header"}>
        <XtworkBrandWordmark size="sidebar" classicOverride className="xt-onb-brand" />
        <button
          type="button"
          className="xt-onb-btn"
          data-testid={mode === "initial" ? "chief-onboarding-submit" : "onboarding-return-btn"}
          disabled={submitting || (mode === "initial" && !chiefDraft.name.trim())}
          onClick={() => {
            latchQuiet();
            invitationClaim.cancel({ restoreFocus: false, announce: false });
            onPrimaryAction(resolvedModels.selectedModelSelection);
          }}
        >
          <span className="truncate">
            {mode === "initial"
              ? isEn
                ? "Open workspace"
                : "先进入工作区"
              : isEn
                ? "Return to chat"
                : "返回原对话"}
          </span>
          <ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
        </button>
      </header>

      <main className="xt-onb-main">
        <section
          className="xt-onb-stage"
          aria-label={isEn ? "Xiaotong welcome composer" : "小瞳欢迎输入区"}
        >
          {mode === "initial" ? (
            <div className="xt-onb-welcome" data-testid="onboarding-welcome-conversation">
              <div className="xt-onb-messages" role="list">
                {welcomeMessages.map((text, index) => (
                  <p
                    key={index}
                    role="listitem"
                    className="xt-onb-msg xtwork-cjk-prose"
                    data-testid={`onboarding-welcome-message-${index}`}
                  >
                    {text}
                  </p>
                ))}
              </div>
              <div className="xt-onb-suggestions">
                {showDefaultSuggestion ? (
                  <span
                    className="xt-onb-suggestion-slot"
                    data-cue-visible={showSuggestionCue ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="xt-onb-suggestion-btn"
                      data-testid="onboarding-welcome-suggestion-btn"
                      disabled={submitting || claimingInvitation}
                      onClick={handleApplySuggestion}
                    >
                      {defaultSuggestion}
                    </button>
                    {showSuggestionCue ? (
                      <span
                        className="xt-onb-suggestion-cue"
                        data-settled={suggestionCueSettled ? "true" : "false"}
                        aria-hidden="true"
                        onAnimationEnd={() => setSuggestionCueSettled(true)}
                      >
                        <PointerIcon className="xt-onb-suggestion-cue-icon" aria-hidden="true" />
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          <div
            className="xt-onb-bubble"
            data-testid="onboarding-bubble"
            data-engaged={engaged ? "true" : "false"}
            data-drag-over={dragOver ? "true" : "false"}
            onDragEnter={handleBubbleDragEnter}
            onDragOver={handleBubbleDragOver}
            onDragLeave={handleBubbleDragLeave}
            onDrop={handleBubbleDrop}
            onClick={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest('button, input, [role="menu"], [role="menuitem"]')
              ) {
                return;
              }
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            <svg
              className="xt-onb-tail"
              viewBox="0 0 94 47"
              width="94"
              height="47"
              aria-hidden="true"
              data-testid="onboarding-bubble-tail"
            >
              <path stroke="none" d="M16 -1H79V3.5H16Z" />
              <path d="M9 1.2 C17 1.2 18 1.2 18.5 5.4 C19.2 14.6 12 29.9 3.3 38.7 C1.2 41 2.5 43.5 6.4 42.9 C30.9 38.5 51.5 27.7 65.7 11.8 C72.9 3.7 75.5 1.2 83 1.2" />
            </svg>

            <div ref={inputRowRef} className="xt-onb-row">
              <XtworkInvitationClaimOverlay
                state={invitationClaim.state}
                lang={isEn ? "en" : "zh"}
                variant="onboarding"
                announcement={invitationClaim.announcement}
                onCancel={() => invitationClaim.cancel({ restoreFocus: true, announce: true })}
              />
              <textarea
                ref={inputRef}
                rows={1}
                value={prompt}
                placeholder={questionPlaceholder}
                aria-label={questionPlaceholder}
                data-testid="onboarding-composer-input"
                data-slot={mode === "reopened" ? "dialog-action" : undefined}
                disabled={submitting}
                spellCheck={false}
                autoComplete="off"
                className="xt-onb-textarea"
                onChange={handleTextareaChange}
                onPaste={handleTextareaPaste}
                onKeyDown={handleTextareaKeyDown}
                onCompositionStart={() => {
                  composingRef.current = true;
                  setComposing(true);
                  setSuggestionCueDismissed(true);
                  latchQuiet();
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                  setComposing(false);
                }}
              />
            </div>

            {images.length > 0 || files.length > 0 || isPreparingAttachments ? (
              <div
                className="xt-onb-attachments"
                data-testid="onboarding-attachments-list"
              >
                {images.map((image) => (
                  <span
                    key={image.id}
                    className="xt-onb-chip"
                    data-testid={`onboarding-image-chip-${image.id}`}
                  >
                    <img src={image.previewUrl} alt="" className="xt-onb-chip-thumb" />
                    <span className="xt-onb-chip-name">{image.name}</span>
                    <button
                      type="button"
                      className="xt-onb-chip-remove"
                      aria-label={isEn ? `Remove ${image.name}` : `移除 ${image.name}`}
                      onClick={() => {
                        latchQuiet();
                        useComposerDraftStore.getState().removeImage(draftId, image.id);
                      }}
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {files.map((file) => (
                  <span
                    key={file.id}
                    className="xt-onb-chip"
                    data-testid={`onboarding-file-chip-${file.id}`}
                  >
                    <FileTextIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="xt-onb-chip-name">{file.name}</span>
                    <button
                      type="button"
                      className="xt-onb-chip-remove"
                      aria-label={isEn ? `Remove ${file.name}` : `移除 ${file.name}`}
                      onClick={() => {
                        latchQuiet();
                        useComposerDraftStore.getState().removeFile(draftId, file.id);
                      }}
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {isPreparingAttachments ? (
                  <span className="xt-onb-chip" role="status">
                    <Loader2Icon
                      className="size-3.5 shrink-0 motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                    <span>
                      {isEn ? "Preparing image…" : "处理图片中…"}
                    </span>
                  </span>
                ) : null}
              </div>
            ) : null}

            <div className="xt-onb-tools">
              <div className="xt-onb-tools-left">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  data-testid="onboarding-file-input"
                  onChange={handleFileInputChange}
                />
                <button
                  type="button"
                  className="xt-onb-btn xt-onb-add"
                  data-testid="onboarding-attach-btn"
                  disabled={submitting}
                  aria-label={isEn ? "Add attachment" : "添加附件"}
                  onClick={() => {
                    latchQuiet();
                    fileInputRef.current?.click();
                  }}
                >
                  <PlusIcon className="size-5" aria-hidden="true" />
                </button>

                {resolvedModels.canSend ? renderModelMenu(false) : null}
              </div>

              <div className="xt-onb-tools-right">
                {resolvedModels.canSend ? (
                  <button
                    type="button"
                    className="xt-onb-btn xt-onb-send"
                    data-testid="onboarding-send-btn"
                    data-active={canDispatchSend ? "true" : "false"}
                    disabled={!canDispatchSend}
                    aria-label={isEn ? "Send" : "发送"}
                    onClick={handleAttemptSend}
                  >
                    {submitting ? (
                      <Loader2Icon
                        className="size-4 motion-safe:animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <ArrowUpIcon className="size-4" aria-hidden="true" />
                    )}
                  </button>
                ) : needsModelSelection ? (
                  renderModelMenu(true)
                ) : (
                  <button
                    ref={connectButtonRef}
                    type="button"
                    className="xt-onb-btn xt-onb-connect-choice"
                    data-testid="chief-onboarding-connect-btn"
                    data-elevated={hasUserContent ? "true" : "false"}
                    disabled={submitting}
                    onClick={() => {
                      latchQuiet();
                      if (isCompanyInvitationText(prompt)) {
                        const invitationText = prompt;
                        const anchor = measureTextareaCaretAnchor(
                          inputRef.current,
                          inputRowRef.current,
                        );
                        useComposerDraftStore.getState().setPrompt(draftId, "");
                        invitationClaim.submit(invitationText, {
                          triggerEl: connectButtonRef.current,
                          anchor,
                        });
                        return;
                      }
                      if (stripCompanyInvitationIgnoringContextReferences(prompt).matched) {
                        useComposerDraftStore.getState().setPrompt(draftId, "");
                        return;
                      }
                      handleOpenModelSetup(connectButtonRef.current);
                    }}
                  >
                    <span>{connectButtonLabel}</span>
                    <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {hasFeedback ? (
            <div className="xt-onb-feedback">
              {submitting && submittingLabel ? (
                <div
                  role="status"
                  data-testid="chief-onboarding-submitting"
                  className="xt-onb-status-banner"
                >
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <Loader2Icon
                      className="size-4 shrink-0 motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                    <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">
                      {submittingLabel}
                    </span>
                  </span>
                </div>
              ) : null}

              {statusNotice ? (
                <div
                  role="status"
                  data-testid="onboarding-workspace-wait-notice"
                  className="xt-onb-status-banner"
                >
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <Loader2Icon
                      className="size-4 shrink-0 motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                    <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">
                      {statusNotice}
                    </span>
                  </span>
                </div>
              ) : null}

              {submitError ? (
                <div
                  ref={errorAlertRef}
                  data-testid="chief-onboarding-error"
                  role="alert"
                  className="xt-onb-error-banner"
                >
                  <span className="inline-flex min-w-0 flex-1 items-start gap-2">
                    <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">
                      {submitError}
                    </span>
                  </span>
                  {(retrySubmitMode === "send" || onRetrySubmit) && retrySubmitLabel ? (
                    <button
                      ref={retrySubmitButtonRef}
                      type="button"
                      className="xt-onb-btn"
                      data-testid="chief-onboarding-retry-target-btn"
                      disabled={
                        submitting ||
                        !chiefDraft.name.trim() ||
                        (retrySubmitMode === "send" && (!hasUserContent || isPreparingAttachments))
                      }
                      onClick={() => {
                        if (retrySubmitMode === "send") {
                          handleAttemptSend();
                          return;
                        }
                        onRetrySubmit?.();
                      }}
                    >
                      <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                      <span>{retrySubmitLabel}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              {attachmentError ? (
                <div role="alert" className="xt-onb-error-banner">
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
                    <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">
                      {attachmentError}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="xt-onb-chip-remove"
                    aria-label={isEn ? "Dismiss" : "关闭提示"}
                    onClick={() => setAttachmentError(null)}
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              ) : null}

              {invitationClaim.state.phase === "error" ? (
                <XtworkInvitationClaimErrorBanner
                  message={invitationClaim.state.message}
                  lang={isEn ? "en" : "zh"}
                  testId="onboarding-claim-error"
                  variant="onboarding"
                  onRetry={() =>
                    invitationClaim.retry({
                      triggerEl: inputRef.current,
                      anchor: measureTextareaCaretAnchor(inputRef.current, inputRowRef.current),
                    })
                  }
                  onDismiss={() => invitationClaim.dismissError({ restoreFocus: true })}
                />
              ) : null}

              {modelStatus.kind === "error" ? (
                <div
                  role="status"
                  data-testid="onboarding-model-status"
                  data-model-status={modelStatus.kind}
                  className="xt-onb-status-banner"
                >
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
                    <span className="xtwork-cjk-prose min-w-0 flex-1">
                      {modelStatus.summaryText}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="xt-onb-btn"
                    data-testid="onboarding-model-retry-btn"
                    onClick={() => {
                      void refreshModelChannelsState();
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    <span>{isEn ? "Retry" : "重试"}</span>
                  </button>
                </div>
              ) : null}

              {showUnavailableHint ? (
                <div
                  role="status"
                  data-testid="onboarding-model-unavailable-notice"
                  className="xt-onb-status-banner"
                >
                  <span className="xtwork-cjk-prose min-w-0 flex-1">
                    {isEn
                      ? "Your previous model is unavailable. Your draft is kept. Choose an available model before sending."
                      : "原选模型当前不可用，输入内容已保留，请先重新选择可用模型。"}
                  </span>
                </div>
              ) : null}

              {showSelectionRequiredHint ? (
                <div
                  role="status"
                  data-testid="onboarding-model-required-notice"
                  className="xt-onb-status-banner"
                >
                  <span className="xtwork-cjk-prose min-w-0 flex-1">
                    {resolvedModels.options.length > 1
                      ? isEn
                        ? "Multiple models are available. Choose one before sending."
                        : "当前有多个可用模型，请先选择发送目标，输入内容已保留。"
                      : isEn
                        ? "Choose a model before sending. Your draft is kept."
                        : "请先在模型列表中选择发送目标，输入内容已保留。"}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          <div
            className="xt-onb-toy"
            data-testid="onboarding-plush-slot"
            data-plush-quiet={plushQuiet ? "true" : "false"}
          >
            <XtworkBluePlush
              quiet={plushQuiet}
              gazePaused={
                (connectOpen && !connectShowsPlush) ||
                modelMenuOpen ||
                submitting ||
                claimingInvitation
              }
              gazeLayoutKey={connectOpen && connectShowsPlush ? "connect" : "stage"}
            />
          </div>
        </section>
      </main>

      <footer className="xt-onb-footer">
        <button
          type="button"
          className="xt-onb-btn xt-onb-footer-import"
          data-testid="chief-onboarding-legacy-import-btn"
          disabled={submitting}
          onClick={() => {
            latchQuiet();
            invitationClaim.cancel({ restoreFocus: false, announce: false });
            onOpenLegacyImport();
          }}
        >
          {isEn ? "Import chats" : "导入旧版对话"}
        </button>
        <i className="xt-onb-dot" aria-hidden="true" />
        <button
          type="button"
          className="xt-onb-btn xt-onb-customize-btn"
          data-testid="chief-onboarding-customize-btn"
          disabled={submitting}
          aria-label={isEn ? `Customize ${chiefDisplayName}` : `自定义${chiefDisplayName}`}
          title={isEn ? `Customize ${chiefDisplayName}` : `自定义${chiefDisplayName}`}
          onClick={() => {
            latchQuiet();
            invitationClaim.cancel({ restoreFocus: false, announce: false });
            onOpenCustomize();
          }}
        >
          <span className="xt-onb-customize-prefix">{isEn ? "Customize\u00A0" : "自定义"}</span>
          <span className="xt-onb-persona-name" data-testid="chief-onboarding-persona-name">
            {chiefDisplayName}
          </span>
        </button>
      </footer>

      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="onboarding-a11y-status"
        className="sr-only pointer-events-none"
      >
        {a11yAnnouncement}
      </span>

      <XtworkOnboardingConnectDialog
        open={connectOpen}
        onOpenChange={(nextOpen) => {
          setConnectOpen(nextOpen);
          if (!nextOpen) setConnectInitialStep(companyEligible ? "choose" : "personal");
        }}
        chiefDraft={chiefDraft}
        companyEligible={companyEligible}
        channelsState={validChannelsState}
        channelsLoaded={modelStore.loaded}
        channelsLoading={modelStore.loading}
        channelsLoadError={modelStore.loadError}
        stageMode={mode}
        allowPlushGaze={connectShowsPlush}
        preferComposerFocusOnCancel={prompt.trim().length > 0}
        providerEntries={providerEntries}
        selectedModelKey={resolvedModels.selectedOption?.key ?? null}
        initialStep={connectInitialStep}
        modelStatusKind={modelStatus.kind}
        submitting={submitting}
        postSyncFocusRef={inputRef}
        cancelFocusRef={connectReturnFocusRef}
        onChannelsUpdated={() => {
          void refreshOnboardingProviders();
        }}
        onRefreshProviders={refreshOnboardingProviders}
        onSelectModel={handleSelectOnboardingModel}
        onCompanyCompleted={() => {
          if (!draftModelSelection) {
            setSelectionPrompted(true);
          }
          setA11yAnnouncement(
            isEn
              ? "Company models verified. Your draft is unchanged and ready to choose a model."
              : "公司模型验证通过，已保留当前草稿，可在模型列表中选择。",
          );
        }}
        onCompanySynced={() => {
          void refreshOnboardingProviders();
        }}
      />
    </div>
  );
}
