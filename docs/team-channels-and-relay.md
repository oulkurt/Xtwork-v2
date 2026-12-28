# Team Channels and Stateless Relay

## Overview

`xtwork_v2` provides a local-first, host-authoritative Team Channels workspace for office collaboration without storing team messages or attachments in the cloud.

- One organizer hosts the team locally on an isolated HTTP and WebSocket port (default `23111`).
- Teammates join using a single-use URL-fragment invite link (`<base>#<code>[,<lanHost:port>...]`), keeping invite codes out of HTTP query strings and access logs. Connection probing prefers office LAN addresses first and falls back to the stateless Cloudflare Worker relay (`https://relay.skykale.cn` by default, or any user-configured relay URL).
- Personal private conversations, protected/scheduled threads, local files, and desktop admin routes stay unreachable from team endpoints unless the organizer explicitly shares a text snapshot of an eligible thread.
- Team `@小瞳` (`@xiaotong`) turns run on the host machine under a fail-closed Confused Deputy guard, event-driven streaming with image forwarding, per-channel FIFO queueing, pre-flight SQL rate limits, and interruptible generation (`POST /api/team/channels/:id/stop`).

## Architecture and File Ownership

### 1. Shared Domain and Wire Protocol

- [xtworkTeam.ts](../overlay/files/packages/shared/src/xtworkTeam.ts) defines `TEAM_PROTOCOL_VERSION`, `RelayControlFrame` (including `register.hostKey`, `register.capabilities: ["hreq_stream"]`, and chunked upload frames `hreq_chunk` / `hreq_end`), `#code[,lanHost:port]` invite builders and CJK/IDN/full-width-IPv6 tolerant parsers with strict candidate-tier ranking, LAN-first URL ordering, Gravatar hash validation, linear-time Base64 image data-URL parsing (`parseInlineImageDataUrl`), `@小瞳` and teammate mention matchers, `TeamChannel` (`kind: "channel" | "thread"`, `archivedAt`), `TeamMessage` (`sentAtTimeZone`), `TeamShareableThread`, `TeamAuditEntry`, and policy sanitizers.
- [xtworkTeam.test.ts](../overlay/files/packages/shared/src/xtworkTeam.test.ts) verifies invite link generation, chat-paste extraction across CJK punctuation/brackets/dates/IDN/full-width IPv6, candidate priority ranking, mention/topic detection, linear image size/format validation, and policy normalization.

### 2. Stateless Cloudflare Relay (`relay-worker/`)

- [wrangler.toml](../relay-worker/wrangler.toml) binds `TeamRelayRoom` Durable Object (`new_sqlite_classes` for Cloudflare Workers Free and Paid compatibility) on `relay.skykale.cn`.
- [protocol.ts](../relay-worker/src/protocol.ts) mirrors `RelayControlFrame` and adds close-code normalization, SHA-256 routing helpers, and stateless `r2_` room-code derivation (`r2_<sha256("xtwork-relay-v2:" + hostSecret).slice(0, 32)>`).
- [room.ts](../relay-worker/src/room.ts) implements `TeamRelayRoom` using Cloudflare WebSocket Hibernation (`ctx.acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`, `setWebSocketAutoResponse("ping", "pong")`) with zero `setInterval` timers and zero `ctx.storage` writes:
  - Enforces stateless `r2_` host-secret ownership proof across reconnects and hibernation so an open relay room cannot be hijacked after host disconnect.
  - Enforces optional `RELAY_REGISTRATION_KEY` independently of `hostKey`.
  - Negotiates `hreq_stream` chunked streaming uploads up to `24 MiB` for upgraded hosts (while preserving `700 KiB` buffered compatibility for legacy v1 hosts), holding room-level inflight byte budgets until full request settlement.
- [worker.ts](../relay-worker/src/worker.ts) exposes `GET /health`, `GET /agent?th=<sha256(relayCode)>`, and `ALL /c/:code/*`.
- [worker.test.ts](../relay-worker/src/worker.test.ts) verifies `r2_` stateless ownership binding, independent `RELAY_REGISTRATION_KEY` checks, host replacement (`4009`), chunked streaming uploads, legacy v1 capability fallback, inflight byte budgets, WebSocket tunneling, revocation close codes (`4001`), host disconnect cleanup (`1012` / `503`), rate limiting, and zero storage writes.

### 3. Local Team Host, Reverse Tunnel, Member Client, Desktop Routes, and Draft-Only MCP

All server logic lives in standalone overlay files under `overlay/files/apps/server/src/xtwork/` and `overlay/files/apps/server/src/im/`:

- [teamStore.ts](../overlay/files/apps/server/src/xtwork/teamStore.ts): isolated Node 26 `node:sqlite` database at `<t3Home>/team.sqlite` with idempotent schema migrations, indexed queries, pre-flight SQL `COUNT(*)` rate-limit checks, persisted per-channel drafts, offline member/policy caches, durable `revoked_at` membership revocation, non-reused channel IDs, channel rename/archive/unarchive, thread-channel sharing (`kind: "thread"`) with best-effort attachment unlink cleanup on unshare, backward `beforeSeq` and forward `afterSeq` pagination, and legacy `relay_code` preservation until organizer rotation. Plaintext emails stay local and only 64-character SHA-256 Gravatar hashes leave the device.
- [teamWs.ts](../overlay/files/apps/server/src/xtwork/teamWs.ts): zero-dependency RFC 6455 WebSocket server supporting text/binary frames, fragmented continuation frames, Ping/Pong, and application close codes (`4001` revoked).
- [teamHost.ts](../overlay/files/apps/server/src/xtwork/teamHost.ts): standalone `node:http` + `teamWs` listener exposing only `/`, `/invite`, `/api/team/*`, and `/ws/team?token=...&v=1`. Enforces hashed `xtm_...` Scoped Bearer Tokens, immediate socket kick on revocation, connection refusal on stop before draining AI turns, active-channel attachment reference verification, image validation (max 6 `image/*` files, 8 MiB each), `POST /api/team/channels/:id/stop` generation interruption, and serialized per-channel AI execution.
- [teamRelayClient.ts](../overlay/files/apps/server/src/xtwork/teamRelayClient.ts): outbound reverse tunnel client connecting to `${relayUrl}/agent?th=${sha256(relayCode)}` with `hostKey` proof and `capabilities: ["hreq_stream"]`, strict chunked upload validation with concurrency/byte limits and idle timeout reclamation, 20s heartbeats, jittered exponential backoff, and permanent halt on `4001`/`4002`/`4003`/`4009`.
- [teamClient.ts](../overlay/files/apps/server/src/xtwork/teamClient.ts): direct-first LAN (3s) to relay (12s) fallback join and reconnect flow, compensating sync, transparent offline read-only cache (`offlineCached: true`) for channels/messages/members/policy, durable revocation persistence across offline restarts, channel-instance identity checks for late history/search responses, and membership-token binding rejecting cross-team stale reads with `409 TEAM_SESSION_CHANGED`.
- [teamService.ts](../overlay/files/apps/server/src/xtwork/teamService.ts) and [teamRoutes.ts](../overlay/files/apps/server/src/xtwork/teamRoutes.ts): local desktop Effect service (`XtworkTeam`) and Bearer-authenticated `/api/xtwork/team/*` + SSE `/api/xtwork/team/events` routes, covering `PATCH /channels/:id`, `POST /channels/:id/{archive,unarchive,unshare,stop}`, `GET /shareable-threads` (excluding protected and scheduled-task threads), `POST /channels/share`, `GET /audit`, `hostError` / `legacyRelayCode` reporting, and event-driven `streamDomainEvents` AI streaming with image attachment forwarding.
- [XtworkImMcp.ts](../overlay/files/apps/server/src/im/XtworkImMcp.ts) and [XtworkPluginMcp.ts](../overlay/files/apps/server/src/mcp/XtworkPluginMcp.ts): expose four read-only / draft-only desktop MCP tools (`team__channels_list`, `team__messages_read`, `team__messages_search`, `team__draft_stage`) strictly blocked in IM, team, and protected sessions. Personal AI agents can stage drafts into the composer but can never auto-post to team channels.

### 4. Desktop Team UI and Modular Decomposition

The Team frontend under `overlay/files/apps/web/src/components/team/` was decomposed from a single 4,233-line file into focused sibling components while keeping [XtworkTeamView.tsx](../overlay/files/apps/web/src/components/team/XtworkTeamView.tsx) under 700 lines:

- **API, State, and Helpers**: [teamApiClient.ts](../overlay/files/apps/web/src/components/team/teamApiClient.ts), [teamViewHelpers.ts](../overlay/files/apps/web/src/components/team/teamViewHelpers.ts), [teamChannelState.ts](../overlay/files/apps/web/src/components/team/teamChannelState.ts), [teamDelivery.ts](../overlay/files/apps/web/src/components/team/teamDelivery.ts), [useTeamChannels.ts](../overlay/files/apps/web/src/components/team/useTeamChannels.ts), [useTeamDrafts.ts](../overlay/files/apps/web/src/components/team/useTeamDrafts.ts), [useTeamOutbox.ts](../overlay/files/apps/web/src/components/team/useTeamOutbox.ts).
- **Navigation and Onboarding**: [TeamSidebarSlot.tsx](../overlay/files/apps/web/src/components/team/TeamSidebarSlot.tsx), [TeamOnboardingView.tsx](../overlay/files/apps/web/src/components/team/TeamOnboardingView.tsx) (`/team?invite=...` pre-fills link and focuses the display Name input), [TeamChannelRail.tsx](../overlay/files/apps/web/src/components/team/TeamChannelRail.tsx) (active channels with rename/archive, **共享对话** `kind: "thread"` section with host share/unshare, collapsible **已归档** section with reopen, search bar), [TeamThreadPicker.tsx](../overlay/files/apps/web/src/components/team/TeamThreadPicker.tsx).
- **Timeline, Markdown, and Composer**: [TeamTimeline.tsx](../overlay/files/apps/web/src/components/team/TeamTimeline.tsx) (backward `beforeSeq` pagination via `"加载更早消息"`, scroll anchor & per-channel position memory, in-row text selection floating `"引用所选"` toolbar), [TeamMessageRow.tsx](../overlay/files/apps/web/src/components/team/TeamMessageRow.tsx), [TeamMessageMarkdown.tsx](../overlay/files/apps/web/src/components/team/TeamMessageMarkdown.tsx) (`react-markdown` + `remark-gfm`, fenced code copy buttons, sanitized `http:`/`https:`/`mailto:` links, blocked remote Markdown images), [TeamAttachmentImage.tsx](../overlay/files/apps/web/src/components/team/TeamAttachmentImage.tsx), [TeamComposer.tsx](../overlay/files/apps/web/src/components/team/TeamComposer.tsx) (`@` mention keyboard autocomplete, Ask `@小瞳` toggle with decoupled `replyAsk` when replying to humans, archived read-only banner, live draft banner with Undo toast, Stop AI generation button, optimistic non-blocking send with SSE/HTTP reconciliation).
- **Side Drawers and Controls**: [TeamSideDrawer.tsx](../overlay/files/apps/web/src/components/team/TeamSideDrawer.tsx) (mutually exclusive **管理与成员** drawer with **审计日志** tab and **私密侧栏** with `仅自己可见` badge, local scratchpad, and host one-click `"共享到团队"`), [TeamMembers.tsx](../overlay/files/apps/web/src/components/team/TeamMembers.tsx) (local-only teammate nicknames, `#code` invite links, inline armed revoke), [TeamSettings.tsx](../overlay/files/apps/web/src/components/team/TeamSettings.tsx) (`hostError` alert, `legacyRelayCode` one-click upgrade banner, clean-form guards), [TeamControls.tsx](../overlay/files/apps/web/src/components/team/TeamControls.tsx), [teamStyles.css](../overlay/files/apps/web/src/components/team/teamStyles.css).
- **Route and Minimal Upstream Patch**: [overlay/files/apps/web/src/routes/_chat.team.tsx](../overlay/files/apps/web/src/routes/_chat.team.tsx) registers `/team`; [058-team-channels.patch](../overlay/patches/058-team-channels.patch) wires only the shared export, server mount, fail-closed Pi Confused Deputy guard, sidebar slot, and route tree entry.

## Visual Snapshots

![Team workspace light mode with shared threads, archived section, pagination, Markdown AI reply, and @ mention popup](screenshots/team-alma/team-workspace-light.png)

![Team workspace dark mode with Private Side Pane, streaming AI reply, stop controls, and AI draft banner](screenshots/team-alma/team-private-pane-dark.png)

![Host management drawer showing structured Chinese audit log entries](screenshots/team-alma/team-audit-drawer-light.png)

![Narrow 390px responsive layout with compact channel strip and reachable composer](screenshots/team-alma/team-narrow-390-light.png)

## Security Boundaries

1. **Network boundary**: Team Host listens on its dedicated port and serves only `/api/team/*` and `/ws/team`. Desktop admin routes and `/oauth/token` on `127.0.0.1` are never proxied.
2. **Relay ownership and upload boundary**: `r2_` rooms cryptographically bind host registration to the host secret without cloud storage, `RELAY_REGISTRATION_KEY` is enforced independently when configured, and chunked uploads enforce per-room inflight byte budgets and idle timeouts.
3. **Token and session boundary**: Teammates receive per-member `xtm_...` tokens stored as SHA-256 hashes on the host. Revocation invalidates HTTP access immediately, closes live WebSockets with `4001`, persists `revoked_at` across offline restarts, and clears cached channel/member/search views. Cross-team switches discard in-flight reads or return `409 TEAM_SESSION_CHANGED`.
4. **Thread sharing and attachment boundary**: Protected and scheduled-task threads cannot be listed or shared; unsharing immediately revokes message and attachment download access (`404`), stops active AI generation, and performs best-effort file cleanup.
5. **Confused Deputy and Personal AI boundary**: `@小瞳` runs on `xtwork-team-<channelId>` threads with `--no-context-files`, untrusted prompt framing, and fail-closed blocking of host tools in `mcpExtensionSource.ts`. Personal AI agents access Team data only via desktop-only read/draft MCP tools (`team__draft_stage`) and cannot post without human confirmation.
6. **Markdown boundary**: Team Markdown rendering allows only `http:`, `https:`, and `mailto:` links with `rel="noopener noreferrer"` and blocks unsafe schemes and external Markdown image auto-fetches.

## Verification Commands

Use the repository's bundled Node 26 runtime (`.build/node-host-26.13.1/bin` or `.build/mygo/resources/node/bin`) when running local checks:

```bash
export PATH="$PWD/.build/node-host-26.13.1/bin:$PATH"
cd relay-worker && npm run typecheck && npm test
cd ..
node --test overlay/files/packages/shared/src/xtworkTeam.test.ts
node --test overlay/files/apps/server/src/xtwork/team.test.ts
node --test overlay/files/apps/server/src/im/XtworkImMcp.test.ts
node --test overlay/files/apps/server/src/mcp/XtworkPluginMcp.test.ts
node --test scripts/team-relay-e2e.test.ts
node scripts/prepare.mjs
node kubai-icons-kit/audit.mjs
node --test .build/t3code/apps/web/src/components/team/teamViewHelpers.test.ts
cd .build/t3code && pnpm --filter @t3tools/web exec tsc --noEmit
cd apps/web && pnpm exec vp test run --project browser src/components/team/XtworkTeamView.browser.test.tsx src/components/WindowsMyGoTitlebar.browser.test.tsx
cd ../../../..
node scripts/check-all.mjs
cd plugin-host && go vet ./... && go test -race ./...
cd ../shell && go vet ./... && go test ./...
cd ..
node scripts/check-repo-invariants.mjs --diff origin/main
```

## Production Deployment (`relay.skykale.cn`)

Production deployment (live as of 2026-12-09):

- Worker & Custom Domain: `xtwork-relay-worker` on `https://relay.skykale.cn` (Version ID `70e2d9e2-b6ff-458b-a0e9-e7e7764072dc`)
- Binding: `TEAM_RELAY_ROOM` (`TeamRelayRoom` SQLite Durable Object, migration `v1`, zero storage writes)
- Access mode: open stateless relay (`RELAY_REGISTRATION_KEY` unset so desktop clients work out of the box with the default `https://relay.skykale.cn` endpoint)
- Verified live endpoints: `GET https://relay.skykale.cn/health` (`200 OK`), `GET https://relay.skykale.cn/agent` (`400` without `th`), and `GET https://relay.skykale.cn/c/<offline-code>/api/team/ping` (`503 Team host is offline`)

To re-deploy the upgraded `r2_` + `hreq_stream` worker, restrict registrations with an optional key, or self-host on your own Cloudflare Free account:

```bash
cd relay-worker
npx wrangler login
npx wrangler secret put RELAY_REGISTRATION_KEY
npm run deploy
```

`RELAY_REGISTRATION_KEY` is optional. Omit it for an open relay, or set it and enter the matching token in the desktop Team Host relay settings. Teams can also deploy `relay-worker/` to their own Cloudflare Free account and enter their custom URL in the desktop UI.
