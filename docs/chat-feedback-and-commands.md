# Chat feedback and `/feedback` `/fd` commands

## Overview

Desktop users can submit bugs, improvement ideas, and feature requests to the Feedback Board directly from any chat composer without leaving the conversation, through two complementary entry paths:

1. **Slash commands (`/feedback` and `/fd`)**: Type `/feedback` or `/fd` (optionally with an explicit category prefix, description, or pasted screenshots) at the start of the chat composer to open the prefilled in-chat feedback modal immediately without starting an LLM turn.
2. **Natural-language feedback to 小瞳 Agent (and other providers)**: Describe a bug or suggestion about 小瞳 Work directly in chat; the agent invokes the local-only `app__prepare_feedback` MCP tool to render an inline draft receipt card (`FeedbackDraftReceipt`), where the user reviews and submits via the same in-chat feedback modal.

Both paths preserve the existing privacy boundary: no feedback or session diagnostic bundle is ever uploaded automatically without explicit user review and submission, and redacted session diagnostics remain opt-in (`attachSession: false` by default).

## Slash command parsing and composer integration

Command parsing lives in [xtworkFeedback.ts](../overlay/files/packages/shared/src/xtworkFeedback.ts) (`parseFeedbackSlashCommand`, `inferFeedbackCategoryFromText`) and is wired into the upstream composer via [059-chat-feedback-command.patch](../overlay/patches/059-chat-feedback-command.patch).

- **Slash menu discovery**: Typing `/` at prompt start lists built-in `/feedback` and `/fd` items in `useComposerMenuItems.ts` (localized in `zh.json`) and hides them mid-prompt via `slashCommandItemsForPromptPosition`. Any duplicate provider slash command named `feedback` or `fd` (such as Codex's upstream `/feedback`) is filtered out so 小瞳 Work's Feedback Board owns `/feedback` and `/fd` across all providers.
- **Category extraction and inference**:
  - Explicit delimited prefixes are stripped from the prefilled content and mapped to their category: `bug` / `缺陷` / `故障` / `报错` / `问题` → `bug`; `feature` / `feat` / `新功能` / `功能请求` / `需求` → `feature`; `improvement` / `improve` / `suggestion` / `suggest` / `意见` / `建议` / `优化` / `改进` → `improvement`.
  - Natural sentences without a delimiter after a keyword (for example `/fd 问题在于切页会卡顿`) keep the full text untouched and infer category (`bug` / `feature` / `improvement`) from content signals.
  - Bare `/feedback` or `/fd` opens an empty composer modal defaulting to `improvement` (`已有功能意见`).
- **Local execution semantics**: `ChatComposer.tsx` marks `/feedback` and `/fd` drafts as local commands (`draftRunsLocally`) and keeps the send action enabled even when no provider is configured or a turn is running. `useComposerSend.ts` intercepts `/feedback` and `/fd` before turn dispatch, forwards any images currently attached in the composer (`initialImageFiles`), clears the composer prompt and images, and opens the in-chat feedback modal with the current server `threadId` pre-linked for optional diagnostics. Editing a queued message blocks `/feedback` and `/fd` with a warning toast instead of saving it as a queued turn.

## In-chat feedback modal host and agent draft receipts

- **Global host**: [feedbackComposerHost.ts](../overlay/files/apps/web/src/components/feedback/feedbackComposerHost.ts) and [GlobalFeedbackComposerHost.tsx](../overlay/files/apps/web/src/components/feedback/GlobalFeedbackComposerHost.tsx) mount in `_chat.tsx` so any chat route can open [FeedbackComposerDialog.tsx](../overlay/files/apps/web/src/components/feedback/FeedbackComposerDialog.tsx) in place over the conversation.
- **Header board link & toast feedback**: When opened from chat, the dialog header includes an `打开意见箱` button to jump to `/settings/feedback`. Submitting posts to `/api/xtwork/feedback/submit`, closes the modal while keeping the user in their thread, broadcasts `xtwork:feedback-submitted` (which merges the new item into [XtworkFeedbackBoard.tsx](../overlay/files/apps/web/src/components/feedback/XtworkFeedbackBoard.tsx) if mounted), and raises a success toast (`已提交至意见箱 #<number>`) with a `查看意见箱` action linking to `/settings/feedback?item=<number>`.
- **Inline draft receipt upgrade**: [PluginActionReceipt.tsx](../overlay/files/apps/web/src/components/plugins/PluginActionReceipt.tsx) opens `app__prepare_feedback` drafts directly in `GlobalFeedbackComposerHost` when mounted (falling back to `/settings/feedback?draftId=<id>&compose=1` in standalone contexts). If an in-memory server draft expired after a restart, `FeedbackComposerDialog` falls back to the receipt's `fallbackDraft` summary so the user can still edit and submit without losing content. Once submitted, the receipt updates inline to `已提交至意见箱 #<number>` with a `查看 #<number>` button.

## Agent tool exposure and prompt guidance

- **Direct Pi exposure & zero-friction draft creation**: [059-chat-feedback-command.patch](../overlay/patches/059-chat-feedback-command.patch) adds `app__prepare_feedback` to `directTools` in `packages/provider-pi/src/server/mcpExtensionSource.ts` so bundled Pi sessions see the tool directly without an extra `tool_search` step, and adds a concise product-feedback rule to `packages/provider-core/src/server/orchestrationInstructions.ts` for external providers.
- **Local-only read-only hint & security boundary**: [feedbackMcp.ts](../overlay/files/apps/server/src/xtwork/feedbackMcp.ts) marks `app__prepare_feedback` with `readOnlyHint: true` and `Tool.Readonly` because it only stores a redacted in-memory draft and makes zero network or filesystem writes, avoiding redundant tool-approval prompts before the user reviews the draft card. IM threads, protected Navigator threads, and external MCP clients remain fail-closed blocked in both `visibilityLayer` and the tool handler.
- **Built-in agent prompt**: [system-prompt.md](../runtime/pi/system-prompt.md) documents `app__prepare_feedback` so 小瞳 Agent distinguishes 小瞳 Work product feedback from bugs in the user's own code repository and always asks the user to confirm submission via the draft card.

## Verification

- Shared command parser unit tests: [xtworkFeedback.test.ts](../overlay/files/packages/shared/src/xtworkFeedback.test.ts).
- Server MCP tool annotation and fail-closed security tests: [feedbackMcp.test.ts](../overlay/files/apps/server/src/xtwork/feedbackMcp.test.ts) and [feedbackRoutes.test.ts](../overlay/files/apps/server/src/xtwork/feedbackRoutes.test.ts).
- Chromium E2E tests for `/feedback`, `/fd`, screenshot forwarding, duplicate provider command filtering, toast navigation, and in-chat draft receipt submission: [ChatFeedbackCommand.browser.test.tsx](../overlay/files/apps/web/src/components/feedback/ChatFeedbackCommand.browser.test.tsx), [PluginActionReceipt.browser.test.tsx](../overlay/files/apps/web/src/components/plugins/PluginActionReceipt.browser.test.tsx), and [XtworkFeedbackBoard.browser.test.tsx](../overlay/files/apps/web/src/components/feedback/XtworkFeedbackBoard.browser.test.tsx).
