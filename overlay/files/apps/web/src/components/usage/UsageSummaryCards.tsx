import { formatCount, formatPercent } from "@t3tools/shared/usageFormat";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { useGT } from "gt-react";
import { ActivityIcon, CoinsIcon, DatabaseIcon, PencilIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { cacheHitRate } from "./usageBreakdown";
import { useUsageDisplay } from "./usageDisplay";
import { CNY_RATE_RANGE, DEFAULT_CNY_PER_USD } from "./usagePagePreferences";

function ExchangeRate({
  rate,
  onSave,
}: {
  readonly rate: number;
  readonly onSave: (rate: number) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const save = (next: number) => {
    onSave(next);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<InlineButton tone="muted" />}
        aria-label={gt("Edit exchange rate")}
        className="max-w-full [--inline-button-text-align:left] [--inline-button-white-space:normal]"
      >
        {gt("1 USD ≈ {rate} CNY", { rate: String(rate) })}
        <PencilIcon aria-hidden className="size-3 shrink-0" />
      </PopoverTrigger>
      <PopoverPopup width="sm">
        <PopoverTitle>{gt("Exchange rate")}</PopoverTitle>
        <form
          className="mt-3 flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            save(Number(new FormData(event.currentTarget).get("rate")));
          }}
        >
          <label className="flex items-center gap-2 text-sm whitespace-nowrap">
            1 {gt("USD")} =
            <Input
              name="rate"
              type="number"
              inputMode="decimal"
              size="compact"
              min={CNY_RATE_RANGE.minimum}
              max={CNY_RATE_RANGE.maximum}
              step="any"
              required
              defaultValue={rate}
            />
            {gt("CNY")}
          </label>
          <p className="text-xs text-muted-foreground">
            {gt("Used only for estimates on this device. Does not update automatically.")}
          </p>
          <div className="flex items-center justify-between gap-2">
            <Button size="compact" variant="ghost-muted" onClick={() => save(DEFAULT_CNY_PER_USD)}>
              {gt("Restore default")}
            </Button>
            <Button type="submit" size="compact">
              {gt("Save")}
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

function SummaryCard({
  icon,
  label,
  value,
  children,
  bar,
  className,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly value: string;
  readonly children: ReactNode;
  readonly bar?: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-1 rounded-xl bg-primary/5 px-3.5 py-3 dark:bg-foreground/5",
        className,
      )}
    >
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {label}
      </dt>
      <dd className="flex items-center gap-3 text-lg font-semibold tracking-tight tabular-nums wrap-anywhere sm:text-xl lg:text-2xl">
        {value}
        {bar}
      </dd>
      <dd className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {children}
      </dd>
    </div>
  );
}

export function UsageSummaryCards({
  merged,
  unpricedLabel,
  loading,
  onRateChange,
}: {
  readonly merged: MergedUsage;
  readonly unpricedLabel: string | null;
  readonly loading: boolean;
  readonly onRateChange: (rate: number) => void;
}) {
  const gt = useGT();
  const { locale, rate, formatCost, formatTokens } = useUsageDisplay();
  const hitRate = cacheHitRate(merged);
  const { unpricedShare, cacheSavingsUsd } = merged.costQuality;
  const costStatusNote =
    unpricedShare > 0
      ? gt("{share} of records unpriced", { share: formatPercent(unpricedShare) })
      : gt("API estimate");

  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-2.5 transition-opacity sm:grid-cols-2 md:grid-cols-3",
        loading && "opacity-40 delay-150",
      )}
    >
      <SummaryCard
        icon={<ActivityIcon aria-hidden />}
        label={gt("Tokens")}
        value={formatTokens(merged.totalTokens)}
      >
        {gt("{count, plural, one {{formatted} session} other {{formatted} sessions}}", {
          count: merged.sessions,
          formatted: formatCount(merged.sessions, locale),
        })}
      </SummaryCard>
      <SummaryCard
        icon={<CoinsIcon aria-hidden />}
        label={rate !== null ? gt("Estimated cost (CNY)") : gt("Estimated cost (USD)")}
        value={unpricedLabel ?? formatCost(merged.costUsd)}
      >
        {rate !== null ? (
          <span className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span>{costStatusNote}</span>
            <ExchangeRate rate={rate} onSave={onRateChange} />
          </span>
        ) : (
          costStatusNote
        )}
      </SummaryCard>
      <SummaryCard
        className="sm:col-span-2 md:col-span-1"
        icon={<DatabaseIcon aria-hidden />}
        label={gt("Cache hit rate")}
        value={hitRate === null ? gt("Not available") : formatPercent(hitRate)}
        bar={
          hitRate !== null && (
            <span
              aria-hidden
              className="ms-auto h-1.5 w-1/3 overflow-hidden rounded-full bg-foreground/10"
            >
              <span
                className="block h-full rounded-full bg-primary transition-[width] duration-300 ease-(--xtwork-ease-out) motion-reduce:transition-none"
                style={{ width: `${hitRate * 100}%` }}
              />
            </span>
          )
        }
      >
        <span className="inline-flex flex-wrap items-center gap-1">
          {gt("Cache savings")}
          <span className="font-medium text-success-foreground tabular-nums">
            {unpricedLabel ?? formatCost(cacheSavingsUsd)}
          </span>
        </span>
      </SummaryCard>
    </dl>
  );
}
