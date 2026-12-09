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
  const rootPrefix = hasLeadingSep ? `${separator}${parts[0]}` : parts[0];
  const tailTwo = `${parts[parts.length - 2]}${separator}${parts[parts.length - 1]}`;
  const candidate = `${rootPrefix}${separator}…${separator}${tailTwo}`;
  if (candidate.length <= maxLength) return candidate;
  const tailOne = parts[parts.length - 1];
  const compact = `${rootPrefix}${separator}…${separator}${tailOne}`;
  if (compact.length <= maxLength) return compact;
  const availableTail = Math.max(10, maxLength - rootPrefix.length - 3);
  return `${rootPrefix}${separator}…${tailOne.slice(-availableTail)}`;
}
