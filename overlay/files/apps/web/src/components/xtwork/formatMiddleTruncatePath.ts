export function formatMiddleTruncatePath(rawPath: string, maxLength = 42): string {
  const trimmed = rawPath.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const separator = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  const parts = trimmed.split(separator).filter(Boolean);
  if (parts.length <= 2) {
    const keepHead = Math.max(8, Math.floor((maxLength - 1) * 0.4));
    const keepTail = Math.max(10, maxLength - keepHead - 1);
    return `${trimmed.slice(0, keepHead)}…${trimmed.slice(-keepTail)}`;
  }
  const hasLeadingSep = trimmed.startsWith(separator);
  const firstPart = parts[0] ?? "";
  const prevPart = parts[parts.length - 2] ?? "";
  const lastPart = parts[parts.length - 1] ?? "";
  const rootPrefix = hasLeadingSep ? `${separator}${firstPart}` : firstPart;
  const tailTwo = `${prevPart}${separator}${lastPart}`;
  const candidate = `${rootPrefix}${separator}…${separator}${tailTwo}`;
  if (candidate.length <= maxLength) return candidate;
  const compact = `${rootPrefix}${separator}…${separator}${lastPart}`;
  if (compact.length <= maxLength) return compact;
  const availableTail = Math.max(10, maxLength - rootPrefix.length - 3);
  return `${rootPrefix}${separator}…${lastPart.slice(-availableTail)}`;
}
