import { useCallback, useEffect, useRef, useState } from "react";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import xtworkScrollbarsCssRaw from "../xtwork/xtworkScrollbars.css?raw";
import xtworkScrollbarsCoreRaw from "../xtwork/xtworkScrollbarsCore.mjs?raw";
import {
  callPluginView,
  dispatchPluginInsertContext,
  dispatchPluginsChanged,
  dispatchToggleTodoDock,
  fetchPluginViewHtml,
  listPlugins,
  openPluginPanel,
  pluginsChangedEvent,
  pluginViewsNotifyEvent,
  setPluginEnabled,
  setPluginFolder,
} from "./pluginClient";
import { usePluginDockStore } from "./pluginDockStore";
import { registerPluginContextItem, resolveAndCachePluginContext } from "./pluginContext";
import { openAssignTaskDialog } from "../leader/leaderDirectoryStore";
import { leaderRequest, type LeaderTaskListResponse } from "../leader/leaderTypes";

const CHANNEL = "xtwork:plugin-view";
const BUNDLED_SCROLLBAR_PLUGIN_IDS = new Set(["todo", "calendar", "obsidian"]);
const SAFE_PLUGIN_SCROLLBAR_CSS = xtworkScrollbarsCssRaw.replace(/<\/style/gi, "<\\/style");
const SAFE_PLUGIN_SCROLLBAR_JS = xtworkScrollbarsCoreRaw
  .replaceAll("export function ", "function ")
  .replace(/<\/script/gi, "<\\/script");

export function withBundledPluginScrollbars(rawHtml: string, pluginId: string): string {
  if (!BUNDLED_SCROLLBAR_PLUGIN_IDS.has(pluginId)) return rawHtml;
  const styleBlock = `<style id="xtwork-scrollbars-css">\n${SAFE_PLUGIN_SCROLLBAR_CSS}\n</style>`;
  const scriptBlock = `<script id="xtwork-scrollbars-js">\n(() => {\n${SAFE_PLUGIN_SCROLLBAR_JS}\ninstallXtworkScrollbars(document);\n})();\n</script>`;
  let next = rawHtml;
  const headClose = next.search(/<\/head>/i);
  if (headClose !== -1) {
    next = `${next.slice(0, headClose)}${styleBlock}\n${next.slice(headClose)}`;
  } else {
    const styleClose = next.search(/<\/style>/i);
    if (styleClose !== -1) {
      const insertAt = styleClose + "</style>".length;
      next = `${next.slice(0, insertAt)}\n${styleBlock}${next.slice(insertAt)}`;
    } else {
      next = `${styleBlock}\n${next}`;
    }
  }
  const bodyClose = next.search(/<\/body>/i);
  if (bodyClose !== -1) {
    next = `${next.slice(0, bodyClose)}${scriptBlock}\n${next.slice(bodyClose)}`;
  } else {
    next = `${next}\n${scriptBlock}`;
  }
  return next;
}

export interface PluginHostThemeTokens {
  readonly background?: string;
  readonly card?: string;
  readonly foreground?: string;
  readonly mutedForeground?: string;
  readonly border?: string;
  readonly primary?: string;
  readonly primaryForeground?: string;
  readonly ring?: string;
  readonly accent?: string;
  readonly accentForeground?: string;
  readonly destructive?: string;
  readonly radius?: string;
}

function currentTheme(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark")
    ? "dark"
    : "light";
}

function currentIconStyle(): "solid-tint" | "outline" {
  return typeof document !== "undefined" &&
    document.documentElement.dataset.xtworkIconStyle === "outline"
    ? "outline"
    : "solid-tint";
}

function readCssToken(style: CSSStyleDeclaration, name: string): string | undefined {
  const value = style.getPropertyValue(name).trim();
  return value.length > 0 ? value : undefined;
}

export function readHostThemeTokens(): PluginHostThemeTokens {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
    return {};
  }
  const style = getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  const map: ReadonlyArray<readonly [keyof PluginHostThemeTokens, string]> = [
    ["background", "--background"],
    ["card", "--card"],
    ["foreground", "--foreground"],
    ["mutedForeground", "--muted-foreground"],
    ["border", "--border"],
    ["primary", "--primary"],
    ["primaryForeground", "--primary-foreground"],
    ["ring", "--ring"],
    ["accent", "--accent"],
    ["accentForeground", "--accent-foreground"],
    ["destructive", "--destructive"],
    ["radius", "--radius"],
  ];
  for (const [key, cssVar] of map) {
    const val = readCssToken(style, cssVar);
    if (val !== undefined) {
      tokens[key] = val;
    }
  }
  return tokens;
}

function withInitialHostTheme(rawHtml: string): string {
  const theme = currentTheme();
  const iconStyle = currentIconStyle();
  const tokens = readHostThemeTokens();
  const vars: string[] = [`color-scheme:${theme}`];
  const isPlainColor = (v: string | undefined): v is string =>
    Boolean(v && !/gradient\(|url\(/i.test(v));
  const bg = isPlainColor(tokens.card) ? tokens.card : isPlainColor(tokens.background) ? tokens.background : undefined;
  if (bg) vars.push(`--bg:${bg}`);
  if (isPlainColor(tokens.foreground)) vars.push(`--ink:${tokens.foreground}`);
  if (isPlainColor(tokens.mutedForeground)) vars.push(`--muted:${tokens.mutedForeground}`);
  if (isPlainColor(tokens.border)) vars.push(`--line:${tokens.border}`);
  if (isPlainColor(tokens.primary)) vars.push(`--accent:${tokens.primary}`);
  if (isPlainColor(tokens.primaryForeground)) vars.push(`--accent-fg:${tokens.primaryForeground}`);
  const iconAccent = isPlainColor(tokens.ring)
    ? tokens.ring
    : isPlainColor(tokens.primary)
      ? tokens.primary
      : undefined;
  if (iconAccent) vars.push(`--icon-accent:${iconAccent}`);
  if (isPlainColor(tokens.destructive)) vars.push(`--danger:${tokens.destructive}`);
  if (tokens.radius) vars.push(`--radius:${tokens.radius}`);
  return rawHtml.replace(
    /<html\b(?![^>]*data-theme=)/i,
    `<html data-theme="${theme}" data-icon-style="${iconStyle}" style="${vars.join(";").replaceAll('"', "'")}"`,
  );
}

export function PluginViewFrame({
  pluginId,
  viewId,
  title,
  pointerEventsDisabled = false,
  onEscape,
}: {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly pointerEventsDisabled?: boolean | undefined;
  readonly onEscape?: (() => void) | undefined;
}) {
  const calendarEnabled = usePluginDockStore((state) =>
    pluginId === "todo" && state.catalog.some((entry) => entry.pluginId === "calendar"),
  );
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const loading = html === null && error === null;
  const showSkeleton = useDelayedBusy(loading, { delayMs: 250, minVisibleMs: 400 });

  const postToFrame = useCallback((payload: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage({ channel: CHANNEL, ...payload }, "*");
  }, []);

  useEffect(() => {
    if (pluginId === "todo") postToFrame({ calendarEnabled });
  }, [calendarEnabled, pluginId, postToFrame]);

  const postThemeSync = useCallback(() => {
    postToFrame({
      theme: currentTheme(),
      iconStyle: currentIconStyle(),
      tokens: readHostThemeTokens(),
    });
  }, [postToFrame]);

  useEffect(() => {
    const controller = new AbortController();
    setHtml(null);
    setError(null);
    void fetchPluginViewHtml(pluginId, viewId, controller.signal)
      .then((content) => {
        if (!controller.signal.aborted) {
          setHtml(content);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "无法加载插件视图");
        }
      });
    return () => {
      controller.abort();
    };
  }, [pluginId, viewId, reloadTick]);

  useEffect(() => {
    let active = true;
    let openingExternal = false;

    async function handleMessage(event: MessageEvent) {
      const frame = iframeRef.current?.contentWindow;
      const request = event.data;
      if (!frame || event.source !== frame || request?.channel !== CHANNEL) return;

      const reply = (payload: Record<string, unknown>) => {
        if (active && frame === iframeRef.current?.contentWindow) {
          frame.postMessage(
            {
              channel: CHANNEL,
              ...(request.id !== undefined ? { id: request.id } : {}),
              ...payload,
            },
            "*",
          );
        }
      };

      if (request.type === "hello") {
        const theme = currentTheme();
        const iconStyle = currentIconStyle();
        const tokens = readHostThemeTokens();
        reply({ theme, iconStyle, tokens, calendarEnabled, value: { pluginId, viewId, theme, iconStyle, tokens } });
        return;
      }

      if (request.type === "openCalendar" && calendarEnabled) {
        if (typeof request.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(request.date)) return;
        const day = Date.parse(request.date + "T00:00:00");
        if (!Number.isFinite(day)) return;
        const store = usePluginDockStore.getState();
        if (store.modalPanel?.pluginId === "todo") store.closeModal();
        usePluginDockStore.setState({ calendarFocusDay: day });
        openPluginPanel("calendar");
        return;
      }

      if (request.type === "call") {
        if (typeof request.method !== "string" || request.method.length === 0) {
          reply({ error: "Invalid plugin method." });
          return;
        }
        try {
          const value = await callPluginView(pluginId, request.method, request.input ?? {});
          reply({ value });
        } catch (cause) {
          reply({ error: cause instanceof Error ? cause.message : "插件调用失败" });
        }
        return;
      }

      if (request.type === "openExternal") {
        const open = window.desktopBridge?.openPluginExternal;
        const raw = request.url;
        if (
          !open || openingExternal || event.origin !== "null" || !navigator.userActivation?.isActive ||
          typeof raw !== "string" || raw.length > 4096 || /[\\\s]/u.test(raw)
        ) {
          reply({ error: "请在插件中点击链接以打开浏览器。" });
          return;
        }
        openingExternal = true;
        try {
          const url = new URL(raw);
          const plugin = (await listPlugins()).find((entry) => entry.pluginId === pluginId);
          if (
            !active || frame !== iframeRef.current?.contentWindow ||
            !plugin?.enabled || plugin.state === "failed" ||
            !plugin.views?.some((view) => view.id === viewId) ||
            !plugin.grantedCapabilities.includes("openExternal") ||
            url.protocol !== "https:" || url.username || url.password ||
            !plugin.permissions?.externalOrigins?.includes(url.origin)
          ) {
            reply({ error: "未授权此插件打开该网址。" });
            return;
          }
          reply({ value: { opened: await open(pluginId, url.origin, url.href) } });
        } catch {
          reply({ error: "无法打开外部链接。" });
        } finally {
          openingExternal = false;
        }
        return;
      }

      if (request.type === "pickFolder") {
        try {
          const folderPath = await window.desktopBridge?.pickFolder?.();
          if (!folderPath) {
            reply({ value: { cancelled: true } });
            return;
          }
          const updated = await setPluginFolder(pluginId, folderPath);
          if (!updated.enabled) {
            await setPluginEnabled(pluginId, true, false);
          }
          dispatchPluginsChanged();
          reply({ value: { cancelled: false, path: folderPath } });
        } catch (cause) {
          reply({ error: cause instanceof Error ? cause.message : "文件夹授权失败" });
        }
        return;
      }

      if (request.type === "insertContext") {
        const kind = typeof request.kind === "string" ? request.kind.trim() : "";
        const itemId = typeof request.itemId === "string" ? request.itemId.trim() : "";
        const label = typeof request.label === "string" ? request.label.trim() : "";
        if (!kind || !itemId || !label || kind.length > 48 || itemId.length > 200 || label.length > 240) {
          reply({ error: "Invalid context payload." });
          return;
        }
        registerPluginContextItem({ pluginId, kind, id: itemId, label });
        void resolveAndCachePluginContext(
          kind,
          toKindScopedComposerContextId(kind, itemId),
          label,
        );
        dispatchPluginInsertContext({ pluginId, kind, id: itemId, label });
        reply({ value: { inserted: true } });
        return;
      }

      if (request.type === "assignTask") {
        const title = typeof request.title === "string" ? request.title.trim() : "";
        const todoItemId = typeof request.todoItemId === "string" ? request.todoItemId.trim() : "";
        const description = typeof request.description === "string" ? request.description.trim() : "";
        const rawTags = Array.isArray(request.tags) ? request.tags : [];
        const tags = rawTags
          .filter((item: unknown): item is string => typeof item === "string")
          .map((item: string) => item.trim())
          .filter((item: string) => item.length > 0 && item.length <= 40)
          .slice(0, 12);
        if (!title || title.length > 200 || todoItemId.length > 200 || description.length > 4000) {
          reply({ error: "Invalid task payload." });
          return;
        }
        openAssignTaskDialog({
          ...(todoItemId ? { todoItemId } : {}),
          title,
          ...(description ? { description } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        });
        reply({ value: { opened: true } });
        return;
      }

      if (request.type === "listLeaderTasks") {
        if (pluginId !== "todo") {
          reply({ error: "Task status query is restricted to the todo plugin." });
          return;
        }
        if (typeof window === "undefined" || !window.desktopBridge) {
          reply({ value: { tasks: [] } });
          return;
        }
        try {
          const data = await leaderRequest<LeaderTaskListResponse>("tasks");
          const tasks = Array.isArray(data.tasks)
            ? data.tasks
                .filter((task) => typeof task.todoItemId === "string" && task.todoItemId.length > 0)
                .map((task) => ({
                  id: task.id,
                  todoItemId: task.todoItemId,
                  leaderId: task.leaderId,
                  leaderName: task.leaderName,
                  status: task.status,
                  blockedReason: task.blockedReason,
                  updatedAt: task.updatedAt,
                }))
            : [];
          reply({ value: { tasks } });
        } catch (cause) {
          reply({
            error: cause instanceof Error ? cause.message : "Failed to list leader tasks.",
          });
        }
        return;
      }

      if (request.type === "shortcut") {
        if (request.action === "toggleTodoDock") {
          dispatchToggleTodoDock();
        }
        return;
      }

      if (request.type === "escape") {
        onEscapeRef.current?.();
      }
    }

    const onViewsNotify = (event: Event) => {
      const detail = (event as CustomEvent<{ pluginId?: string } | undefined>).detail;
      if (!detail?.pluginId || detail.pluginId === pluginId) {
        postToFrame({ type: "notify" });
      }
    };

    const onPluginsChanged = () => {
      postToFrame({ type: "notify" });
    };

    const onLeadersChanged = () => {
      if (pluginId === "todo") {
        postToFrame({ type: "notify" });
      }
    };

    const observer =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(() => {
            postThemeSync();
          })
        : null;
    if (observer && typeof document !== "undefined") {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          "class",
          "style",
          "data-theme-id",
          "data-xtwork-theme-tokens",
          "data-xtwork-icon-style",
        ],
      });
    }

    window.addEventListener("message", handleMessage);
    window.addEventListener(pluginViewsNotifyEvent, onViewsNotify);
    window.addEventListener(pluginsChangedEvent, onPluginsChanged);
    window.addEventListener("xtwork:leaders-changed", onLeadersChanged);
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener("message", handleMessage);
      window.removeEventListener(pluginViewsNotifyEvent, onViewsNotify);
      window.removeEventListener(pluginsChangedEvent, onPluginsChanged);
      window.removeEventListener("xtwork:leaders-changed", onLeadersChanged);
    };
  }, [calendarEnabled, pluginId, viewId, postToFrame, postThemeSync]);

  if (error !== null) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
        <p role="alert" className="text-destructive">
          {error}
        </p>
        <Button size="sm" variant="outline" onClick={() => setReloadTick((tick) => tick + 1)}>
          重试
        </Button>
      </div>
    );
  }

  if (html === null) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-4" role="status" aria-label="正在加载插件界面…">
        <span className="sr-only">正在加载插件界面…</span>
        {showSkeleton ? (
          <>
            <div className="flex items-center gap-2">
              <div className="size-6 shrink-0 rounded-md bg-muted/70 motion-safe:animate-pulse" />
              <div className="h-3 w-24 rounded-full bg-muted/70 motion-safe:animate-pulse" />
              <div className="ml-auto h-3 w-10 rounded-full bg-muted/50 motion-safe:animate-pulse" />
            </div>
            <div className="h-8 rounded-lg bg-muted/50 motion-safe:animate-pulse" />
            <div className="flex flex-col gap-2 pt-1">
              <div className="h-16 rounded-xl bg-muted/40 motion-safe:animate-pulse" />
              <div className="h-16 rounded-xl bg-muted/40 motion-safe:animate-pulse" />
              <div className="h-16 rounded-xl bg-muted/40 motion-safe:animate-pulse" />
            </div>
          </>
        ) : null}
      </div>
    );
  }

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts allow-forms"
      srcDoc={withBundledPluginScrollbars(withInitialHostTheme(html), pluginId)}
      className={cn(
        "min-h-0 w-full flex-1 border-0",
        pointerEventsDisabled && "pointer-events-none",
      )}
      onLoad={postThemeSync}
    />
  );
}
