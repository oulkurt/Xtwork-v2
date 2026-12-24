import { formatCny, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useLocale } from "gt-react";
import { createContext, use } from "react";

export const UsageCnyRate = createContext<number | null>(null);

export function useUsageDisplay() {
  const locale = useLocale();
  const rate = use(UsageCnyRate);
  const formatMoney = rate === null ? formatUsd : formatCny;

  return {
    locale,
    rate,
    costScale: rate ?? 1,
    formatCost: (usd: number) => formatMoney(usd * (rate ?? 1), locale),
    formatMoney: (amount: number) => formatMoney(amount, locale),
    formatTokens: (tokens: number) => formatTokens(tokens, locale),
  };
}
