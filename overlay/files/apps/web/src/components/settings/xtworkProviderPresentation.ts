import {
  isBuiltInXtworkAssistant,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";
import { formatProviderDriverKindLabel } from "../../providerModels";

export type ProviderDisplayKind =
  | "checking"
  | "disabled"
  | "built_in_unconfigured"
  | "unconfigured"
  | "not_installed"
  | "update_required"
  | "unauthenticated"
  | "ready"
  | "attention"
  | "unavailable";

export type ProviderDisplayStatusKey =
  | "disabled"
  | "error"
  | "neutral"
  | "ready"
  | "warning";

export interface ProviderStatusPresentation {
  readonly kind: ProviderDisplayKind;
  readonly statusKey: ProviderDisplayStatusKey;
  readonly headline: string;
  readonly detail: string | null;
}

const ANTIGRAVITY_UNCHECKED_AUTH_TYPES = new Set([
  "oauth-personal",
  "oauth-business",
]);

const SENSITIVE_PATH_OR_ENV_RE =
  /(?:^|[\s"'`(:])(?:\/(?:Users|home|var|tmp|opt|private|Applications|Library|usr|etc|mnt|root)\/|[A-Za-z]:\\|~\/)|\b(?:CODEX_HOME|CLAUDE_CONFIG_DIR|ANTHROPIC_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+|XTWORK_[A-Z0-9_]+|PATH)\b|app-server provider probe failed|has not been installed|团队授权/i;

export function isBuiltInAssistantSnapshot(
  provider:
    | Pick<ServerProvider, "instanceId" | "driver" | "isBuiltInAssistant">
    | null
    | undefined,
): boolean {
  return (
    provider != null &&
    isBuiltInXtworkAssistant(
      provider.instanceId,
      provider.driver,
      provider.isBuiltInAssistant,
    )
  );
}

export function hasRealBuiltInModels(
  provider: Pick<ServerProvider, "models"> | null | undefined,
): boolean {
  return Boolean(provider?.models.some((model) => model.slug !== "default"));
}

export function isProviderProbePending(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider) return true;
  if (!provider.enabled || provider.status === "disabled") return false;
  if (provider.probePending === true) return true;
  if (isBuiltInAssistantSnapshot(provider)) {
    return (
      provider.installed &&
      provider.version === null &&
      provider.status === "warning" &&
      provider.auth.status === "unknown"
    );
  }
  return (
    provider.driver !== "acpRegistry" &&
    !provider.installed &&
    provider.version === null &&
    provider.status === "warning" &&
    provider.auth.status === "unknown"
  );
}

export function isPiDiscoveryFailedSnapshot(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider || provider.driver !== "pi") return false;
  if (!provider.enabled || !provider.installed || isProviderProbePending(provider)) {
    return false;
  }
  if (provider.status === "error" || provider.availability === "unavailable") {
    return false;
  }
  return provider.auth.status === "unknown" && provider.auth.type !== "builtIn";
}

export function isBuiltInAssistantModelUnconfigured(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider || !isBuiltInAssistantSnapshot(provider)) return false;
  if (
    !provider.enabled ||
    provider.status !== "warning" ||
    !provider.installed ||
    provider.availability === "unavailable" ||
    isProviderProbePending(provider)
  ) {
    return false;
  }
  return !hasRealBuiltInModels(provider);
}

export function isAntigravitySignInUncheckedProvider(
  provider: ServerProvider,
): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      ANTIGRAVITY_UNCHECKED_AUTH_TYPES.has(provider.auth.type))
  );
}

export function classifyProviderDisplayKind(
  provider: ServerProvider | null | undefined,
): ProviderDisplayKind {
  if (!provider) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (isProviderProbePending(provider)) return "checking";

  if (isBuiltInAssistantSnapshot(provider)) {
    if (
      !provider.installed ||
      provider.status === "error" ||
      provider.availability === "unavailable"
    ) {
      return "unavailable";
    }
    if (isPiDiscoveryFailedSnapshot(provider)) {
      return "attention";
    }
    if (isBuiltInAssistantModelUnconfigured(provider)) {
      return "built_in_unconfigured";
    }
    return provider.status === "ready" ? "ready" : "attention";
  }

  if (provider.availability === "unavailable") return "unavailable";

  if (!provider.installed) {
    if (provider.driver === "acpRegistry") {
      if (provider.status === "error") return "unavailable";
      return provider.version === null && provider.setup?.canInstall !== true
        ? "unconfigured"
        : "not_installed";
    }
    return "not_installed";
  }

  if (provider.auth.status === "unauthenticated") return "unauthenticated";

  if (
    provider.compatibilityAdvisory?.status === "broken" ||
    provider.compatibilityAdvisory?.status === "unsupported"
  ) {
    return "update_required";
  }

  if (provider.status === "error") return "unavailable";
  if (isPiDiscoveryFailedSnapshot(provider)) return "attention";
  if (provider.status === "warning") return "attention";
  return "ready";
}

export function resolveProviderDisplayName(provider: ServerProvider): string {
  const custom = provider.displayName?.trim();
  if (custom) return custom;
  if (isBuiltInAssistantSnapshot(provider)) return "小瞳";
  if (provider.driver === "claudeAgent") return "Claude Code";
  if (provider.driver === "codex") return "Codex";
  return formatProviderDriverKindLabel(provider.driver);
}

function resolveIsZh(locale?: string): boolean {
  return (locale ?? getActiveLocale()).trim().toLowerCase().startsWith("zh");
}

function formatAuthMethodLabel(
  auth: Pick<ServerProvider["auth"], "label" | "type">,
  resolve: MessageResolver,
  isZh: boolean,
): string | undefined {
  if (auth.type === "customEndpoint") {
    return isZh ? "自定义接口" : resolve(msg("Custom API endpoint"));
  }
  if (auth.type === "builtIn") return undefined;
  if (auth.type === "pi") return "小瞳 Agent";
  return auth.label ?? auth.type;
}

function safeEnglishDetail(
  provider: ServerProvider,
  fallback: string | null,
): string | null {
  const raw = provider.message?.trim();
  if (!raw || SENSITIVE_PATH_OR_ENV_RE.test(raw)) return fallback;
  return raw;
}

export function formatProviderStatusPresentation(
  provider: ServerProvider | undefined,
  options?: {
    readonly locale?: string | undefined;
    readonly resolve?: MessageResolver | undefined;
  },
): ProviderStatusPresentation {
  const resolve = options?.resolve ?? m;
  const isZh = resolveIsZh(options?.locale);

  if (!provider) {
    return {
      kind: "checking",
      statusKey: "neutral",
      headline: isZh ? "探测中" : resolve(msg("Checking provider status")),
      detail: isZh
        ? "正在检测安装与状态，请稍候。"
        : resolve(
            msg("Waiting for the server to report installation and authentication details."),
          ),
    };
  }

  const kind = classifyProviderDisplayKind(provider);
  const name = resolveProviderDisplayName(provider);
  const isBuiltIn = isBuiltInAssistantSnapshot(provider);

  switch (kind) {
    case "disabled":
      return {
        kind,
        statusKey: "disabled",
        headline: isZh ? "已禁用" : resolve(msg("Disabled", { $context: "provider status" })),
        detail: isZh
          ? "已停用，开启后即可在新对话中使用。"
          : safeEnglishDetail(
              provider,
              resolve(msg("This provider is installed but disabled for new sessions in 小瞳 Work.")),
            ),
      };

    case "checking":
      return {
        kind,
        statusKey: "neutral",
        headline: isZh ? "探测中" : "Checking status",
        detail: isBuiltIn
          ? isZh
            ? "正在检查内置运行环境…"
            : "Checking built-in runtime…"
          : isZh
            ? `正在检测 ${name} 状态…`
            : `Checking ${name} status…`,
      };

    case "built_in_unconfigured":
      return {
        kind,
        statusKey: "neutral",
        headline: isZh ? "内置 · 待连接模型" : "Built-in · Model not connected",
        detail: isZh
          ? "运行环境已就绪，请前往「模型渠道」连接可用模型。"
          : "Runtime is ready. Connect a model in Model Channels.",
      };

    case "unconfigured":
      return {
        kind,
        statusKey: "warning",
        headline: isZh ? "未配置" : "Not configured",
        detail: isZh
          ? `尚未完成 ${name} 配置，请前往智能体设置补全配置。`
          : `${name} is not configured yet. Complete setup in provider settings.`,
      };

    case "not_installed": {
      const zhDetail =
        provider.driver === "claudeAgent"
          ? "尚未安装 Claude Code，可前往智能体设置一键安装或在终端安装后刷新。"
          : provider.driver === "codex"
            ? "尚未安装 Codex，可前往智能体设置一键安装或使用 ChatGPT 登录。"
            : `尚未安装 ${name}，请前往智能体设置完成安装。`;
      const enFallback = `${name} is not installed yet. Open provider settings to install it.`;
      return {
        kind,
        statusKey: provider.status === "error" ? "error" : "warning",
        headline: isZh
          ? "未安装"
          : resolve(msg("Not found", { $context: "provider status, CLI is missing" })),
        detail: isZh ? zhDetail : safeEnglishDetail(provider, enFallback),
      };
    }

    case "unauthenticated": {
      const authLabel = formatAuthMethodLabel(provider.auth, resolve, isZh);
      const zhDetail =
        provider.driver === "claudeAgent"
          ? "Claude Code 尚未登录，请前往智能体设置或终端完成登录后刷新。"
          : provider.driver === "codex"
            ? "Codex 尚未登录，请前往智能体设置登录或使用 ChatGPT 账号登录。"
            : `${name} 尚未登录，请前往智能体设置完成登录。`;
      const enFallback = `${name} is not signed in. Open provider settings to sign in.`;
      return {
        kind,
        statusKey: provider.status === "error" ? "error" : "warning",
        headline: isZh
          ? "未登录"
          : authLabel
            ? resolve(msg("Not authenticated · {method}", { method: authLabel }))
            : resolve(msg("Not authenticated")),
        detail: isZh ? zhDetail : safeEnglishDetail(provider, enFallback),
      };
    }

    case "update_required": {
      const broken = provider.compatibilityAdvisory?.status === "broken";
      const compatMessage = provider.compatibilityAdvisory?.message?.trim();
      return {
        kind,
        statusKey: broken ? "error" : "warning",
        headline: isZh
          ? broken
            ? "版本不兼容"
            : "需更新"
          : broken
            ? "Incompatible"
            : "Update required",
        detail: isZh
          ? `${name} 需要先更新版本后才能继续使用。`
          : compatMessage && !SENSITIVE_PATH_OR_ENV_RE.test(compatMessage)
            ? compatMessage
            : `${name} requires an update before it can be used.`,
      };
    }

    case "unavailable": {
      const zhDetail = isBuiltIn
        ? !provider.installed
          ? "内置小瞳运行环境缺失，请重新安装或修复应用。"
          : "内置小瞳运行环境启动失败，请刷新重试或修复应用。"
        : provider.installed
          ? `${name} 状态检测失败或运行异常，请刷新重试或检查本地环境。`
          : `${name} 探测失败或当前不可用，请刷新重试或检查配置。`;
      const enFallback = isBuiltIn
        ? "Built-in runtime is unavailable. Refresh or repair the app."
        : resolve(msg("The provider failed its startup checks."));
      return {
        kind,
        statusKey: "error",
        headline: isZh ? "不可用" : resolve(msg("Unavailable", { $context: "provider status" })),
        detail: isZh ? zhDetail : safeEnglishDetail(provider, enFallback),
      };
    }

    case "attention": {
      if (isAntigravitySignInUncheckedProvider(provider)) {
        return {
          kind,
          statusKey: "neutral",
          headline: resolve(msg("Installed · Sign-in not checked")),
          detail: isZh ? "已安装，将在首次使用时检查登录状态。" : safeEnglishDetail(provider, null),
        };
      }
      if (isPiDiscoveryFailedSnapshot(provider)) {
        const hasCachedModels = hasRealBuiltInModels(provider);
        return {
          kind,
          statusKey: "warning",
          headline: isZh ? "模型检测失败" : "Model check failed",
          detail: hasCachedModels
            ? isZh
              ? "运行环境可用，但刷新模型列表失败，当前显示上次缓存结果，请刷新重试。"
              : "Runtime is available, but model discovery failed. Showing cached models; refresh to retry."
            : isZh
              ? "运行环境可用，但模型列表检测失败，请刷新重试。"
              : "Runtime is available, but model discovery failed. Refresh to retry.",
        };
      }
      const zhDetail = `${name} 已安装，但暂未完成状态或模型校验，请刷新重试。`;
      const enFallback = resolve(
        msg("The provider is installed, but the server could not fully verify it."),
      );
      return {
        kind,
        statusKey: "warning",
        headline: isZh ? "需留意" : resolve(msg("Needs attention")),
        detail: isZh ? zhDetail : safeEnglishDetail(provider, enFallback),
      };
    }

    case "ready": {
      if (isBuiltIn) {
        return {
          kind,
          statusKey: "ready",
          headline: isZh ? "内置 · 已就绪" : "Built-in · Ready",
          detail: null,
        };
      }
      if (provider.auth.status === "authenticated") {
        const authLabel = formatAuthMethodLabel(provider.auth, resolve, isZh);
        return {
          kind,
          statusKey: "ready",
          headline: isZh
            ? authLabel
              ? `已登录 · ${authLabel}`
              : "已登录"
            : authLabel
              ? resolve(msg("Authenticated · {method}", { method: authLabel }))
              : resolve(msg("Authenticated")),
          detail: isZh ? null : safeEnglishDetail(provider, null),
        };
      }
      return {
        kind,
        statusKey: "ready",
        headline: isZh ? "可用" : resolve(msg("Available", { $context: "provider status" })),
        detail: isZh ? null : safeEnglishDetail(provider, null),
      };
    }
  }
}
