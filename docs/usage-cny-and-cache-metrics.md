# 用量统计的 CNY 估算、Token 本地化与缓存命中率

## 币种展示

用量页继续以 USD 原始成本作为聚合基准，同时支持 USD 和 CNY 展示。中文界面默认选择 CNY，其他界面默认选择 USD。CNY 汇率保存在用量页偏好中，默认值是 `6.6808`，可在设置控件中调整并持久化。切换币种只影响显示格式和估算金额，不改变服务端回传的 USD 数据。

总览并列展示 USD 和 CNY 两张费用卡片，切换币种后两张卡片都保留。模型详情、供应商明细、时间图表和成本分段复用 `useUsageDisplay` 的格式化函数。CNY 显示使用 USD 成本乘以当前汇率，未知成本继续显示未定价状态。

## Token 格式化

`068-usage-display.patch` 在 `packages/shared/src/usageFormat.ts` 中实现 `formatTokens`，Web 端的 `usageDisplay.ts` 传入当前界面语言。英文使用 `K`、`M`、`B` 等短单位，中文使用万、亿等单位，并按当前 UI locale 选择格式。Token 数量先由 `Math.round` 四舍五入到整数，再按语言和数量级用 `Intl.NumberFormat` 的 compact 格式缩写。缩写可以带小数，例如中文的 `48.8万`、英文的 `4.27B`。英文不足一千时按普通整数显示。

## 缓存命中率

缓存命中率只在输入 token 总量大于零时计算，公式是：

`cachedInputTokens / (uncachedInputTokens + cachedInputTokens + cacheCreationTokens)`

没有输入 token 时显示不可用。缓存写入 token 计入未命中侧，因此命中率反映实际从缓存读取的输入比例。有命中率时，总览卡片还显示进度条。缓存节省额由 `formatCost(cacheSavingsUsd)` 按当前所选币种展示，未定价时显示未定价提示。

## Limits 视图

近期用量页面隐藏 limits 视图和 `usage.limits` 快捷键命令。读取含 `metric: "limits"` 的有效历史偏好时，自动将指标迁移到成本视图（`cost`），保留原有时间范围、隐藏供应商、币种及汇率。

## 相关实现与验证

主要实现位于 `overlay/files/apps/web/src/components/usage/UsageSummaryCards.tsx`、`overlay/files/apps/web/src/components/usage/usageDisplay.ts` 和 `overlay/patches/068-usage-display.patch`。用量格式化、缓存命中率、偏好迁移和 limits 状态行为的样例测试也在 `068-usage-display.patch` 中。

```sh
node scripts/prepare.mjs
(cd .build/t3code/apps/web && pnpm exec vp run typecheck && pnpm exec vp test run --project unit src/components/usage)
(cd .build/t3code/packages/shared && pnpm exec vp test run src/usageFormat.test.ts)
```
