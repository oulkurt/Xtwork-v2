import {
  buildServerInputFromMarketplace,
  formatArgsString,
  formatKeyValueLines,
  isSensitiveMcpKey,
  KEEP_MCP_SECRET_SENTINEL,
  parseArgsString,
  parseKeyValueLines,
  parseMcpServersJson,
  type XtworkMcpCatalogSnapshot,
  type XtworkMcpConnectionState,
  type XtworkMcpLocalDetectedServer,
  type XtworkMcpMarketplaceItem,
  type XtworkMcpMarketplaceSnapshot,
  type XtworkMcpOAuthState,
  type XtworkMcpParsedServerEntry,
  type XtworkMcpRemoteTransport,
  type XtworkMcpResourceReadResult,
  type XtworkMcpServerInput,
  type XtworkMcpServerSnapshot,
} from "@t3tools/shared/xtworkMcp";
import {
  AlertTriangleIcon,
  BanIcon,
  BookOpenIcon,
  BracesIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardListIcon,
  ClipboardPasteIcon,
  DatabaseIcon,
  DownloadIcon,
  FileTextIcon,
  GlobeIcon,
  HardDriveIcon,
  ImportIcon,
  InfoIcon,
  KeyRoundIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldCheckIcon,
  StarIcon,
  StoreIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelMcpOAuth,
  createMcpServer,
  deleteMcpServer,
  exportMcpConfig,
  fetchLocalMcpConfigs,
  fetchMcpCatalog,
  fetchMcpMarketplace,
  getMcpErrorMessage,
  importLocalMcpConfigs,
  importMcpServers,
  readMcpResource,
  reconnectMcpServer,
  refreshMcpCatalog,
  revokeMcpOAuth,
  startMcpOAuth,
  subscribeMcpEvents,
  toggleMcpTool,
  updateMcpServer,
} from "../../lib/xtworkMcpApi";
import { cn } from "../../lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import "../xtwork/xtworkMotion.css";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer } from "./settingsLayout";

type MainTab = "installed" | "marketplace";
type ImportMode = "json" | "local";
type SecretAction = "keep" | "replace" | "remove";
type TransportKindChoice = "stdio" | "remote";

type ResourcePreviewEntry =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly result: XtworkMcpResourceReadResult }
  | { readonly status: "error"; readonly message: string };

type ServerDraft = {
  mode: "add" | "edit";
  serverId?: string;
  name: string;
  description: string;
  enabled: boolean;
  transportKind: TransportKindChoice;
  command: string;
  args: string;
  cwd: string;
  env: string;
  url: string;
  remoteTransport: XtworkMcpRemoteTransport;
  headers: string;
  requiresOAuth: boolean;
  startupTimeoutSec: string;
  toolTimeoutSec: string;
  envSecretActions: Readonly<Record<string, SecretAction>>;
  envSecretValues: Readonly<Record<string, string>>;
  headerSecretActions: Readonly<Record<string, SecretAction>>;
  headerSecretValues: Readonly<Record<string, string>>;
};

type DetectedGroup = {
  readonly key: string;
  readonly source: XtworkMcpLocalDetectedServer["source"];
  readonly sourcePath: string;
  readonly entries: readonly XtworkMcpLocalDetectedServer[];
};

const CONNECTION_BADGES: Readonly<Record<string, { readonly label: string; readonly variant: "success" | "info" | "warning" | "error" | "outline" | "secondary" }>> = {
  connected: { label: "已连接", variant: "success" },
  connecting: { label: "连接中", variant: "info" },
  needs_auth: { label: "需要授权", variant: "warning" },
  error: { label: "连接错误", variant: "error" },
  disconnected: { label: "未连接", variant: "outline" },
  disabled: { label: "已停用", variant: "secondary" },
};

const TRANSPORT_BADGE_LABELS: Readonly<Record<string, string>> = {
  stdio: "stdio",
  "streamable-http": "Streamable HTTP",
  sse: "SSE",
};

const IMPORT_SOURCE_LABELS: Readonly<Record<string, string>> = {
  alma: "Alma",
  "claude-code": "Claude Code",
  cursor: "Cursor",
};

function connectionBadge(status: XtworkMcpConnectionState["status"]) {
  return CONNECTION_BADGES[status] ?? { label: status, variant: "outline" as const };
}

function oauthPresentation(oauth: XtworkMcpOAuthState): {
  readonly label: string;
  readonly variant: "success" | "info" | "warning" | "error" | "outline" | "secondary";
  readonly detail?: string;
} {
  switch (oauth.status) {
    case "authorized": {
      const parts: string[] = [];
      if (typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt)) {
        const date = new Date(oauth.expiresAt);
        parts.push(`有效期至 ${date.toLocaleString("zh-CN", { hour12: false })}`);
      }
      if (typeof oauth.scope === "string" && oauth.scope.length > 0) {
        parts.push(`范围 ${oauth.scope}`);
      }
      return {
        label: "已授权",
        variant: "success",
        ...(parts.length > 0 ? { detail: parts.join(" · ") } : {}),
      };
    }
    case "needs_reauth":
      return {
        label: "需要重新授权",
        variant: "warning",
        ...(typeof oauth.error === "string" && oauth.error.length > 0 ? { detail: oauth.error } : {}),
      };
    case "authorizing":
      return { label: "授权中，请在浏览器完成授权", variant: "info" };
    case "error":
      return {
        label: "授权错误",
        variant: "error",
        ...(typeof oauth.error === "string" && oauth.error.length > 0 ? { detail: oauth.error } : {}),
      };
    case "not_authorized":
      return {
        label: "尚未授权",
        variant: "warning",
        ...(typeof oauth.message === "string" && oauth.message.length > 0 ? { detail: oauth.message } : {}),
      };
    default:
      return { label: "未授权", variant: "outline" };
  }
}

function shouldShowOAuthRow(server: XtworkMcpServerSnapshot): boolean {
  if (server.config.transport.type !== "remote") return false;
  return (
    server.config.transport.requiresOAuth ||
    server.oauth.status !== "no_auth" ||
    server.connection.status === "needs_auth"
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isOpenableExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

function detectedEntryHasSecrets(entry: XtworkMcpLocalDetectedServer): boolean {
  if ((entry as { readonly hasRedactedSecrets?: boolean }).hasRedactedSecrets === true) {
    return true;
  }
  const transport = entry.input.transport;
  if (transport?.type === "stdio") {
    return (
      (transport.secretEnvKeys?.length ?? 0) > 0 ||
      Object.keys(transport.env ?? {}).some((key) => isSensitiveMcpKey(key))
    );
  }
  if (transport?.type === "remote") {
    return (
      (transport.secretHeaderKeys?.length ?? 0) > 0 ||
      (transport.secretParamKeys?.length ?? 0) > 0 ||
      Object.keys(transport.headers ?? {}).some((key) => isSensitiveMcpKey(key))
    );
  }
  return false;
}

function mergeServerIntoSnapshot(
  snapshot: XtworkMcpCatalogSnapshot,
  server: XtworkMcpServerSnapshot,
): XtworkMcpCatalogSnapshot {
  const exists = snapshot.servers.some((entry) => entry.config.id === server.config.id);
  const servers = exists
    ? snapshot.servers.map((entry) => (entry.config.id === server.config.id ? server : entry))
    : [...snapshot.servers, server];
  const connectedCount = servers.filter((entry) => entry.connection.status === "connected").length;
  const activeToolCount = servers.reduce(
    (total, entry) =>
      total +
      (entry.config.enabled ? entry.tools.filter((tool) => tool.enabled !== false).length : 0),
    0,
  );
  return {
    ...snapshot,
    servers,
    connectedCount,
    activeToolCount,
    updatedAt: server.config.updatedAt,
  };
}

function matchesServerQuery(server: XtworkMcpServerSnapshot, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) return true;
  if (server.config.name.toLowerCase().includes(normalizedQuery)) return true;
  if ((server.config.description ?? "").toLowerCase().includes(normalizedQuery)) return true;
  return server.tools.some(
    (tool) =>
      tool.name.toLowerCase().includes(normalizedQuery) ||
      tool.projectedName.toLowerCase().includes(normalizedQuery),
  );
}

function buildDraftFromServer(server: XtworkMcpServerSnapshot): ServerDraft {
  const { config } = server;
  const keepActions: Record<string, SecretAction> = {};
  if (config.transport.type === "stdio") {
    for (const key of config.transport.secretEnvKeys) {
      keepActions[key] = "keep";
    }
    return {
      mode: "edit",
      serverId: config.id,
      name: config.name,
      description: config.description ?? "",
      enabled: config.enabled,
      transportKind: "stdio",
      command: config.transport.command,
      args: formatArgsString(config.transport.args),
      cwd: config.transport.cwd ?? "",
      env: formatKeyValueLines(config.transport.env, "="),
      url: "",
      remoteTransport: "streamable-http",
      headers: "",
      requiresOAuth: false,
      startupTimeoutSec: String(config.startupTimeoutSec),
      toolTimeoutSec: String(config.toolTimeoutSec),
      envSecretActions: keepActions,
      envSecretValues: {},
      headerSecretActions: {},
      headerSecretValues: {},
    };
  }
  const headerActions: Record<string, SecretAction> = {};
  for (const key of config.transport.secretHeaderKeys) {
    headerActions[key] = "keep";
  }
  return {
    mode: "edit",
    serverId: config.id,
    name: config.name,
    description: config.description ?? "",
    enabled: config.enabled,
    transportKind: "remote",
    command: "",
    args: "",
    cwd: "",
    env: "",
    url: config.transport.url,
    remoteTransport: config.transport.transport,
    headers: formatKeyValueLines(config.transport.headers, ":"),
    requiresOAuth: config.transport.requiresOAuth,
    startupTimeoutSec: String(config.startupTimeoutSec),
    toolTimeoutSec: String(config.toolTimeoutSec),
    envSecretActions: {},
    envSecretValues: {},
    headerSecretActions: headerActions,
    headerSecretValues: {},
  };
}

function emptyDraft(): ServerDraft {
  return {
    mode: "add",
    name: "",
    description: "",
    enabled: true,
    transportKind: "stdio",
    command: "",
    args: "",
    cwd: "",
    env: "",
    url: "",
    remoteTransport: "streamable-http",
    headers: "",
    requiresOAuth: false,
    startupTimeoutSec: "",
    toolTimeoutSec: "",
    envSecretActions: {},
    envSecretValues: {},
    headerSecretActions: {},
    headerSecretValues: {},
  };
}

function buildInputFromDraft(draft: ServerDraft): { readonly ok: true; readonly input: XtworkMcpServerInput } | { readonly ok: false; readonly error: string } {
  const name = draft.name.trim();
  if (name.length === 0) {
    return { ok: false, error: "请填写服务器名称。" };
  }
  const startupTimeoutSec = Number.parseInt(draft.startupTimeoutSec.trim(), 10);
  const toolTimeoutSec = Number.parseInt(draft.toolTimeoutSec.trim(), 10);

  const base = {
    name,
    ...(draft.description.trim().length > 0
      ? { description: draft.description.trim() }
      : draft.mode === "edit"
        ? { description: "" }
        : {}),
    enabled: draft.enabled,
    ...(Number.isFinite(startupTimeoutSec) && startupTimeoutSec > 0
      ? { startupTimeoutSec }
      : {}),
    ...(Number.isFinite(toolTimeoutSec) && toolTimeoutSec > 0 ? { toolTimeoutSec } : {}),
  };

  if (draft.transportKind === "stdio") {
    const command = draft.command.trim();
    if (command.length === 0) {
      return { ok: false, error: "请填写本地命令。" };
    }
    const envParsed = parseKeyValueLines(draft.env, "=");
    if (!envParsed.ok) {
      return { ok: false, error: `环境变量格式错误：${envParsed.error}` };
    }
    const env: Record<string, string> = {};
    for (const entry of envParsed.entries) {
      env[entry.key] = entry.value;
    }
    for (const [key, action] of Object.entries(draft.envSecretActions)) {
      if (action === "keep") {
        env[key] = KEEP_MCP_SECRET_SENTINEL;
      } else if (action === "replace") {
        const value = draft.envSecretValues[key] ?? "";
        if (value.trim().length === 0) {
          return { ok: false, error: `请为密钥 ${key} 填写新的值，或选择「移除」。` };
        }
        env[key] = value;
      }
    }
    const activeEnvSecretKeys = Object.entries(draft.envSecretActions)
      .filter(([, action]) => action === "keep" || action === "replace")
      .map(([key]) => key);
    return {
      ok: true,
      input: {
        ...base,
        transport: {
          type: "stdio",
          command,
          args: parseArgsString(draft.args),
          ...(draft.cwd.trim().length > 0 ? { cwd: draft.cwd.trim() } : {}),
          env,
          secretEnvKeys: activeEnvSecretKeys,
        },
      },
    };
  }

  const url = draft.url.trim();
  if (url.length === 0) {
    return { ok: false, error: "请填写远程服务 URL。" };
  }
  if (!isValidHttpUrl(url)) {
    return { ok: false, error: "远程服务 URL 必须是合法的 http 或 https 地址。" };
  }
  const headersParsed = parseKeyValueLines(draft.headers, ":");
  if (!headersParsed.ok) {
    return { ok: false, error: `请求头格式错误：${headersParsed.error}` };
  }
  const headers: Record<string, string> = {};
  for (const entry of headersParsed.entries) {
    headers[entry.key] = entry.value;
  }
  for (const [key, action] of Object.entries(draft.headerSecretActions)) {
    if (action === "keep") {
      headers[key] = KEEP_MCP_SECRET_SENTINEL;
    } else if (action === "replace") {
      const value = draft.headerSecretValues[key] ?? "";
      if (value.trim().length === 0) {
        return { ok: false, error: `请为请求头密钥 ${key} 填写新的值，或选择「移除」。` };
      }
      headers[key] = value;
    }
  }
  const activeHeaderSecretKeys = Object.entries(draft.headerSecretActions)
    .filter(([, action]) => action === "keep" || action === "replace")
    .map(([key]) => key);
  return {
    ok: true,
    input: {
      ...base,
      transport: {
        type: "remote",
        url,
        transport: draft.remoteTransport,
        headers,
        secretHeaderKeys: activeHeaderSecretKeys,
        requiresOAuth: draft.requiresOAuth,
      },
    },
  };
}

function ServerCard({
  server,
  expandedSections,
  onToggleSection,
  resourcePreviews,
  onReadResource,
  expandedSchemas,
  onToggleSchema,
  busyServers,
  busyTools,
  onToggleEnabled,
  onToggleTool,
  onReconnect,
  onEdit,
  onDelete,
  onOAuthStart,
  onOAuthCancel,
  oauthBusy,
  confirmRevokeId,
  onArmRevoke,
  onCancelRevoke,
  onConfirmRevoke,
}: {
  readonly server: XtworkMcpServerSnapshot;
  readonly expandedSections: ReadonlySet<string>;
  readonly onToggleSection: (key: string) => void;
  readonly resourcePreviews: Readonly<Record<string, ResourcePreviewEntry>>;
  readonly onReadResource: (serverId: string, uri: string, force?: boolean) => void;
  readonly expandedSchemas: ReadonlySet<string>;
  readonly onToggleSchema: (key: string) => void;
  readonly busyServers: ReadonlySet<string>;
  readonly busyTools: ReadonlySet<string>;
  readonly onToggleEnabled: (server: XtworkMcpServerSnapshot, enabled: boolean) => void;
  readonly onToggleTool: (server: XtworkMcpServerSnapshot, toolName: string, enabled: boolean) => void;
  readonly onReconnect: (server: XtworkMcpServerSnapshot) => void;
  readonly onEdit: (server: XtworkMcpServerSnapshot) => void;
  readonly onDelete: (server: XtworkMcpServerSnapshot) => void;
  readonly onOAuthStart: (server: XtworkMcpServerSnapshot) => void;
  readonly onOAuthCancel: (server: XtworkMcpServerSnapshot) => void;
  readonly oauthBusy: ReadonlySet<string>;
  readonly confirmRevokeId: string | null;
  readonly onArmRevoke: (serverId: string) => void;
  readonly onCancelRevoke: () => void;
  readonly onConfirmRevoke: (server: XtworkMcpServerSnapshot) => void;
}) {
  const { config, connection } = server;
  const id = config.id;
  const badge = connectionBadge(connection.status);
  const busy = busyServers.has(id);
  const toolsExpanded = expandedSections.has(`${id}:tools`);
  const resourcesExpanded = expandedSections.has(`${id}:resources`);
  const oauthVisible = shouldShowOAuthRow(server);
  const oauth = oauthPresentation(server.oauth);
  const oauthBusyThis = oauthBusy.has(id);
  const transportLabel =
    connection.status === "connected"
      ? TRANSPORT_BADGE_LABELS[connection.negotiatedTransport] ?? connection.negotiatedTransport
      : config.transport.type === "stdio"
        ? "stdio"
        : TRANSPORT_BADGE_LABELS[config.transport.transport] ?? config.transport.transport;
  const endpointLabel =
    config.transport.type === "stdio"
      ? `${config.transport.command}${config.transport.args.length > 0 ? ` ${formatArgsString(config.transport.args)}` : ""}`
      : config.transport.url;
  const resourceTotal = server.resources.length + server.resourceTemplates.length;
  const activeToolCount = server.tools.filter((tool) => tool.enabled !== false).length;

  return (
    <article
      key={id}
      data-testid={`mcp-server-${id}`}
      className="rounded-xl border border-border/60 bg-card/50 p-4 shadow-xs/5 transition-colors hover:border-border/90"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {config.transport.type === "stdio" ? (
            <TerminalIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <GlobeIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <h3
            className={cn(
              "truncate text-sm font-semibold text-foreground",
              !config.enabled && "text-muted-foreground",
            )}
          >
            {config.name}
          </h3>
          <Badge variant={badge.variant} size="sm" data-testid={`mcp-status-${id}`}>
            {connection.status === "connecting" ? (
              <Loader2Icon className="size-3 motion-safe:animate-spin" />
            ) : null}
            {badge.label}
          </Badge>
          <Badge variant="outline" size="sm">
            {transportLabel}
          </Badge>
        </div>
        <Switch
          aria-label={`启用服务器 ${config.name}`}
          checked={config.enabled}
          disabled={busy}
          onCheckedChange={(checked) => onToggleEnabled(server, checked)}
        />
      </div>

      {config.description !== undefined && config.description.length > 0 ? (
        <p
          className={cn(
            "xtwork-cjk-prose mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground",
            !config.enabled && "opacity-75",
          )}
        >
          {config.description}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <code
          title={endpointLabel}
          className="max-w-full truncate rounded-md border border-border/50 bg-muted/50 px-1.5 py-0.5 font-mono"
        >
          {formatMiddleTruncatePath(endpointLabel)}
        </code>
        <span className="xtwork-tabular">
          启动超时 {config.startupTimeoutSec}s · 工具超时 {config.toolTimeoutSec}s
        </span>
      </div>

      {connection.status === "error" ? (
        <div className="mt-3">
          <Alert variant="error" data-testid={`mcp-error-${id}`}>
            <AlertTriangleIcon />
            <AlertTitle>连接失败</AlertTitle>
            <AlertDescription>
              <span className="break-words">{connection.error}</span>
              {connection.stderrTail !== undefined && connection.stderrTail.trim().length > 0 ? (
                <details className="mt-1" data-testid={`mcp-stderr-${id}`}>
                  <summary className="cursor-pointer text-xs font-medium text-foreground">
                    查看进程错误输出
                  </summary>
                  <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-border/50 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">
                    {connection.stderrTail}
                  </pre>
                </details>
              ) : null}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {oauthVisible ? (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/30 px-3 py-2"
          data-testid={`mcp-oauth-${id}`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <KeyRoundIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-xs font-medium text-foreground">OAuth 2.1</span>
            <Badge variant={oauth.variant} size="sm" data-testid={`mcp-oauth-status-${id}`}>
              {oauth.label}
            </Badge>
            {oauth.detail !== undefined ? (
              <span className="truncate text-[11px] text-muted-foreground">{oauth.detail}</span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {server.oauth.status === "authorizing" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                disabled={oauthBusyThis}
                data-testid={`mcp-oauth-cancel-${id}`}
                onClick={() => onOAuthCancel(server)}
              >
                <BanIcon className="size-3.5" />
                取消授权中
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="xtwork-press"
              disabled={oauthBusyThis || server.oauth.status === "authorizing"}
              data-testid={`mcp-oauth-authorize-${id}`}
              onClick={() => onOAuthStart(server)}
            >
              <KeyRoundIcon className="size-3.5" />
              {server.oauth.status === "authorized" || server.oauth.status === "needs_reauth"
                ? "重新授权"
                : "授权"}
            </Button>
            {server.oauth.status === "authorized" || server.oauth.status === "needs_reauth" ? (
              confirmRevokeId === id ? (
                <span className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    className="xtwork-press"
                    disabled={oauthBusyThis}
                    data-testid={`mcp-oauth-confirm-revoke-${id}`}
                    onClick={() => onConfirmRevoke(server)}
                  >
                    确认撤销
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="xtwork-press"
                    disabled={oauthBusyThis}
                    onClick={() => onCancelRevoke()}
                  >
                    取消
                  </Button>
                </span>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-destructive"
                  className="xtwork-press"
                  disabled={oauthBusyThis}
                  data-testid={`mcp-oauth-revoke-${id}`}
                  onClick={() => onArmRevoke(id)}
                >
                  撤销授权
                </Button>
              )
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {config.enabled ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="xtwork-press"
              disabled={busy}
              data-testid={`mcp-reconnect-${id}`}
              onClick={() => onReconnect(server)}
            >
              <RotateCcwIcon className="size-3.5" />
              重连
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="xtwork-press"
            disabled={busy}
            data-testid={`mcp-edit-${id}`}
            onClick={() => onEdit(server)}
          >
            <PencilIcon className="size-3.5" />
            编辑
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost-destructive"
            className="xtwork-press"
            disabled={busy}
            data-testid={`mcp-delete-${id}`}
            onClick={() => onDelete(server)}
          >
            <Trash2Icon className="size-3.5" />
            删除
          </Button>
        </div>
      </div>

      <div className="mt-3 border-t border-border/50 pt-2">
        <button
          type="button"
          aria-expanded={toolsExpanded}
          data-testid={`mcp-tools-toggle-${id}`}
          onClick={() => onToggleSection(`${id}:tools`)}
          className="xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDownIcon
            className={cn("size-3.5 motion-safe:transition-transform duration-150", toolsExpanded && "rotate-180")}
          />
          <ZapIcon className="size-3.5" />
          <span>
            工具 <span className="xtwork-tabular">{activeToolCount}/{server.tools.length}</span>
          </span>
        </button>

        {toolsExpanded ? (
          <div className="xtwork-panel-enter-top space-y-1.5 pb-1 pt-2" data-testid={`mcp-tools-panel-${id}`}>
            {server.tools.length === 0 ? (
              <p className="px-1.5 py-2 text-xs text-muted-foreground">
                {connection.status === "connected" ? "该服务器未提供任何工具。" : "连接后才会列出可用工具。"}
              </p>
            ) : (
              server.tools.map((tool) => {
                const schemaKey = `${id}:${tool.name}`;
                const schemaExpanded = expandedSchemas.has(schemaKey);
                const toolBusy = busyTools.has(schemaKey);
                const enabled = tool.enabled !== false;
                return (
                  <div
                    key={tool.name}
                    data-testid={`mcp-tool-${id}-${tool.name}`}
                    className="rounded-lg border border-border/40 bg-muted/20 px-3 py-2"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-semibold text-foreground">
                            {tool.name}
                          </span>
                          <code className="rounded border border-border/40 bg-background/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {tool.projectedName}
                          </code>
                          {tool.annotations?.readOnlyHint === true ? (
                            <Badge variant="info" size="sm">
                              只读
                            </Badge>
                          ) : null}
                          {tool.annotations?.destructiveHint === true ? (
                            <Badge variant="warning" size="sm">
                              破坏性
                            </Badge>
                          ) : null}
                        </div>
                        {tool.description.length > 0 ? (
                          <p className="xtwork-cjk-prose text-[11px] leading-relaxed text-muted-foreground">
                            {tool.description}
                          </p>
                        ) : null}
                        <button
                          type="button"
                          aria-expanded={schemaExpanded}
                          data-testid={`mcp-tool-schema-toggle-${id}-${tool.name}`}
                          onClick={() => onToggleSchema(schemaKey)}
                          className="xtwork-press inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <ChevronDownIcon
                            className={cn(
                              "size-3 motion-safe:transition-transform duration-150",
                              schemaExpanded && "rotate-180",
                            )}
                          />
                          <BracesIcon className="size-3" />
                          <span>参数结构</span>
                        </button>
                        {schemaExpanded ? (
                          <pre
                            data-testid={`mcp-tool-schema-${id}-${tool.name}`}
                            className="xtwork-panel-enter-top max-h-52 overflow-auto rounded-lg border border-border/50 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
                          >
                            {JSON.stringify(tool.inputSchema, null, 2)}
                          </pre>
                        ) : null}
                      </div>
                      <Switch
                        aria-label={`启用工具 ${tool.name}`}
                        size="sm"
                        checked={enabled}
                        disabled={toolBusy || !config.enabled}
                        data-testid={`mcp-tool-switch-${id}-${tool.name}`}
                        onCheckedChange={(checked) => onToggleTool(server, tool.name, checked)}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : null}

        <div className="pt-1">
          <button
            type="button"
            aria-expanded={resourcesExpanded}
            data-testid={`mcp-resources-toggle-${id}`}
            onClick={() => onToggleSection(`${id}:resources`)}
            className="xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDownIcon
              className={cn(
                "size-3.5 motion-safe:transition-transform duration-150",
                resourcesExpanded && "rotate-180",
              )}
            />
            <DatabaseIcon className="size-3.5" />
            <span>
              资源 <span className="xtwork-tabular">{resourceTotal}</span>
            </span>
          </button>

          {resourcesExpanded ? (
            <div
              className="xtwork-panel-enter-top space-y-1.5 pb-1 pt-2"
              data-testid={`mcp-resources-panel-${id}`}
            >
              {resourceTotal === 0 ? (
                <p className="px-1.5 py-2 text-xs text-muted-foreground">
                  {connection.status === "connected" ? "该服务器未提供任何资源。" : "连接后才会列出可用资源。"}
                </p>
              ) : (
                <>
                  {server.resources.map((resource) => {
                    const previewKey = `${id}|${resource.uri}`;
                    const preview = resourcePreviews[previewKey];
                    return (
                      <div
                        key={resource.uri}
                        data-testid={`mcp-resource-${id}-${resource.uri}`}
                        className="rounded-lg border border-border/40 bg-muted/20 px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                              <span className="text-xs font-medium text-foreground">
                                {resource.title ?? resource.name}
                              </span>
                              {resource.mimeType !== undefined ? (
                                <Badge variant="outline" size="sm">
                                  {resource.mimeType}
                                </Badge>
                              ) : null}
                              {typeof resource.size === "number" ? (
                                <span className="xtwork-tabular text-[10px] text-muted-foreground">
                                  {formatBytes(resource.size)}
                                </span>
                              ) : null}
                            </div>
                            <code className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
                              {resource.uri}
                            </code>
                            {resource.description !== undefined && resource.description.length > 0 ? (
                              <p className="mt-0.5 text-[11px] text-muted-foreground">
                                {resource.description}
                              </p>
                            ) : null}
                          </div>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="xtwork-press"
                            disabled={preview?.status === "loading"}
                            data-testid={`mcp-resource-read-${id}-${resource.uri}`}
                            onClick={() => onReadResource(id, resource.uri)}
                          >
                            {preview?.status === "loading" ? (
                              <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                            ) : null}
                            {preview?.status === "loaded" ? "重新读取" : "预览"}
                          </Button>
                        </div>
                        {preview?.status === "error" ? (
                          <div
                            role="alert"
                            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive"
                          >
                            <span>读取失败：{preview.message}</span>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className="xtwork-press"
                              onClick={() => onReadResource(id, resource.uri, true)}
                            >
                              重试
                            </Button>
                          </div>
                        ) : null}
                        {preview?.status === "loaded" ? (
                          preview.result.kind === "text" ? (
                            <pre
                              data-testid={`mcp-resource-preview-${id}-${resource.uri}`}
                              className="xtwork-panel-enter-top mt-2 max-h-60 overflow-auto rounded-lg border border-border/50 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
                            >
                              {preview.result.text}
                            </pre>
                          ) : (
                            <div
                              data-testid={`mcp-resource-preview-${id}-${resource.uri}`}
                              className="xtwork-panel-enter-top mt-2 flex items-center gap-2 rounded-lg border border-border/50 bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground"
                            >
                              <InfoIcon className="size-3.5 shrink-0" />
                              <span>
                                二进制资源共 {formatBytes(preview.result.byteLength)}，暂不支持预览内容。
                              </span>
                            </div>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                  {server.resourceTemplates.length > 0 ? (
                    <div className="space-y-1 pt-1">
                      <p className="px-1.5 text-[11px] font-medium text-muted-foreground">资源模板</p>
                      {server.resourceTemplates.map((template) => (
                        <div
                          key={template.uriTemplate}
                          className="rounded-lg border border-dashed border-border/50 bg-muted/10 px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="text-xs font-medium text-foreground">
                              {template.title ?? template.name}
                            </span>
                            <Badge variant="outline" size="sm">
                              模板
                            </Badge>
                            {template.mimeType !== undefined ? (
                              <Badge variant="outline" size="sm">
                                {template.mimeType}
                              </Badge>
                            ) : null}
                          </div>
                          <code className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
                            {template.uriTemplate}
                          </code>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function SecretKeyPills({
  keys,
  actions,
  values,
  onActionChange,
  onValueChange,
  testidPrefix,
}: {
  readonly keys: readonly string[];
  readonly actions: Readonly<Record<string, SecretAction>>;
  readonly values: Readonly<Record<string, string>>;
  readonly onActionChange: (key: string, action: SecretAction) => void;
  readonly onValueChange: (key: string, value: string) => void;
  readonly testidPrefix: string;
}) {
  if (keys.length === 0) return null;
  return (
    <div className="space-y-1.5">
      {keys.map((key) => {
        const action = actions[key] ?? "keep";
        return (
          <div
            key={key}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5"
            data-testid={`${testidPrefix}-pill-${key}`}
          >
            <KeyRoundIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="font-mono text-xs font-medium text-foreground">{key}</span>
            <span className="text-[11px] text-muted-foreground">已保存密钥</span>
            <div className="flex items-center gap-1" role="radiogroup" aria-label={`密钥 ${key} 处理方式`}>
              {(
                [
                  ["keep", "保留"],
                  ["replace", "替换"],
                  ["remove", "移除"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={action === value}
                  data-testid={`${testidPrefix}-${value}-${key}`}
                  onClick={() => onActionChange(key, value)}
                  className={cn(
                    "xtwork-press cursor-pointer rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    action === value
                      ? value === "remove"
                        ? "border-destructive/60 bg-destructive/10 text-destructive"
                        : "border-foreground bg-foreground text-background"
                      : "border-border/60 bg-card/50 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {action === "replace" ? (
              <Input
                type="password"
                size="sm"
                className="min-w-44 flex-1"
                placeholder="输入新的密钥值"
                aria-label={`密钥 ${key} 新值`}
                data-testid={`${testidPrefix}-value-${key}`}
                value={values[key] ?? ""}
                onChange={(event) => onValueChange(key, event.target.value)}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ServerFormDialog({
  draft,
  open,
  saving,
  error,
  onClose,
  onSave,
  onDraftChange,
  onPasteFromClipboard,
}: {
  readonly draft: ServerDraft | null;
  readonly open: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSave: () => void;
  readonly onDraftChange: (patch: Partial<ServerDraft>) => void;
  readonly onPasteFromClipboard: () => void;
}) {
  if (draft === null) return null;
  const isEdit = draft.mode === "edit";
  const startupPlaceholder = draft.transportKind === "stdio" ? "60" : "30";
  const envSecretKeys = Object.keys(draft.envSecretActions);
  const headerSecretKeys = Object.keys(draft.headerSecretActions);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl" data-testid="mcp-server-dialog">
        <DialogHeader>
          <DialogTitle>{isEdit ? "编辑 MCP 服务器" : "添加 MCP 服务器"}</DialogTitle>
          <DialogDescription>
            配置本地命令或远程 MCP 服务；含密钥的环境变量与请求头会加密保存，不会写入明文配置文件。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {error !== null ? (
              <Alert variant="error" data-testid="mcp-form-error">
                <AlertTriangleIcon />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {!isEdit ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  data-testid="mcp-form-paste-json"
                  onClick={onPasteFromClipboard}
                >
                  <ClipboardPasteIcon className="size-3.5" />
                  从剪贴板导入
                </Button>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">服务器名称</span>
                <Input
                  aria-label="服务器名称"
                  data-testid="mcp-form-name"
                  value={draft.name}
                  placeholder="例如：filesystem"
                  onChange={(event) => onDraftChange({ name: event.target.value })}
                />
              </label>
              <label className="block space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">描述（可选）</span>
                <Input
                  aria-label="服务器描述"
                  data-testid="mcp-form-description"
                  value={draft.description}
                  placeholder="这台服务器提供什么能力"
                  onChange={(event) => onDraftChange({ description: event.target.value })}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">传输方式</span>
                <Select
                  value={draft.transportKind}
                  onValueChange={(value) => {
                    if (value === "stdio" || value === "remote") {
                      onDraftChange({ transportKind: value });
                    }
                  }}
                >
                  <SelectTrigger aria-label="传输方式" className="w-56 min-w-0" data-testid="mcp-form-transport">
                    <SelectValue>
                      {draft.transportKind === "stdio" ? "本地命令 (stdio)" : "远程服务 (HTTP / SSE)"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    <SelectItem value="stdio">本地命令 (stdio)</SelectItem>
                    <SelectItem value="remote">远程服务 (HTTP / SSE)</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <label className="inline-flex items-center gap-2.5 pt-4 text-sm text-foreground">
                <Switch
                  aria-label="启用服务器"
                  data-testid="mcp-form-enabled"
                  checked={draft.enabled}
                  onCheckedChange={(checked) => onDraftChange({ enabled: checked })}
                />
                <span className="text-xs font-medium">启用</span>
              </label>
            </div>

            {draft.transportKind === "stdio" ? (
              <div className="space-y-3">
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">命令</span>
                  <Input
                    aria-label="命令"
                    font="mono"
                    data-testid="mcp-form-command"
                    value={draft.command}
                    placeholder="例如：npx 或 /usr/local/bin/mcp-server"
                    onChange={(event) => onDraftChange({ command: event.target.value })}
                  />
                </label>
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">参数</span>
                  <Input
                    aria-label="参数"
                    font="mono"
                    data-testid="mcp-form-args"
                    value={draft.args}
                    placeholder="-y @modelcontextprotocol/server-filesystem ~/docs"
                    onChange={(event) => onDraftChange({ args: event.target.value })}
                  />
                </label>
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">工作目录（可选）</span>
                  <Input
                    aria-label="工作目录"
                    font="mono"
                    data-testid="mcp-form-cwd"
                    value={draft.cwd}
                    placeholder="~/projects/demo"
                    onChange={(event) => onDraftChange({ cwd: event.target.value })}
                  />
                </label>
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">环境变量（每行 KEY=value）</span>
                  <Textarea
                    aria-label="环境变量"
                    rows={3}
                    data-testid="mcp-form-env"
                    value={draft.env}
                    placeholder={"API_KEY=sk-...\nLOG_LEVEL=debug"}
                    onChange={(event) => onDraftChange({ env: event.target.value })}
                  />
                </label>
                {envSecretKeys.length > 0 ? (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-foreground">已保存的密钥环境变量</span>
                    <SecretKeyPills
                      keys={envSecretKeys}
                      actions={draft.envSecretActions}
                      values={draft.envSecretValues}
                      testidPrefix="mcp-env-secret"
                      onActionChange={(key, action) =>
                        onDraftChange({
                          envSecretActions: { ...draft.envSecretActions, [key]: action },
                        })
                      }
                      onValueChange={(key, value) =>
                        onDraftChange({
                          envSecretValues: { ...draft.envSecretValues, [key]: value },
                        })
                      }
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3">
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">端点 URL</span>
                  <Input
                    aria-label="端点 URL"
                    font="mono"
                    data-testid="mcp-form-url"
                    value={draft.url}
                    placeholder="https://example.com/mcp"
                    onChange={(event) => onDraftChange({ url: event.target.value })}
                  />
                </label>
                <div className="space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">传输协议</span>
                  <Select
                    value={draft.remoteTransport}
                    onValueChange={(value) => {
                      if (value === "streamable-http" || value === "sse") {
                        onDraftChange({ remoteTransport: value });
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label="传输协议"
                      className="w-64 min-w-0"
                      data-testid="mcp-form-remote-transport"
                    >
                      <SelectValue>
                        {draft.remoteTransport === "streamable-http" ? "Streamable HTTP（推荐）" : "SSE"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      <SelectItem value="streamable-http">Streamable HTTP（推荐）</SelectItem>
                      <SelectItem value="sse">SSE</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <label className="block space-y-1.5 text-xs">
                  <span className="block font-medium text-foreground">HTTP 请求头（每行 Key: Value）</span>
                  <Textarea
                    aria-label="HTTP 请求头"
                    rows={3}
                    data-testid="mcp-form-headers"
                    value={draft.headers}
                    placeholder={"Authorization: Bearer ...\nX-Team: research"}
                    onChange={(event) => onDraftChange({ headers: event.target.value })}
                  />
                </label>
                {headerSecretKeys.length > 0 ? (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-foreground">已保存的密钥请求头</span>
                    <SecretKeyPills
                      keys={headerSecretKeys}
                      actions={draft.headerSecretActions}
                      values={draft.headerSecretValues}
                      testidPrefix="mcp-header-secret"
                      onActionChange={(key, action) =>
                        onDraftChange({
                          headerSecretActions: { ...draft.headerSecretActions, [key]: action },
                        })
                      }
                      onValueChange={(key, value) =>
                        onDraftChange({
                          headerSecretValues: { ...draft.headerSecretValues, [key]: value },
                        })
                      }
                    />
                  </div>
                ) : null}
                <label className="inline-flex items-center gap-2.5 text-sm text-foreground">
                  <Switch
                    aria-label="需要 OAuth 2.1 授权"
                    size="sm"
                    data-testid="mcp-form-requires-oauth"
                    checked={draft.requiresOAuth}
                    onCheckedChange={(checked) => onDraftChange({ requiresOAuth: checked })}
                  />
                  <span className="text-xs font-medium">需要 OAuth 2.1 授权</span>
                </label>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  若服务返回 401 并携带授权元数据，未开启此开关时也会自动提示需要授权。
                </p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 rounded-lg border border-border/50 bg-muted/20 p-3">
              <label className="block space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">启动超时（秒）</span>
                <Input
                  aria-label="启动超时（秒）"
                  type="number"
                  data-testid="mcp-form-startup-timeout"
                  value={draft.startupTimeoutSec}
                  placeholder={startupPlaceholder}
                  onChange={(event) => onDraftChange({ startupTimeoutSec: event.target.value })}
                />
              </label>
              <label className="block space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">工具调用超时（秒）</span>
                <Input
                  aria-label="工具调用超时（秒）"
                  type="number"
                  data-testid="mcp-form-tool-timeout"
                  value={draft.toolTimeoutSec}
                  placeholder="120"
                  onChange={(event) => onDraftChange({ toolTimeoutSec: event.target.value })}
                />
              </label>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" className="xtwork-press" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            className="xtwork-press"
            disabled={saving}
            data-testid="mcp-form-save"
            onClick={onSave}
          >
            {saving ? <Loader2Icon className="size-4 motion-safe:animate-spin" /> : null}
            {saving ? "保存中..." : "保存"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ImportDialog({
  open,
  mode,
  jsonText,
  jsonError,
  parsedEntries,
  overwrite,
  importing,
  scanningLocal,
  localGroups,
  localSelected,
  localError,
  importSummary,
  onClose,
  onModeChange,
  onJsonTextChange,
  onOverwriteChange,
  onPasteClipboard,
  onScanLocal,
  onToggleLocalEntry,
  onImportJson,
  onImportLocal,
}: {
  readonly open: boolean;
  readonly mode: ImportMode;
  readonly jsonText: string;
  readonly jsonError: string | null;
  readonly parsedEntries: readonly XtworkMcpParsedServerEntry[];
  readonly overwrite: boolean;
  readonly importing: boolean;
  readonly scanningLocal: boolean;
  readonly localGroups: readonly DetectedGroup[];
  readonly localSelected: ReadonlySet<string>;
  readonly localError: string | null;
  readonly importSummary: string | null;
  readonly onClose: () => void;
  readonly onModeChange: (mode: ImportMode) => void;
  readonly onJsonTextChange: (value: string) => void;
  readonly onOverwriteChange: (value: boolean) => void;
  readonly onPasteClipboard: () => void;
  readonly onScanLocal: () => void;
  readonly onToggleLocalEntry: (key: string) => void;
  readonly onImportJson: () => void;
  readonly onImportLocal: () => void;
}) {
  const selectedCount = localSelected.size;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl" data-testid="mcp-import-dialog">
        <DialogHeader>
          <DialogTitle>导入 MCP 服务器配置</DialogTitle>
          <DialogDescription>
            粘贴标准 mcpServers JSON，或一键发现本机 Alma、Claude Code、Cursor 的 MCP 配置。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {importSummary !== null ? (
              <Alert variant="success" data-testid="mcp-import-summary">
                <CheckIcon />
                <AlertDescription>{importSummary}</AlertDescription>
              </Alert>
            ) : null}

            <div className="flex items-center gap-1.5" data-testid="mcp-import-mode-tabs">
              {(
                [
                  ["json", "粘贴 JSON", ClipboardPasteIcon],
                  ["local", "本机配置发现", HardDriveIcon],
                ] as const
              ).map(([value, label, Icon]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={mode === value}
                  data-testid={`mcp-import-mode-${value}`}
                  onClick={() => onModeChange(value)}
                  className={cn(
                    "xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    mode === value
                      ? "border-foreground bg-foreground text-background shadow-xs"
                      : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {mode === "json" ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">mcpServers JSON</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xtwork-press"
                    data-testid="mcp-import-read-clipboard"
                    onClick={onPasteClipboard}
                  >
                    <ClipboardPasteIcon className="size-3.5" />
                    从剪贴板读取
                  </Button>
                </div>
                <Textarea
                  aria-label="mcpServers JSON"
                  rows={8}
                  data-testid="mcp-import-json-input"
                  value={jsonText}
                  placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/docs"]\n    }\n  }\n}'}
                  onChange={(event) => onJsonTextChange(event.target.value)}
                />
                {jsonError !== null ? (
                  <p role="alert" className="text-xs text-destructive" data-testid="mcp-import-json-error">
                    {jsonError}
                  </p>
                ) : null}
                {parsedEntries.length > 0 ? (
                  <div className="space-y-1" data-testid="mcp-import-preview">
                    <span className="text-xs font-medium text-foreground">
                      将导入 {parsedEntries.length} 台服务器：
                    </span>
                    <ul className="space-y-1">
                      {parsedEntries.map((entry) => (
                        <li
                          key={entry.name}
                          className="flex flex-wrap items-center gap-2 rounded-md border border-border/50 bg-muted/30 px-2.5 py-1.5 text-xs"
                        >
                          <span className="font-medium text-foreground">{entry.name}</span>
                          {entry.input.transport?.type === "stdio" ? (
                            <Badge variant="outline" size="sm">
                              stdio
                            </Badge>
                          ) : (
                            <Badge variant="outline" size="sm">
                              远程
                            </Badge>
                          )}
                          <code className="truncate font-mono text-[10px] text-muted-foreground">
                            {entry.input.transport?.type === "stdio"
                              ? entry.input.transport.command
                              : entry.input.transport?.type === "remote"
                                ? entry.input.transport.url
                                : ""}
                          </code>
                        </li>
                      ))}
                    </ul>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        className="accent-primary"
                        data-testid="mcp-import-overwrite"
                        checked={overwrite}
                        onChange={(event) => onOverwriteChange(event.target.checked)}
                      />
                      <span>覆盖同名的既有服务器</span>
                    </label>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3">
                <p
                  className="flex items-start gap-1.5 rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground"
                  data-testid="mcp-import-local-secrets-hint"
                >
                  <ShieldCheckIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>密钥与敏感请求头由本机服务直接读取，不经浏览器传输。</span>
                </p>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    扫描 Alma、Claude Code 与 Cursor 的本机 MCP 配置文件。
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xtwork-press"
                    disabled={scanningLocal}
                    data-testid="mcp-import-scan-local"
                    onClick={onScanLocal}
                  >
                    {scanningLocal ? <Loader2Icon className="size-3.5 motion-safe:animate-spin" /> : <SearchIcon className="size-3.5" />}
                    {scanningLocal ? "扫描中..." : "扫描本机配置"}
                  </Button>
                </div>
                {localError !== null ? (
                  <Alert variant="error" data-testid="mcp-import-local-error">
                    <AlertTriangleIcon />
                    <AlertDescription>{localError}</AlertDescription>
                  </Alert>
                ) : null}
                {localGroups.length === 0 && localError === null ? (
                  <p className="rounded-lg border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
                    尚未扫描，或本机未检测到可导入的 MCP 配置。
                  </p>
                ) : null}
                {localGroups.map((group) => (
                  <div key={group.key} className="space-y-1.5" data-testid={`mcp-import-group-${group.source}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        {IMPORT_SOURCE_LABELS[group.source] ?? group.source}
                      </span>
                      <code
                        title={group.sourcePath}
                        className="rounded border border-border/40 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                      >
                        {formatMiddleTruncatePath(group.sourcePath)}
                      </code>
                    </div>
                    {group.entries.map((entry) => {
                      const key = `${entry.source}:${entry.sourcePath}:${entry.name}`;
                      const checked = localSelected.has(key);
                      return (
                        <label
                          key={key}
                          className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border/50 bg-muted/20 px-2.5 py-1.5 text-xs"
                          data-testid={`mcp-import-local-${entry.source}-${entry.name}`}
                        >
                          <input
                            type="checkbox"
                            className="accent-primary"
                            checked={checked}
                            onChange={() => onToggleLocalEntry(key)}
                          />
                          <span className="font-medium text-foreground">{entry.name}</span>
                          {entry.input.transport?.type === "stdio" ? (
                            <Badge variant="outline" size="sm">
                              stdio
                            </Badge>
                          ) : (
                            <Badge variant="outline" size="sm">
                              远程
                            </Badge>
                          )}
                          {entry.alreadyConfigured ? (
                            <Badge variant="secondary" size="sm">
                              已存在
                            </Badge>
                          ) : null}
                          {detectedEntryHasSecrets(entry) ? (
                            <Badge
                              variant="info"
                              size="sm"
                              title="密钥由本机服务在导入时直接读取，不经浏览器传输"
                              data-testid={`mcp-import-local-secrets-${entry.source}-${entry.name}`}
                            >
                              <KeyRoundIcon className="size-3" />
                              含密钥
                            </Badge>
                          ) : null}
                          <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
                            {entry.input.transport?.type === "stdio"
                              ? entry.input.transport.command
                              : entry.input.transport?.type === "remote"
                                ? entry.input.transport.url
                                : ""}
                          </code>
                        </label>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" className="xtwork-press" disabled={importing} onClick={onClose}>
            关闭
          </Button>
          {mode === "json" ? (
            <Button
              type="button"
              className="xtwork-press"
              disabled={importing || parsedEntries.length === 0}
              data-testid="mcp-import-json-submit"
              onClick={onImportJson}
            >
              {importing ? <Loader2Icon className="size-4 motion-safe:animate-spin" /> : <ImportIcon className="size-4" />}
              {importing ? "导入中..." : `导入 ${parsedEntries.length} 台服务器`}
            </Button>
          ) : (
            <Button
              type="button"
              className="xtwork-press"
              disabled={importing || selectedCount === 0}
              data-testid="mcp-import-local-submit"
              onClick={onImportLocal}
            >
              {importing ? <Loader2Icon className="size-4 motion-safe:animate-spin" /> : <ImportIcon className="size-4" />}
              {importing ? "导入中..." : `导入所选 ${selectedCount} 台`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function InstallDialog({
  item,
  onClose,
  installing,
  error,
  methodIndex,
  onMethodIndexChange,
  paramValues,
  onParamChange,
  customName,
  onCustomNameChange,
  onInstall,
}: {
  readonly item: XtworkMcpMarketplaceItem | null;
  readonly onClose: () => void;
  readonly installing: boolean;
  readonly error: string | null;
  readonly methodIndex: number;
  readonly onMethodIndexChange: (index: number) => void;
  readonly paramValues: Readonly<Record<string, string>>;
  readonly onParamChange: (key: string, value: string) => void;
  readonly customName: string;
  readonly onCustomNameChange: (value: string) => void;
  readonly onInstall: () => void;
}) {
  if (item === null) return null;
  const method = item.installMethods[methodIndex] ?? item.installMethods[0];
  return (
    <Dialog
      open={item !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="mcp-install-dialog">
        <DialogHeader>
          <DialogTitle>安装「{item.name}」</DialogTitle>
          <DialogDescription>{item.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {error !== null ? (
              <Alert variant="error" data-testid="mcp-install-error">
                <AlertTriangleIcon />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {item.installMethods.length > 1 ? (
              <div className="space-y-1.5 text-xs">
                <span className="block font-medium text-foreground">安装方式</span>
                <Select
                  value={String(methodIndex)}
                  onValueChange={(value) => {
                    const index = Number.parseInt(String(value), 10);
                    if (Number.isFinite(index)) onMethodIndexChange(index);
                  }}
                >
                  <SelectTrigger aria-label="安装方式" className="w-full min-w-0" data-testid="mcp-install-method">
                    <SelectValue>{method?.label ?? `方式 ${methodIndex + 1}`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {item.installMethods.map((candidate, index) => (
                      <SelectItem key={candidate.id} value={String(index)}>
                        {candidate.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            {method !== undefined && method.prerequisites.length > 0 ? (
              <Alert variant="warning" data-testid="mcp-install-prereqs">
                <InfoIcon />
                <AlertTitle>前置要求</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-0.5 pl-4 text-xs">
                    {method.prerequisites.map((prereq) => (
                      <li key={prereq}>{prereq}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            ) : null}

            {method !== undefined && method.params.length > 0 ? (
              <div className="space-y-3">
                {method.params.map((param) => (
                  <label key={param.key} className="block space-y-1.5 text-xs">
                    <span className="flex items-center gap-1.5 font-medium text-foreground">
                      {param.label}
                      {param.required ? (
                        <Badge variant="warning" size="sm">
                          必填
                        </Badge>
                      ) : (
                        <Badge variant="outline" size="sm">
                          可选
                        </Badge>
                      )}
                      {param.secret === true ? (
                        <Badge variant="info" size="sm">
                          密钥
                        </Badge>
                      ) : null}
                    </span>
                    <Input
                      aria-label={param.label}
                      type={param.secret === true ? "password" : "text"}
                      data-testid={`mcp-install-param-${param.key}`}
                      value={paramValues[param.key] ?? param.defaultValue ?? ""}
                      placeholder={param.description ?? param.key}
                      onChange={(event) => onParamChange(param.key, event.target.value)}
                    />
                    {param.description !== undefined ? (
                      <span className="block text-[11px] text-muted-foreground">{param.description}</span>
                    ) : null}
                  </label>
                ))}
              </div>
            ) : null}

            <label className="block space-y-1.5 text-xs">
              <span className="block font-medium text-foreground">服务器名称（可选）</span>
              <Input
                aria-label="服务器名称（可选）"
                data-testid="mcp-install-name"
                value={customName}
                placeholder={item.name}
                onChange={(event) => onCustomNameChange(event.target.value)}
              />
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" className="xtwork-press" disabled={installing} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            className="xtwork-press"
            disabled={installing || method === undefined}
            data-testid="mcp-install-submit"
            onClick={onInstall}
          >
            {installing ? <Loader2Icon className="size-4 motion-safe:animate-spin" /> : <DownloadIcon className="size-4" />}
            {installing ? "安装中..." : "安装"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function XtworkMcpSettings() {
  const [snapshot, setSnapshot] = useState<XtworkMcpCatalogSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [mainTab, setMainTab] = useState<MainTab>("installed");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedSections, setExpandedSections] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedSchemas, setExpandedSchemas] = useState<ReadonlySet<string>>(() => new Set());
  const [resourcePreviews, setResourcePreviews] = useState<Readonly<Record<string, ResourcePreviewEntry>>>({});
  const [busyServers, setBusyServers] = useState<ReadonlySet<string>>(() => new Set());
  const [busyTools, setBusyTools] = useState<ReadonlySet<string>>(() => new Set());
  const [oauthBusy, setOauthBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [formDraft, setFormDraft] = useState<ServerDraft | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<ImportMode>("json");
  const [importJsonText, setImportJsonText] = useState("");
  const [importJsonError, setImportJsonError] = useState<string | null>(null);
  const [importParsed, setImportParsed] = useState<readonly XtworkMcpParsedServerEntry[]>([]);
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [importing, setImporting] = useState(false);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [localDetected, setLocalDetected] = useState<readonly XtworkMcpLocalDetectedServer[]>([]);
  const [localScanned, setLocalScanned] = useState(false);
  const [localSelected, setLocalSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [localError, setLocalError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<XtworkMcpServerSnapshot | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [marketplace, setMarketplace] = useState<XtworkMcpMarketplaceSnapshot | null>(null);
  const [marketplaceLoading, setMarketplaceLoading] = useState(false);
  const [marketplaceError, setMarketplaceError] = useState<string | null>(null);
  const [marketplaceSearch, setMarketplaceSearch] = useState("");
  const [marketplaceCategory, setMarketplaceCategory] = useState("all");
  const [installItem, setInstallItem] = useState<XtworkMcpMarketplaceItem | null>(null);
  const [installMethodIndex, setInstallMethodIndex] = useState(0);
  const [installParams, setInstallParams] = useState<Readonly<Record<string, string>>>({});
  const [installCustomName, setInstallCustomName] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const resourceControllersRef = useRef<Map<string, AbortController>>(new Map());
  const snapshotGenRef = useRef(0);

  const applySnapshot = useCallback((updater: Parameters<typeof setSnapshot>[0]) => {
    snapshotGenRef.current += 1;
    setSnapshot(updater);
  }, []);

  const loadCatalog = useCallback(async (signal?: AbortSignal, options?: { readonly silent?: boolean }) => {
    if (!options?.silent) {
      setLoadError(null);
    }
    const startGen = snapshotGenRef.current;
    try {
      const nextSnapshot = await fetchMcpCatalog(signal);
      if (!mountedRef.current || signal?.aborted) return;
      if (snapshotGenRef.current !== startGen) return;
      applySnapshot(nextSnapshot);
      setLoadError(null);
    } catch (cause) {
      if (!mountedRef.current || signal?.aborted) return;
      if (!options?.silent) {
        setLoadError(getMcpErrorMessage(cause, "无法读取 MCP 服务器列表，请稍后重试。"));
      }
    } finally {
      if (mountedRef.current && !signal?.aborted) {
        setLoading(false);
      }
    }
  }, [applySnapshot]);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadCatalog(controller.signal);

    const unsubscribe = subscribeMcpEvents(
      (event) => {
        if (!mountedRef.current) return;
        if (event.type === "snapshot_updated") {
          applySnapshot(event.snapshot);
        } else if (event.type === "server_updated") {
          applySnapshot((current) => (current ? mergeServerIntoSnapshot(current, event.snapshot) : current));
        } else if (event.type === "oauth_updated") {
          applySnapshot((current) => {
            if (!current) return current;
            const servers = current.servers.map((entry) =>
              entry.config.id === event.serverId ? { ...entry, oauth: event.oauth } : entry,
            );
            return { ...current, servers };
          });
        }
      },
      {
        onReconnect: () => {
          void loadCatalog(undefined, { silent: true });
        },
      },
    );

    return () => {
      mountedRef.current = false;
      controller.abort();
      unsubscribe();
      for (const resourceController of resourceControllersRef.current.values()) {
        resourceController.abort();
      }
      resourceControllersRef.current.clear();
    };
  }, [loadCatalog]);

  const loadMarketplace = useCallback(async (refresh?: boolean) => {
    setMarketplaceLoading(true);
    setMarketplaceError(null);
    try {
      const next = await fetchMcpMarketplace(refresh);
      if (!mountedRef.current) return;
      setMarketplace(next);
      if (next.error !== undefined) {
        setMarketplaceError(next.error);
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      setMarketplaceError(getMcpErrorMessage(cause, "加载应用市场失败，请稍后重试。"));
    } finally {
      if (mountedRef.current) {
        setMarketplaceLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (mainTab === "marketplace" && marketplace === null && !marketplaceLoading) {
      void loadMarketplace();
    }
  }, [mainTab, marketplace, marketplaceLoading, loadMarketplace]);

  const handleToggleEnabled = async (server: XtworkMcpServerSnapshot, enabled: boolean) => {
    const id = server.config.id;
    if (busyServers.has(id)) return;
    setBusyServers((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    applySnapshot((current) =>
      current
        ? mergeServerIntoSnapshot(current, {
            ...server,
            config: { ...server.config, enabled },
          })
        : current,
    );
    try {
      const result = await updateMcpServer(id, { name: server.config.name, enabled });
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
    } catch (cause) {
      if (!mountedRef.current) return;
      applySnapshot((current) =>
        current
          ? mergeServerIntoSnapshot(current, {
              ...server,
              config: { ...server.config, enabled: !enabled },
            })
          : current,
      );
      toastManager.add({
        type: "error",
        title: "更新服务器开关失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setBusyServers((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const handleToggleTool = async (server: XtworkMcpServerSnapshot, toolName: string, enabled: boolean) => {
    const key = `${server.config.id}:${toolName}`;
    if (busyTools.has(key)) return;
    setBusyTools((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    applySnapshot((current) => {
      if (!current) return current;
      const optimistic: XtworkMcpServerSnapshot = {
        ...server,
        tools: server.tools.map((tool) => (tool.name === toolName ? { ...tool, enabled } : tool)),
      };
      return mergeServerIntoSnapshot(current, optimistic);
    });
    try {
      const result = await toggleMcpTool(server.config.id, toolName, enabled);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
    } catch (cause) {
      if (!mountedRef.current) return;
      applySnapshot((current) => {
        if (!current) return current;
        const reverted: XtworkMcpServerSnapshot = {
          ...server,
          tools: server.tools.map((tool) => (tool.name === toolName ? { ...tool, enabled: !enabled } : tool)),
        };
        return mergeServerIntoSnapshot(current, reverted);
      });
      toastManager.add({
        type: "error",
        title: "更新工具开关失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setBusyTools((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    }
  };

  const handleReconnect = async (server: XtworkMcpServerSnapshot) => {
    const id = server.config.id;
    if (busyServers.has(id)) return;
    setBusyServers((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    try {
      const result = await reconnectMcpServer(id);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      toastManager.add({
        type: "success",
        title: "已触发重新连接",
        description: server.config.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "重连服务器失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setBusyServers((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const handleRefreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await refreshMcpCatalog();
      if (!mountedRef.current) return;
      applySnapshot(next);
      setLoadError(null);
      toastManager.add({
        type: "success",
        title: "已刷新全部 MCP 服务器",
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "刷新全部失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await exportMcpConfig();
      if (!mountedRef.current) return;
      let copied = false;
      try {
        await navigator.clipboard.writeText(result.json);
        copied = true;
      } catch {
        copied = false;
      }
      toastManager.add({
        type: copied ? "success" : "info",
        title: copied ? "已复制导出的 JSON 配置" : "导出成功，请手动复制",
        description: result.configPath.length > 0 ? `配置文件：${result.configPath}` : undefined,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "导出配置失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  const handleReadResource = useCallback(
    async (serverId: string, uri: string, force = false) => {
      const key = `${serverId}|${uri}`;
      const existing = resourcePreviews[key];
      if (!force && existing?.status === "loading") return;
      resourceControllersRef.current.get(key)?.abort();
      const controller = new AbortController();
      resourceControllersRef.current.set(key, controller);
      setResourcePreviews((current) => ({ ...current, [key]: { status: "loading" } }));
      try {
        const result = await readMcpResource(serverId, uri, controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        setResourcePreviews((current) => ({ ...current, [key]: { status: "loaded", result } }));
      } catch (cause) {
        if (!mountedRef.current || controller.signal.aborted) return;
        setResourcePreviews((current) => ({
          ...current,
          [key]: { status: "error", message: getMcpErrorMessage(cause, "读取资源失败") },
        }));
      } finally {
        if (resourceControllersRef.current.get(key) === controller) {
          resourceControllersRef.current.delete(key);
        }
      }
    },
    [resourcePreviews],
  );

  const openExternalUrlSafe = useCallback(async (url: string): Promise<"opened" | "failed" | "blocked"> => {
    if (!isOpenableExternalUrl(url)) {
      return "blocked";
    }
    const bridge = window.desktopBridge;
    if (bridge && typeof bridge.openExternal === "function") {
      try {
        return (await bridge.openExternal(url)) === true ? "opened" : "failed";
      } catch {
        return "failed";
      }
    }
    let opened: Window | null = null;
    try {
      opened = window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      opened = null;
    }
    return opened === null ? "failed" : "opened";
  }, []);

  const reportExternalOpenIssue = useCallback((outcome: "failed" | "blocked", kind: "oauth" | "link") => {
    const blockedTitle = kind === "oauth" ? "授权链接协议不受支持，已阻止打开。" : "链接协议不受支持，已阻止打开。";
    toastManager.add({
      type: "error",
      title: outcome === "blocked" ? blockedTitle : "无法打开外部链接",
      description:
        outcome === "blocked"
          ? "仅允许 https 或本机 http 地址。"
          : "请检查默认浏览器设置，或允许弹出窗口后重试。",
    });
  }, []);

  const handleOAuthStart = async (server: XtworkMcpServerSnapshot) => {
    const id = server.config.id;
    if (oauthBusy.has(id)) return;
    setOauthBusy((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    try {
      const result = await startMcpOAuth(id);
      if (!mountedRef.current) return;
      if (result.status === "redirect") {
        const openOutcome = await openExternalUrlSafe(result.authUrl);
        if (!mountedRef.current) return;
        applySnapshot((current) =>
          current
            ? {
                ...current,
                servers: current.servers.map((entry) =>
                  entry.config.id === id ? { ...entry, oauth: result.oauth } : entry,
                ),
              }
            : current,
        );
        if (openOutcome === "opened") {
          toastManager.add({
            type: "info",
            title: "已打开授权页面",
            description: "请在浏览器中完成 OAuth 授权。",
          });
        } else {
          reportExternalOpenIssue(openOutcome, "oauth");
        }
      } else if (result.status === "authorized") {
        applySnapshot((current) =>
          current
            ? {
                ...current,
                servers: current.servers.map((entry) =>
                  entry.config.id === id ? { ...entry, oauth: result.oauth } : entry,
                ),
              }
            : current,
        );
        toastManager.add({
          type: "success",
          title: "授权成功",
          description: server.config.name,
        });
      } else {
        toastManager.add({
          type: "error",
          title: "启动授权失败",
          description: result.error,
        });
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "启动授权失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setOauthBusy((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const handleOAuthCancel = async (server: XtworkMcpServerSnapshot) => {
    const id = server.config.id;
    if (oauthBusy.has(id)) return;
    setOauthBusy((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    try {
      const result = await cancelMcpOAuth(id);
      if (!mountedRef.current) return;
      applySnapshot((current) =>
        current
          ? {
              ...current,
              servers: current.servers.map((entry) =>
                entry.config.id === id ? { ...entry, oauth: result.oauth } : entry,
              ),
            }
          : current,
      );
      toastManager.add({
        type: result.cancelled ? "success" : "info",
        title: result.cancelled ? "已取消授权流程" : "授权流程已结束",
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "取消授权失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setOauthBusy((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const handleOAuthRevoke = async (server: XtworkMcpServerSnapshot) => {
    const id = server.config.id;
    if (oauthBusy.has(id)) return;
    setOauthBusy((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    try {
      const result = await revokeMcpOAuth(id);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      setConfirmRevokeId(null);
      toastManager.add({
        type: "success",
        title: "已撤销授权",
        description: server.config.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "撤销授权失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setOauthBusy((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const openAddDialog = () => {
    setFormDraft(emptyDraft());
    setFormError(null);
    setFormOpen(true);
  };

  const openEditDialog = (server: XtworkMcpServerSnapshot) => {
    setFormDraft(buildDraftFromServer(server));
    setFormError(null);
    setFormOpen(true);
  };

  const handleSaveForm = async () => {
    if (formDraft === null || formSaving) return;
    const built = buildInputFromDraft(formDraft);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setFormSaving(true);
    setFormError(null);
    try {
      const result =
        formDraft.mode === "edit" && formDraft.serverId !== undefined
          ? await updateMcpServer(formDraft.serverId, built.input)
          : await createMcpServer(built.input);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      setFormOpen(false);
      setFormDraft(null);
      toastManager.add({
        type: "success",
        title: formDraft.mode === "edit" ? "已保存服务器配置" : "已添加 MCP 服务器",
        description: built.input.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setFormError(getMcpErrorMessage(cause, "保存失败，请检查配置后重试。"));
    } finally {
      if (mountedRef.current) {
        setFormSaving(false);
      }
    }
  };

  const handleFormClipboardImport = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const parsed = parseMcpServersJson(text);
      if (!parsed.ok) {
        toastManager.add({
          type: "error",
          title: "剪贴板内容无法识别",
          description: parsed.error,
        });
        return;
      }
      const first = parsed.servers[0];
      if (first === undefined) {
        toastManager.add({
          type: "error",
          title: "剪贴板中没有可导入的服务器",
        });
        return;
      }
      if (parsed.servers.length > 1) {
        toastManager.add({
          type: "info",
          title: "剪贴板中包含多台服务器",
          description: "已预填第一台；批量导入请使用「导入配置」。",
        });
      }
      const input = first.input;
      const transport = input.transport;
      const patch: Partial<ServerDraft> = {
        name: input.name,
        ...(typeof input.description === "string" ? { description: input.description } : {}),
        ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
        ...(typeof input.startupTimeoutSec === "number"
          ? { startupTimeoutSec: String(input.startupTimeoutSec) }
          : {}),
        ...(typeof input.toolTimeoutSec === "number" ? { toolTimeoutSec: String(input.toolTimeoutSec) } : {}),
      };
      if (transport?.type === "stdio") {
        patch.transportKind = "stdio";
        patch.command = transport.command;
        patch.args = Array.isArray(transport.args)
          ? formatArgsString(transport.args)
          : typeof transport.args === "string"
            ? transport.args
            : "";
        patch.cwd = transport.cwd ?? "";
        patch.env = formatKeyValueLines(transport.env ?? {}, "=");
      } else if (transport?.type === "remote") {
        patch.transportKind = "remote";
        patch.url = transport.url;
        patch.remoteTransport = transport.transport ?? "streamable-http";
        patch.headers = formatKeyValueLines(transport.headers ?? {}, ":");
        patch.requiresOAuth = transport.requiresOAuth === true;
      }
      setFormDraft((current) => (current ? { ...current, ...patch } : current));
      toastManager.add({
        type: "success",
        title: "已从剪贴板预填配置",
        description: input.name,
      });
    } catch {
      toastManager.add({
        type: "error",
        title: "读取剪贴板失败",
        description: "请检查浏览器剪贴板权限，或改用手动粘贴。",
      });
    }
  };

  useEffect(() => {
    if (importJsonText.trim().length === 0) {
      setImportParsed([]);
      setImportJsonError(null);
      return;
    }
    const parsed = parseMcpServersJson(importJsonText);
    if (parsed.ok) {
      setImportParsed(parsed.servers);
      setImportJsonError(null);
    } else {
      setImportParsed([]);
      setImportJsonError(parsed.error);
    }
  }, [importJsonText]);

  const handleScanLocal = async () => {
    if (scanningLocal) return;
    setScanningLocal(true);
    setLocalError(null);
    try {
      const result = await fetchLocalMcpConfigs();
      if (!mountedRef.current) return;
      setLocalDetected(result.detected);
      setLocalScanned(true);
      setLocalSelected((current) => {
        const next = new Set(current);
        for (const entry of result.detected) {
          const key = `${entry.source}:${entry.sourcePath}:${entry.name}`;
          if (!entry.alreadyConfigured && !next.has(key)) {
            next.add(key);
          }
        }
        return next;
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setLocalError(getMcpErrorMessage(cause, "扫描本机配置失败，请稍后重试。"));
    } finally {
      if (mountedRef.current) {
        setScanningLocal(false);
      }
    }
  };

  const handleImportJson = async () => {
    if (importing || importParsed.length === 0) return;
    setImporting(true);
    try {
      const result = await importMcpServers(
        importParsed.map((entry) => entry.input),
        importOverwrite,
      );
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      const parts = [`成功导入 ${result.importedIds.length} 台服务器`];
      if (result.skippedIds.length > 0) {
        parts.push(`跳过 ${result.skippedIds.length} 台已存在项`);
      }
      if (result.errors.length > 0) {
        parts.push(`${result.errors.length} 台失败`);
      }
      setImportSummary(`${parts.join("，")}。`);
      setImportJsonText("");
      setImportParsed([]);
      toastManager.add({
        type: result.errors.length > 0 ? "warning" : "success",
        title: "导入完成",
        description: parts.join("，"),
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setImportJsonError(getMcpErrorMessage(cause, "导入失败，请稍后重试。"));
    } finally {
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  };

  const handleImportLocal = async () => {
    if (importing || localSelected.size === 0) return;
    const selections = localDetected
      .filter((entry) => localSelected.has(`${entry.source}:${entry.sourcePath}:${entry.name}`))
      .map((entry) => ({ source: entry.source, name: entry.name }));
    if (selections.length === 0) return;
    setImporting(true);
    try {
      const result = await importLocalMcpConfigs(selections, true);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      const parts = [`成功导入 ${result.importedIds.length} 台服务器`];
      if (result.skippedIds.length > 0) {
        parts.push(`跳过 ${result.skippedIds.length} 台已存在项`);
      }
      if (result.errors.length > 0) {
        parts.push(`${result.errors.length} 台失败`);
      }
      setImportSummary(`${parts.join("，")}。`);
      setLocalSelected(new Set());
      toastManager.add({
        type: result.errors.length > 0 ? "warning" : "success",
        title: "导入完成",
        description: parts.join("，"),
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setLocalError(getMcpErrorMessage(cause, "导入失败，请稍后重试。"));
    } finally {
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  };

  const handleConfirmDelete = async () => {
    const target = deleteTarget;
    if (target === null || deleting) return;
    setDeleting(true);
    try {
      const result = await deleteMcpServer(target.config.id);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      setDeleteTarget(null);
      toastManager.add({
        type: "success",
        title: "已删除 MCP 服务器",
        description: target.config.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "删除服务器失败",
        description: getMcpErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setDeleting(false);
      }
    }
  };

  const handleOpenInstall = (item: XtworkMcpMarketplaceItem) => {
    setInstallItem(item);
    setInstallMethodIndex(0);
    setInstallParams({});
    setInstallCustomName("");
    setInstallError(null);
  };

  const handleInstall = async () => {
    const item = installItem;
    if (item === null || installing) return;
    const built = buildServerInputFromMarketplace(
      item,
      installMethodIndex,
      installParams,
      installCustomName.trim().length > 0 ? installCustomName.trim() : undefined,
    );
    if (!built.ok) {
      setInstallError(built.error);
      return;
    }
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await createMcpServer(built.input);
      if (!mountedRef.current) return;
      applySnapshot(result.snapshot);
      setInstallItem(null);
      setMainTab("installed");
      toastManager.add({
        type: "success",
        title: "已从应用市场安装",
        description: built.input.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setInstallError(getMcpErrorMessage(cause, "安装失败，请稍后重试。"));
    } finally {
      if (mountedRef.current) {
        setInstalling(false);
      }
    }
  };

  const servers = snapshot?.servers ?? [];
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredServers = servers.filter((server) => matchesServerQuery(server, normalizedQuery));
  const truncatedConfigPath = snapshot !== null ? formatMiddleTruncatePath(snapshot.configPath) : "";

  const localGroups: DetectedGroup[] = (() => {
    const byKey = new Map<string, XtworkMcpLocalDetectedServer[]>();
    const order: string[] = [];
    for (const entry of localDetected) {
      const key = `${entry.source}:${entry.sourcePath}`;
      const list = byKey.get(key);
      if (list) {
        list.push(entry);
      } else {
        byKey.set(key, [entry]);
        order.push(key);
      }
    }
    return order.map((key) => {
      const entries = byKey.get(key) ?? [];
      const first = entries[0];
      return {
        key,
        source: first?.source ?? "alma",
        sourcePath: first?.sourcePath ?? "",
        entries,
      };
    });
  })();

  const marketplaceCategories = (() => {
    const categories = new Set<string>();
    for (const item of marketplace?.servers ?? []) {
      categories.add(item.category);
    }
    return Array.from(categories).sort((left, right) => left.localeCompare(right));
  })();

  const normalizedMarketplaceSearch = marketplaceSearch.trim().toLowerCase();
  const filteredMarketplace = (marketplace?.servers ?? []).filter((item) => {
    if (marketplaceCategory !== "all" && item.category !== marketplaceCategory) return false;
    if (normalizedMarketplaceSearch.length === 0) return true;
    return (
      item.name.toLowerCase().includes(normalizedMarketplaceSearch) ||
      item.description.toLowerCase().includes(normalizedMarketplaceSearch) ||
      (item.author ?? "").toLowerCase().includes(normalizedMarketplaceSearch)
    );
  });

  return (
    <SettingsPageContainer className="gap-6">
      <header className="space-y-1 px-0.5">
        <h1 className="xtwork-cjk-heading text-xl font-semibold tracking-tight text-foreground">
          MCP 服务器
        </h1>
        <p className="xtwork-cjk-prose text-xs leading-relaxed text-muted-foreground">
          管理小瞳可调用的 Model Context Protocol 服务器：本地命令、远程服务、授权与工具开关。
        </p>
      </header>

      {loadError !== null ? (
        <Alert variant="error" data-testid="mcp-load-error">
          <AlertTriangleIcon />
          <AlertTitle>MCP 服务器列表加载失败</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{loadError}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                onClick={() => {
                  setLoading(true);
                  void loadCatalog();
                }}
              >
                重试
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {loading && snapshot === null ? (
        <div
          className="flex items-center gap-2 rounded-xl border border-border/60 bg-card/40 px-4 py-8 text-sm text-muted-foreground"
          data-testid="mcp-loading"
        >
          <Loader2Icon className="size-4 motion-safe:animate-spin" />
          <span>正在加载 MCP 服务器...</span>
        </div>
      ) : null}

      {snapshot !== null ? (
        <>
          <div className="flex flex-wrap items-center gap-1.5" data-testid="mcp-main-tabs">
            <button
              type="button"
              aria-pressed={mainTab === "installed"}
              data-testid="mcp-tab-installed"
              onClick={() => setMainTab("installed")}
              className={cn(
                "xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mainTab === "installed"
                  ? "border-foreground bg-foreground text-background shadow-xs"
                  : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              <HardDriveIcon className="size-3.5" />
              <span>已安装</span>
              <span
                className={cn(
                  "xtwork-tabular text-[11px]",
                  mainTab === "installed" ? "text-background/75" : "text-muted-foreground/80",
                )}
              >
                {servers.length}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={mainTab === "marketplace"}
              data-testid="mcp-tab-marketplace"
              onClick={() => setMainTab("marketplace")}
              className={cn(
                "xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mainTab === "marketplace"
                  ? "border-foreground bg-foreground text-background shadow-xs"
                  : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              <StoreIcon className="size-3.5" />
              <span>应用市场</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="success" size="sm" className="xtwork-tabular" data-testid="mcp-connected-count">
                已连接 {snapshot.connectedCount}
              </Badge>
              <Badge variant="secondary" size="sm" className="xtwork-tabular" data-testid="mcp-active-tools">
                可用工具 {snapshot.activeToolCount}
              </Badge>
              <code
                title={snapshot.configPath}
                data-testid="mcp-config-path"
                className="max-w-64 truncate rounded-md border border-border/50 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                {truncatedConfigPath}
              </code>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                disabled={refreshing}
                data-testid="mcp-refresh-all"
                onClick={() => void handleRefreshAll()}
              >
                <RefreshIcon refreshing={refreshing} className="size-3.5" />
                <span>刷新全部</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                data-testid="mcp-open-import"
                onClick={() => {
                  setImportOpen(true);
                  setImportSummary(null);
                }}
              >
                <ImportIcon className="size-3.5" />
                <span>导入配置</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                disabled={exporting}
                data-testid="mcp-export"
                onClick={() => void handleExport()}
              >
                {exporting ? <Loader2Icon className="size-3.5 motion-safe:animate-spin" /> : <DownloadIcon className="size-3.5" />}
                <span>导出 JSON</span>
              </Button>
              <Button
                type="button"
                size="xs"
                className="xtwork-press"
                data-testid="mcp-add-server"
                onClick={openAddDialog}
              >
                <PlusIcon className="size-3.5" />
                <span>添加服务器</span>
              </Button>
            </div>
          </div>

          {mainTab === "installed" ? (
            <section className="space-y-3" aria-label="已安装的 MCP 服务器">
              <div className="relative">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  ref={searchInputRef}
                  nativeInput
                  type="text"
                  aria-label="搜索 MCP 服务器"
                  data-testid="mcp-search-input"
                  placeholder="搜索服务器名称、描述或工具..."
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setSearchQuery("");
                      event.currentTarget.blur();
                    }
                  }}
                  className="[&_input]:pl-8.5 [&_input]:pr-8"
                />
                {searchQuery.length > 0 ? (
                  <button
                    type="button"
                    aria-label="清除搜索"
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                    className="absolute right-2 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <XIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>

              {servers.length === 0 ? (
                <div
                  data-testid="mcp-empty-state"
                  className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/70 bg-card/30 px-6 py-10 text-center"
                >
                  <p className="text-sm font-medium text-foreground">还没有安装任何 MCP 服务器</p>
                  <p className="xtwork-cjk-prose max-w-md text-xs leading-relaxed text-muted-foreground">
                    MCP 服务器为小瞳提供额外的工具与资源。你可以手动添加、从应用市场安装，或导入其他工具的现有配置。
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="xs"
                      className="xtwork-press"
                      data-testid="mcp-empty-add"
                      onClick={openAddDialog}
                    >
                      <PlusIcon className="size-3.5" />
                      添加服务器
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="xtwork-press"
                      data-testid="mcp-empty-marketplace"
                      onClick={() => setMainTab("marketplace")}
                    >
                      <StoreIcon className="size-3.5" />
                      浏览应用市场
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="xtwork-press"
                      data-testid="mcp-empty-import"
                      onClick={() => {
                        setImportOpen(true);
                        setImportSummary(null);
                      }}
                    >
                      <ImportIcon className="size-3.5" />
                      导入配置
                    </Button>
                  </div>
                </div>
              ) : filteredServers.length === 0 ? (
                <div
                  data-testid="mcp-empty-state"
                  className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border/70 bg-card/30 px-6 py-10 text-center"
                >
                  <p className="text-sm font-medium text-foreground">未找到匹配的服务器</p>
                  <p className="text-xs text-muted-foreground">
                    没有找到包含「{searchQuery.trim()}」的服务器名称、描述或工具。
                  </p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xtwork-press mt-1"
                    onClick={() => setSearchQuery("")}
                  >
                    清除搜索
                  </Button>
                </div>
              ) : (
                <div className="space-y-2.5" data-testid="mcp-server-list">
                  {filteredServers.map((server) => (
                    <ServerCard
                      key={server.config.id}
                      server={server}
                      expandedSections={expandedSections}
                      onToggleSection={(key) =>
                        setExpandedSections((current) => {
                          const next = new Set(current);
                          if (next.has(key)) {
                            next.delete(key);
                          } else {
                            next.add(key);
                          }
                          return next;
                        })
                      }
                      resourcePreviews={resourcePreviews}
                      onReadResource={(serverId, uri, force) => void handleReadResource(serverId, uri, force)}
                      expandedSchemas={expandedSchemas}
                      onToggleSchema={(key) =>
                        setExpandedSchemas((current) => {
                          const next = new Set(current);
                          if (next.has(key)) {
                            next.delete(key);
                          } else {
                            next.add(key);
                          }
                          return next;
                        })
                      }
                      busyServers={busyServers}
                      busyTools={busyTools}
                      onToggleEnabled={(target, enabled) => void handleToggleEnabled(target, enabled)}
                      onToggleTool={(target, toolName, enabled) => void handleToggleTool(target, toolName, enabled)}
                      onReconnect={(target) => void handleReconnect(target)}
                      onEdit={openEditDialog}
                      onDelete={(target) => setDeleteTarget(target)}
                      onOAuthStart={(target) => void handleOAuthStart(target)}
                      onOAuthCancel={(target) => void handleOAuthCancel(target)}
                      oauthBusy={oauthBusy}
                      confirmRevokeId={confirmRevokeId}
                      onArmRevoke={(serverId) => setConfirmRevokeId(serverId)}
                      onCancelRevoke={() => setConfirmRevokeId(null)}
                      onConfirmRevoke={(target) => void handleOAuthRevoke(target)}
                    />
                  ))}
                </div>
              )}
            </section>
          ) : (
            <section className="space-y-3" aria-label="MCP 应用市场">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="relative min-w-52 flex-1">
                  <SearchIcon
                    aria-hidden="true"
                    className="pointer-events-none absolute left-3 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    nativeInput
                    type="text"
                    aria-label="搜索应用市场"
                    data-testid="mcp-marketplace-search"
                    placeholder="搜索服务器名称、描述或作者..."
                    value={marketplaceSearch}
                    onChange={(event) => setMarketplaceSearch(event.target.value)}
                    className="[&_input]:pl-8.5"
                  />
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  disabled={marketplaceLoading}
                  data-testid="mcp-marketplace-refresh"
                  onClick={() => void loadMarketplace(true)}
                >
                  <RefreshIcon refreshing={marketplaceLoading} className="size-3.5" />
                  <span>刷新市场</span>
                </Button>
              </div>

              {marketplace?.stale === true ? (
                <Alert variant="warning" data-testid="mcp-marketplace-stale">
                  <AlertTriangleIcon />
                  <AlertTitle>离线缓存</AlertTitle>
                  <AlertDescription>
                    应用市场暂时无法访问，当前展示的是本地缓存数据{marketplace.error !== undefined ? `：${marketplace.error}` : "。"}
                  </AlertDescription>
                </Alert>
              ) : marketplaceError !== null ? (
                <Alert variant="error" data-testid="mcp-marketplace-error">
                  <AlertTriangleIcon />
                  <AlertTitle>应用市场加载失败</AlertTitle>
                  <AlertDescription>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{marketplaceError}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="xtwork-press"
                        onClick={() => void loadMarketplace(true)}
                      >
                        重试
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}

              {marketplaceCategories.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="mcp-marketplace-categories">
                  <button
                    type="button"
                    aria-pressed={marketplaceCategory === "all"}
                    data-testid="mcp-marketplace-cat-all"
                    onClick={() => setMarketplaceCategory("all")}
                    className={cn(
                      "xtwork-press inline-flex cursor-pointer items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      marketplaceCategory === "all"
                        ? "border-foreground bg-foreground text-background shadow-xs"
                        : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    全部
                  </button>
                  {marketplaceCategories.map((category) => (
                    <button
                      key={category}
                      type="button"
                      aria-pressed={marketplaceCategory === category}
                      data-testid={`mcp-marketplace-cat-${category}`}
                      onClick={() => setMarketplaceCategory(category)}
                      className={cn(
                        "xtwork-press inline-flex cursor-pointer items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        marketplaceCategory === category
                          ? "border-foreground bg-foreground text-background shadow-xs"
                          : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
                      )}
                    >
                      {category}
                    </button>
                  ))}
                </div>
              ) : null}

              {marketplaceLoading && marketplace === null ? (
                <div
                  className="flex items-center gap-2 rounded-xl border border-border/60 bg-card/40 px-4 py-8 text-sm text-muted-foreground"
                  data-testid="mcp-marketplace-loading"
                >
                  <Loader2Icon className="size-4 motion-safe:animate-spin" />
                  <span>正在加载应用市场...</span>
                </div>
              ) : filteredMarketplace.length === 0 ? (
                <div
                  data-testid="mcp-marketplace-empty"
                  className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-card/30 px-6 py-10 text-center"
                >
                  <p className="text-sm text-muted-foreground">
                    {marketplace !== null && marketplace.servers.length > 0
                      ? "没有匹配的服务器，试试调整搜索或分类。"
                      : "应用市场暂无可用的服务器。"}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2" data-testid="mcp-marketplace-list">
                  {filteredMarketplace.map((item) => (
                    <article
                      key={item.id}
                      data-testid={`mcp-market-${item.id}`}
                      className="flex flex-col gap-2 rounded-xl border border-border/60 bg-card/50 p-4 shadow-xs/5 transition-colors hover:border-border/90"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h3 className="truncate text-sm font-semibold text-foreground">{item.name}</h3>
                            {item.verified ? (
                              <Badge variant="success" size="sm">
                                <ShieldCheckIcon className="size-3" />
                                已验证
                              </Badge>
                            ) : null}
                            {item.featured ? (
                              <Badge variant="warning" size="sm">
                                <StarIcon className="size-3" />
                                精选
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {item.author !== undefined ? `${item.author} · ` : ""}
                            {item.category}
                          </p>
                        </div>
                      </div>
                      <p className="xtwork-cjk-prose line-clamp-2 flex-1 text-xs leading-relaxed text-muted-foreground">
                        {item.description}
                      </p>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        {item.docsUrl !== undefined && isOpenableExternalUrl(item.docsUrl) ? (
                          <button
                            type="button"
                            className="xtwork-press inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid={`mcp-market-docs-${item.id}`}
                            onClick={() => {
                              if (item.docsUrl === undefined) return;
                              const url = item.docsUrl;
                              void openExternalUrlSafe(url).then((outcome) => {
                                if (!mountedRef.current || outcome === "opened") return;
                                reportExternalOpenIssue(outcome, "link");
                              });
                            }}
                          >
                            <BookOpenIcon className="size-3.5" />
                            查看文档
                          </button>
                        ) : (
                          <span />
                        )}
                        <Button
                          type="button"
                          size="xs"
                          className="xtwork-press"
                          data-testid={`mcp-install-${item.id}`}
                          onClick={() => handleOpenInstall(item)}
                        >
                          <DownloadIcon className="size-3.5" />
                          安装
                        </Button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          <SettingsGroup variant="plain" className="text-[11px] text-muted-foreground">
            <div className="flex items-start gap-2 px-1">
              <ClipboardListIcon className="mt-0.5 size-3.5 shrink-0" />
              <p className="xtwork-cjk-prose leading-relaxed">
                每台服务器的工具会以 extmcp__服务器ID__工具名 的形式提供给小瞳；停用服务器会同时下线其全部工具与资源。
              </p>
            </div>
          </SettingsGroup>
        </>
      ) : null}

      <ServerFormDialog
        draft={formDraft}
        open={formOpen}
        saving={formSaving}
        error={formError}
        onClose={() => {
          setFormOpen(false);
          setFormDraft(null);
          setFormError(null);
        }}
        onSave={() => void handleSaveForm()}
        onDraftChange={(patch) => setFormDraft((current) => (current ? { ...current, ...patch } : current))}
        onPasteFromClipboard={() => void handleFormClipboardImport()}
      />

      <ImportDialog
        open={importOpen}
        mode={importMode}
        jsonText={importJsonText}
        jsonError={importJsonError}
        parsedEntries={importParsed}
        overwrite={importOverwrite}
        importing={importing}
        scanningLocal={scanningLocal}
        localGroups={localScanned ? localGroups : []}
        localSelected={localSelected}
        localError={localError}
        importSummary={importSummary}
        onClose={() => {
          setImportOpen(false);
        }}
        onModeChange={(mode) => {
          setImportMode(mode);
          if (mode === "local" && !localScanned && !scanningLocal) {
            void handleScanLocal();
          }
        }}
        onJsonTextChange={setImportJsonText}
        onOverwriteChange={setImportOverwrite}
        onPasteClipboard={() => {
          void (async () => {
            try {
              const text = await navigator.clipboard.readText();
              setImportJsonText(text);
            } catch {
              toastManager.add({
                type: "error",
                title: "读取剪贴板失败",
                description: "请检查剪贴板权限，或直接粘贴到文本框。",
              });
            }
          })();
        }}
        onScanLocal={() => void handleScanLocal()}
        onToggleLocalEntry={(key) =>
          setLocalSelected((current) => {
            const next = new Set(current);
            if (next.has(key)) {
              next.delete(key);
            } else {
              next.add(key);
            }
            return next;
          })
        }
        onImportJson={() => void handleImportJson()}
        onImportLocal={() => void handleImportLocal()}
      />

      <InstallDialog
        item={installItem}
        onClose={() => setInstallItem(null)}
        installing={installing}
        error={installError}
        methodIndex={installMethodIndex}
        onMethodIndexChange={setInstallMethodIndex}
        paramValues={installParams}
        onParamChange={(key, value) => setInstallParams((current) => ({ ...current, [key]: value }))}
        customName={installCustomName}
        onCustomNameChange={setInstallCustomName}
        onInstall={() => void handleInstall()}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup data-testid="mcp-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除服务器「{deleteTarget?.config.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后该服务器的连接会立即断开，其工具与资源不再可用；保存在本机的密钥也会被清除，此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline">取消</Button>} />
            <Button
              variant="destructive"
              disabled={deleting}
              data-testid="mcp-delete-confirm"
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? "删除中..." : "确认删除"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
