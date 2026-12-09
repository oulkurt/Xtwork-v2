export interface FormatXtworkErrorOptions {
  readonly lang?: "zh" | "en";
  readonly fallback?: string;
  readonly draftPreserved?: boolean;
}

const RAW_HTTP_PATTERN = /^(?:请求失败\s*[（(]?(?:HTTP\s*)?|HTTP\s*)(\d{3})[)）]?$/i;

function statusMessage(status: number, lang: "zh" | "en"): string {
  if (status === 401 || status === 403) {
    return lang === "en"
      ? "Permission expired or denied. Please sign in or verify access and try again."
      : "当前权限已失效或无访问权限，请重新验证后再试。";
  }
  if (status === 404) {
    return lang === "en"
      ? "The target item was not found. Refresh to sync the latest state."
      : "目标内容不存在或已被移除，请刷新后查看最新状态。";
  }
  if (status === 408) {
    return lang === "en"
      ? "The request timed out. Check your connection and try again."
      : "请求响应超时，请检查连接状态后重试。";
  }
  if (status === 409) {
    return lang === "en"
      ? "This item was updated elsewhere. Refresh to review the latest version."
      : "内容已在别处更新，请先刷新核对最新版本。";
  }
  if (status === 413) {
    return lang === "en"
      ? "The attachment or content exceeds the size limit."
      : "提交的内容或附件过大，请精简后再试。";
  }
  if (status === 429) {
    return lang === "en"
      ? "Too many requests in a short time. Wait a moment and try again."
      : "操作过于频繁，请稍等几秒后再试。";
  }
  if (status >= 500) {
    return lang === "en"
      ? "The local service is temporarily unavailable. Please try again shortly."
      : "服务暂时不可用，请稍后重试。";
  }
  return lang === "en"
    ? "The operation could not be completed. Please try again."
    : "操作未能完成，请稍后重试。";
}

function appendDraftSafety(message: string, lang: "zh" | "en", draftPreserved?: boolean): string {
  if (!draftPreserved) return message;
  if (lang === "en") {
    if (/not lost|safe|preserved/i.test(message)) return message;
    return `${message} Your local changes were not lost.`;
  }
  if (/未丢失|没有丢失|已保留/.test(message)) return message;
  return `${message} 本地编辑内容没有丢失。`;
}

export function formatXtworkError(cause: unknown, options: FormatXtworkErrorOptions = {}): string {
  const lang = options.lang ?? "zh";
  const raw =
    cause instanceof Error
      ? cause.message.trim()
      : typeof cause === "string"
        ? cause.trim()
        : "";

  if (!raw) {
    const base =
      options.fallback ??
      (lang === "en" ? "Operation failed. Please try again." : "操作失败，请稍后重试。");
    return appendDraftSafety(base, lang, options.draftPreserved);
  }

  const httpMatch = raw.match(RAW_HTTP_PATTERN);
  if (httpMatch?.[1]) {
    const code = Number.parseInt(httpMatch[1], 10);
    return appendDraftSafety(statusMessage(code, lang), lang, options.draftPreserved);
  }

  if (/\b(?:500|502|503|504)\b/.test(raw) && /internal server error|bad gateway|service unavailable|gateway timeout/i.test(raw)) {
    return appendDraftSafety(statusMessage(500, lang), lang, options.draftPreserved);
  }

  if (/failed to fetch|networkerror|load failed|err_connection|econnrefused/i.test(raw)) {
    const base =
      lang === "en"
        ? "Could not reach the service. Check your connection and try again."
        : "连接暂时中断，请检查网络或本地服务状态后重试。";
    return appendDraftSafety(base, lang, options.draftPreserved);
  }

  if (/abort|timed?\s*out/i.test(raw) && !/[\u4e00-\u9fff]/.test(raw)) {
    return appendDraftSafety(statusMessage(408, lang), lang, options.draftPreserved);
  }

  return appendDraftSafety(raw, lang, options.draftPreserved);
}
