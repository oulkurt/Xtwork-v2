import { USAGE_CONTRACT_VERSION } from "@t3tools/contracts";
import { mergeUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UsageSummaryCards } from "./UsageSummaryCards";
import { UsageCnyRate } from "./usageDisplay";
import { DEFAULT_CNY_PER_USD } from "./usagePagePreferences";

const emptyUsage = mergeUsage([], USAGE_CONTRACT_VERSION);

function makeUsage(overrides: Partial<MergedUsage> = {}): MergedUsage {
  return {
    ...emptyUsage,
    totalTokens: 488_000,
    uncachedInputTokens: 100_000,
    cachedInputTokens: 300_000,
    cacheCreationTokens: 40_000,
    outputTokens: 48_000,
    costUsd: 10,
    sessions: 14,
    costQuality: { ...emptyUsage.costQuality, cacheSavingsUsd: 2 },
    ...overrides,
  };
}

describe("UsageSummaryCards", () => {
  it("renders one currency-matched estimated cost card and updates or restores the CNY rate", async () => {
    const usage = makeUsage();
    const onRateChange = vi.fn();

    await using screen = await render(
      <UsageCnyRate value={null}>
        <UsageSummaryCards
          merged={usage}
          unpricedLabel={null}
          loading={false}
          onRateChange={onRateChange}
        />
      </UsageCnyRate>,
    );

    const cardTerms = () =>
      Array.from(screen.container.querySelectorAll("dt")).map((el) => el.textContent?.trim());

    expect(cardTerms()).toEqual(["Tokens", "Estimated cost (USD)", "Cache hit rate"]);
    await expect.element(screen.getByText("$10.00")).toBeVisible();
    await expect.element(screen.getByText("$2.00")).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit exchange rate" }).elements()).toEqual([]);

    await screen.rerender(
      <UsageCnyRate value={7}>
        <UsageSummaryCards
          merged={usage}
          unpricedLabel={null}
          loading={false}
          onRateChange={onRateChange}
        />
      </UsageCnyRate>,
    );

    expect(cardTerms()).toEqual(["Tokens", "Estimated cost (CNY)", "Cache hit rate"]);
    await expect.element(screen.getByText("CN¥70.00")).toBeVisible();
    await expect.element(screen.getByText("CN¥14.00")).toBeVisible();
    await expect.element(screen.getByText("API estimate")).toBeVisible();

    const rateButton = screen.getByRole("button", { name: "Edit exchange rate" });
    await expect.element(rateButton).toHaveTextContent("1 USD ≈ 7 CNY");
    await userEvent.click(rateButton);

    const input = page.getByRole("spinbutton");
    await userEvent.clear(input);
    await userEvent.type(input, "7.5");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(onRateChange).toHaveBeenLastCalledWith(7.5);

    await userEvent.click(rateButton);
    await userEvent.click(page.getByRole("button", { name: "Restore default" }));
    expect(onRateChange).toHaveBeenLastCalledWith(DEFAULT_CNY_PER_USD);
  });

  it("keeps unpriced notes and CNY exchange rate editing for partial and full unpriced usage", async () => {
    await using screen = await render(
      <UsageCnyRate value={7}>
        <UsageSummaryCards
          merged={makeUsage({
            costQuality: { ...emptyUsage.costQuality, unpricedShare: 0.25, cacheSavingsUsd: 2 },
          })}
          unpricedLabel={null}
          loading={false}
          onRateChange={() => {}}
        />
      </UsageCnyRate>,
    );

    await expect.element(screen.getByText("CN¥70.00")).toBeVisible();
    await expect.element(screen.getByText("25.0% of records unpriced")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit exchange rate" }))
      .toHaveTextContent("1 USD ≈ 7 CNY");

    await screen.rerender(
      <UsageCnyRate value={7}>
        <UsageSummaryCards
          merged={makeUsage({
            costUsd: 0,
            costQuality: { ...emptyUsage.costQuality, unpricedShare: 1, cacheSavingsUsd: 0 },
          })}
          unpricedLabel="Unpriced"
          loading={false}
          onRateChange={() => {}}
        />
      </UsageCnyRate>,
    );

    expect(screen.getByText("Unpriced").elements()).toHaveLength(2);
    await expect.element(screen.getByText("100.0% of records unpriced")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit exchange rate" }))
      .toHaveTextContent("1 USD ≈ 7 CNY");
  });
});
