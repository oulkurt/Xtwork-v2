# Pi 1.10.0 与渠道 Mix 路由

## 范围

小瞳 Work 的 bundled Pi runtime 目标版本是 Pi 1.10.0。渠道能力矩阵由 `runtime/providerCatalog.ts` 提供，版本标识为 `pi-1.10.0-v1`。它为各供应商记录协议、认证方式、模型能力、连通性验证策略和验证等级。

Pi 的运行时配置由 `runtime/gateway.ts` 编译到 `models.json` 与 `settings.json`。渠道元数据与 `mixEnabled` 持久化在 `<dataDir>/channels/channels.json`。API Key、OAuth access token 和 refresh token 只进入系统 SecretStore，HTTP 返回值和 renderer payload 只包含脱敏渠道信息。

## 渠道 Mix

每个渠道有独立的 `mixEnabled` 布尔值，创建和更新渠道时都可以设置。旧数据加载时缺少该字段会按 `false` 处理，因此 Mix 是显式 opt-in。

开启 Mix 后，网关只从该渠道中选择启用模型，并按 `selectMixCandidates` 的规则保留候选。候选必须至少有两个模型，且会按模型 API 归组，优先使用数量最多的 API。有效候选不足两个时不会暴露合成模型。

满足条件的渠道会暴露一个 `<channel-id>/mix` 模型。合成模型的 reasoning、上下文窗口、最大输出 token 和图片输入能力取所有候选的共同能力边界。请求 Mix 时，Pi 网关按候选状态选择实际模型，并在候选失败时尝试下一个候选。

## 评分、冷却与重试

Mix 候选维护内存中的连通性和 TTFB 状态。连通性得分占 62.5%，速度得分占 37.5%。TTFB 使用 alpha 为 `0.3` 的 EWMA 更新。候选处于冷却期时得分为负值，正常候选优先。

可重试的上游 HTTP 状态会触发下一个候选。失败候选采用指数退避冷却，第一次为 60 秒，随后按指数增长，最长 30 分钟。请求中途已经开始输出后，网关不会把部分输出静默切换到另一候选。非可重试状态或最后一个候选失败时直接返回原错误。

这些状态只用于当前网关进程的路由选择，渠道凭据和冷却状态不会写入 `channels.json`。

## 前端开关

设置页的模型渠道面板由 `overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx` 提供。每个可编辑渠道显示 Mix 开关，开关状态通过渠道更新 API 写回 `mixEnabled`。团队渠道的不可变字段和凭据边界继续由服务端校验。

## 验证命令

```sh
node scripts/prepare.mjs
cd .build/t3code/apps/server && pnpm run typecheck
cd ../web && pnpm exec vp run typecheck
cd ../../.. && node --test runtime/providerCatalog.test.ts runtime/gateway.test.ts runtime/channelManager.test.ts
```

针对 Mix 的回归测试位于 `runtime/gateway.test.ts`、`runtime/channelManager.test.ts`、`runtime/providerCatalog.test.ts` 和 `overlay/files/apps/server/src/xtwork/modelChannelsRoutes.test.ts`。
