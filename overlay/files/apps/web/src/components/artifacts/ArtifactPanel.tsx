import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import type { ArtifactRecord } from "@t3tools/shared/xtworkArtifacts";
import { ARTIFACT_TYPE_META } from "@t3tools/shared/xtworkArtifacts";
import { ExternalLink, Loader2, X } from "lucide-react";
import { useLocale } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../hooks/useTheme";
import type { RightPanelSurface } from "../../rightPanelStore";
import { Button } from "../ui/button";
import {
  embedArtifact,
  withLanguage,
  type EmbeddedArtifact,
} from "../../vendor/open-artifacts/embed.mjs";
import { ArtifactTypeIcon, openArtifactExternalUrl } from "./XtworkArtifactCard";
import { getArtifactDetail } from "./artifactsClient";
import { useArtifactsStore } from "./artifactsStore";

export function detectChromiumMajorVersion(userAgent: string): number | null {
  const match = /(?:Chrome|Chromium)\/(\d+)/u.exec(userAgent);
  if (!match || typeof match[1] !== "string") return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(major) ? major : null;
}

export function isLegacyWebView2Chromium(userAgent: string): boolean {
  const major = detectChromiumMajorVersion(userAgent);
  return major !== null && major < 110;
}

function artifactUnsavedFlag(saved: {
  readonly state: string | null;
  readonly leaveLosesWork: boolean;
}): boolean {
  return saved.leaveLosesWork === true || saved.state === "unsaved" || saved.state === "saving";
}

export function ArtifactPanel({
  surface,
  threadRef,
  environmentId,
  visible,
  onClose,
}: {
  readonly surface: Extract<RightPanelSurface, { kind: "artifact" }>;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly onClose: () => void;
}) {
  void threadRef;
  void environmentId;
  void visible;
  const { resolvedTheme } = useTheme();
  const locale = useLocale() || "zh-CN";
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const embeddedRef = useRef<EmbeddedArtifact | null>(null);
  const embedKeyRef = useRef<string | null>(null);
  const requestCloseRef = useRef<() => void>(() => undefined);
  const [detailRecord, setDetailRecord] = useState<ArtifactRecord | null>(null);
  const [detailViewUrl, setDetailViewUrl] = useState<string | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [embedFailed, setEmbedFailed] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const unsaved = useArtifactsStore(
    (state) => state.unsavedByArtifactId[surface.artifactId] === true,
  );
  const storeRecord = useArtifactsStore((state) => state.artifactsById[surface.artifactId] ?? null);

  useEffect(() => {
    if (surface.viewUrl) return;
    let cancelled = false;
    getArtifactDetail(surface.artifactId)
      .then((detail) => {
        if (cancelled) return;
        setDetailRecord(detail.artifact);
        if (detail.viewUrl) {
          setDetailViewUrl(detail.viewUrl);
        } else {
          setDetailFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setDetailFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [surface.artifactId, surface.viewUrl]);

  const viewUrl = surface.viewUrl ?? detailViewUrl;
  const legacyWebView =
    typeof navigator !== "undefined" && isLegacyWebView2Chromium(navigator.userAgent);

  const requestClose = () => {
    if (unsaved && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onClose();
  };
  requestCloseRef.current = requestClose;

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !viewUrl || legacyWebView) return;
    const key = `${surface.artifactId}|${viewUrl}`;
    if (embeddedRef.current && embedKeyRef.current === key) return;
    embedKeyRef.current = key;
    embeddedRef.current?.destroy();
    embeddedRef.current = null;
    try {
      const embedded = embedArtifact(iframe, {
        url: withLanguage(viewUrl, locale),
        agentName: "小瞳",
        harness: "xtwork",
        toolbar: true,
        switcher: true,
        theme: { scheme: resolvedTheme },
        language: locale,
        onOpenBrowser: openArtifactExternalUrl,
        onOpenExternal: openArtifactExternalUrl,
        onSaved: (saved) => {
          useArtifactsStore.getState().setUnsaved(surface.artifactId, artifactUnsavedFlag(saved));
        },
        onPlace: ({ hash }) => {
          useArtifactsStore.getState().setPlace(surface.artifactId, hash);
        },
        onClose: () => {
          requestCloseRef.current();
        },
        onError: () => {
          setEmbedFailed(true);
        },
      });
      embeddedRef.current = embedded;
      const savedHash = useArtifactsStore.getState().placeByArtifactId[surface.artifactId];
      if (typeof savedHash === "string" && savedHash.length > 0) {
        embedded.goto(savedHash);
      }
    } catch {
      setEmbedFailed(true);
    }
  }, [viewUrl, surface.artifactId, locale, resolvedTheme, legacyWebView]);

  useEffect(() => {
    return () => {
      embeddedRef.current?.destroy();
      embeddedRef.current = null;
      embedKeyRef.current = null;
    };
  }, []);

  useEffect(() => {
    embeddedRef.current?.setTheme({ scheme: resolvedTheme });
  }, [resolvedTheme]);

  useEffect(() => {
    embeddedRef.current?.setLanguage(locale);
  }, [locale]);

  const record = detailRecord ?? storeRecord;
  const meta = ARTIFACT_TYPE_META[surface.artifactType as keyof typeof ARTIFACT_TYPE_META];
  const title = record?.title ?? surface.title;
  const displayType = meta ? `${meta.labelZh} · ${meta.labelEn}` : surface.artifactType;
  const showConfirmBar = confirmClose && unsaved;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" data-artifact-panel>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-2.5">
        <span className="flex size-5 shrink-0 items-center justify-center text-foreground/80">
          <ArtifactTypeIcon artifactType={surface.artifactType} className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {title}
        </span>
        {unsaved ? <span className="shrink-0 text-2xs text-warning">未保存</span> : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label="在系统浏览器打开"
          disabled={!viewUrl}
          onClick={() => {
            if (viewUrl) openArtifactExternalUrl(viewUrl);
          }}
        >
          <ExternalLink className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label="关闭产物面板"
          onClick={requestClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {showConfirmBar ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning/10 px-3 py-2">
          <span className="min-w-0 flex-1 text-xs text-foreground">
            此作品有未保存的修改，直接关闭可能丢失内容。
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmClose(false)}>
            继续编辑
          </Button>
          <Button
            type="button"
            size="xs"
            variant="destructive"
            onClick={() => {
              setConfirmClose(false);
              onClose();
            }}
          >
            仍然关闭
          </Button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {legacyWebView ? (
          <div className="flex size-full items-center justify-center p-4">
            <div className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-border/70 bg-muted/20 p-4">
              <div className="flex items-center gap-2">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-foreground/80">
                  <ArtifactTypeIcon artifactType={surface.artifactType} className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">{title}</div>
                  <div className="text-2xs text-muted-foreground">{displayType}</div>
                </div>
              </div>
              {record?.rootPath ? (
                <div className="break-all font-mono text-2xs text-muted-foreground">
                  {record.rootPath}
                </div>
              ) : null}
              {record?.validationSummary ? (
                <div className="text-2xs text-muted-foreground">{record.validationSummary}</div>
              ) : null}
              <p className="text-xs leading-relaxed text-muted-foreground">
                当前 Windows WebView2
                内核版本较低，为保证编辑体验，请在系统浏览器中打开此作品。
              </p>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={!viewUrl}
                onClick={() => {
                  if (viewUrl) openArtifactExternalUrl(viewUrl);
                }}
              >
                <ExternalLink className="size-3.5" />
                在系统浏览器中打开
              </Button>
            </div>
          </div>
        ) : embedFailed || detailFailed ? (
          <div className="flex size-full items-center justify-center p-4">
            <div className="flex w-full max-w-sm flex-col items-start gap-3 rounded-xl border border-border/70 bg-muted/20 p-4">
              <p className="text-xs leading-relaxed text-muted-foreground">
                产物编辑器暂未就绪，请尝试在系统浏览器中打开。
              </p>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={!viewUrl}
                onClick={() => {
                  if (viewUrl) openArtifactExternalUrl(viewUrl);
                }}
              >
                <ExternalLink className="size-3.5" />
                在系统浏览器中打开
              </Button>
            </div>
          </div>
        ) : viewUrl ? (
          <iframe ref={iframeRef} className="size-full border-0 bg-background" title={surface.title} />
        ) : (
          <div className="flex size-full items-center justify-center">
            <Loader2 className="size-4 text-muted-foreground motion-safe:animate-spin" />
          </div>
        )}
      </div>
    </div>
  );
}
