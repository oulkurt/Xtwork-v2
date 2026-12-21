# 用量统计的 CNY 估算、Token 本地化与缓存命中率

## 币种展示

用量页继续以 USD 原始成本作为聚合基准，同时支持 USD 和 CNY 展示。中文界面默认选择 CNY，其他界面默认选择 USD。CNY 汇率保存在用量页偏好中，默认值是 `6.6808`，可在设置控件中调整并持久化。切换币种只影响显示格式和估算金额，不改变服务端回传的 USD 数据。

模型详情、总览卡片、供应商明细、时间图表和成本分段都复用 `useUsageDisplay` 的格式化函数。CNY 显示使用 USD 成本乘以当前汇率，未知成本继续显示未定价状态。

## Token 格式化

`overlay/files/apps/web/src/components/usage/usageDisplay.ts` 统一提供本地化 Token 格式化。英文使用 `K`、`M`、`B` 等短单位，中文使用万、亿等单位，并按当前 UI locale 选择格式。Token 数量使用整数四舍五入，显示格式不会改变统计值。

## 缓存命中率

缓存命中率只在输入 token 总量大于零时计算，公式是：

`cachedInputTokens / (uncachedInputTokens + cachedInputTokens + cacheCreationTokens)`

没有输入 token 时显示不可用。缓存写入 token 计入未命中侧，因此命中率反映实际从缓存读取的输入比例。总览卡片同时展示命中率进度条和缓存节省的 USD 估算。

## Limits 视图

近期用量页面隐藏 limits 视图和 `usage.limits` 快捷键命令。用户从 limits 视图切回用量或成本视图时，已保存的时间范围、隐藏供应商和其他筛选偏好会保留。旧偏好若仍记录 `metric: "limits"`，读取时会迁移到成本视图，避免重新打开一个已隐藏的页面。

## 相关实现与验证

主要实现位于 `overlay/files/apps/web/src/components/usage/UsageSummaryCards.tsx`、`overlay/files/apps/web/src/components/usage/usageDisplay.ts` 和 `overlay/patches/068-usage-display.patch`。用量格式化、缓存命中率、偏好迁移和 limits 状态行为的样例测试也在 `068-usage-display.patch` 中。

```sh
node scripts/prepare.mjs
cd .build/t3code/apps/web && pnpm exec vp run typecheck
pnpm exec vp test run src/components/usage
```
