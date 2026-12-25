# Team Channels and Stateless Relay

## Overview

`xtwork_v2` adds a local-first, host-authoritative Team Channels workflow for office collaboration without storing team messages or attachments in the cloud.

- One creator hosts the team locally on an isolated HTTP and WebSocket port (default `23111`).
- Teammates join with a single-use invite link. Connection probing prefers office LAN addresses first and falls back to the stateless Cloudflare Worker relay (`https://relay.skykale.cn` by default, or any user-configured relay URL).
- Personal private conversations, local files, and desktop admin routes stay unreachable from team endpoints.
- Team `@小瞳` (`@xiaotong`) turns run on the host machine under a fail-closed Confused Deputy guard and per-channel FIFO queue.

## Architecture and File Ownership

### 1. Shared Domain and Wire Protocol

- `overlay/files/packages/shared/src/xtworkTeam.ts` defines the canonical `TEAM_PROTOCOL_VERSION`, `RelayControlFrame` discriminated union, invite link builders and parsers, LAN-first URL ordering, Gravatar hash validation, `@小瞳` mention and topic matchers, and policy sanitizers.
- `overlay/files/packages/shared/src/xtworkTeam.test.ts` covers invite round-tripping, LAN vs relay URL classification, mention/topic detection, image data URL validation, and policy normalization.

### 2. Stateless Cloudflare Relay (`relay-worker/`)

- `relay-worker/wrangler.toml` binds `TeamRelayRoom` Durable Object (`new_sqlite_classes` for Cloudflare Workers Free and Paid compatibility) on `relay.skykale.cn`.
- `relay-worker/src/protocol.ts` mirrors `RelayControlFrame` and adds close-code normalization and SHA-256 routing helpers.
- `relay-worker/src/room.ts` implements `TeamRelayRoom` using Cloudflare WebSocket Hibernation (`ctx.acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`, `setWebSocketAutoResponse("ping", "pong")`). It uses zero `setInterval` timers and zero `ctx.storage` calls.
- `relay-worker/src/worker.ts` exposes `GET /health`, `GET /agent?th=<sha256(relayCode)>`, and `ALL /c/:code/*`.
- `relay-worker/src/worker.test.ts` verifies host registration, optional `RELAY_REGISTRATION_KEY` enforcement, host replacement (`4009`), chunked HTTP forwarding, WebSocket tunneling, revocation close codes (`4001`), host disconnect cleanup (`1012` / `503`), rate limiting, and zero storage writes.

### 3. Local Team Host, Reverse Tunnel, Member Client, and Desktop Routes

All server logic lives in standalone overlay files under `overlay/files/apps/server/src/xtwork/` to respect the `shell/` no-SQLite invariant and keep upstream patches minimal:

- `teamStore.ts`: isolated Node 26 `node:sqlite` database at `<t3Home>/team.sqlite` storing `team_host_config`, `team_members`, `team_invites`, `team_channels`, `team_messages`, `team_policy`, `team_audit`, `team_membership`, `team_cached_channels`, and `team_cached_messages`. Plaintext emails stay local and only their 64-character SHA-256 Gravatar hashes leave the device.
- `teamWs.ts`: zero-dependency RFC 6455 WebSocket server supporting text/binary frames, fragmented continuation frames, Ping/Pong, and application close codes (`4001` revoked).
- `teamHost.ts`: standalone `node:http` + `teamWs` listener exposing only `/`, `/invite`, `/api/team/*`, and `/ws/team?token=...&v=1`. Enforces SHA-256 hashed `xtm_...` Scoped Bearer Tokens, immediate socket kick on member revocation, image validation (max 6 `image/*` files, 8 MiB each), and serialized per-channel AI execution.
- `teamRelayClient.ts`: outbound reverse tunnel client connecting to `${relayUrl}/agent?th=${sha256(relayCode)}`, multiplexing `hreq`/`hres`/`hchunk`/`hend`/`hcancel` and `wopen`/`wopened`/`wmsg`/`wclose`/`werr` onto `127.0.0.1:<teamHostPort>`, with 20s heartbeats, jittered exponential backoff, and permanent halt on `4001`/`4002`/`4003`/`4009`.
- `teamClient.ts`: direct-first LAN (3s) to relay (12s) fallback join and reconnect flow, `?afterSeq=` cursor catch-up, transparent offline read-only cache (`offlineCached: true`) when the host laptop sleeps, and immediate stop on `4001`/`401`.
- `teamService.ts` and `teamRoutes.ts`: local desktop Effect service (`XtworkTeam`) and Bearer-authenticated `/api/xtwork/team/*` + SSE `/api/xtwork/team/events` routes, wiring `@小瞳` turns to `OrchestratorV2` on isolated `xtwork-team-<channelId>` threads.

### 4. Desktop Team UI and Surgical Patch

- `overlay/files/apps/web/src/components/team/` provides `teamApiClient.ts`, `teamViewHelpers.ts`, `teamViewHelpers.test.ts`, `XtworkTeamView.tsx`, `TeamSidebarSlot.tsx`, and `teamStyles.css`. The Team workspace header builds on `WorkspacePageHeader` (which consumes the shared `--workspace-native-controls-inset` safe area to clear Windows MyGo native window controls without affecting macOS right gutters) with container-responsive status pills (`@[640px]` / `@[820px]` / `@[940px]`) and non-shrinking right-aligned Refresh and Team Info/Manage actions.
- `overlay/files/apps/web/src/routes/_chat.team.tsx` registers `/team`.
- `overlay/patches/058-team-channels.patch` wires only the minimal upstream hooks:
  - `packages/shared/package.json` export for `./xtworkTeam`
  - `apps/server/src/server.ts` route and layer mount
  - `packages/provider-pi/src/server/adapter.ts` and `mcpExtensionSource.ts` fail-closed `xtwork-team-` Confused Deputy guard (`--no-context-files`, no `acceptForSession` caching, host tools blocked)
  - `apps/web/src/components/Sidebar.tsx` `<TeamSidebarSlot />` mount and `apps/web/src/routeTree.gen.ts` `/_chat/team` entry

## Security Boundaries

1. **Network boundary**: Team Host listens on its dedicated port and serves only `/api/team/*` and `/ws/team`. Desktop admin routes and `/oauth/token` on `127.0.0.1` are never proxied.
2. **Token boundary**: Teammates receive per-member `xtm_...` tokens stored as SHA-256 hashes on the host. Revoking a member invalidates HTTP access immediately and closes live WebSockets with code `4001`.
3. **Confused Deputy boundary**: `@小瞳` runs on `xtwork-team-<channelId>` threads with `--no-context-files`, untrusted prompt framing, and fail-closed blocking of host tools in `mcpExtensionSource.ts`.
4. **Personal AI boundary**: Personal AI agents can stage drafts via `POST /api/xtwork/team/drafts` into the user's composer, requiring explicit human confirmation to post.

## Verification Commands

Use the repository's bundled Node 26 runtime (`.build/mygo/resources/node/bin`, or `.build/desktop-dist/darwin-arm64/小瞳 Work v2.app/Contents/Resources/node/bin` after desktop packaging) when running local Node checks:

```bash
export PATH="$PWD/.build/mygo/resources/node/bin:$PATH"
cd relay-worker && npm run typecheck && npm test
cd ..
node --test overlay/files/packages/shared/src/xtworkTeam.test.ts
node --test overlay/files/apps/server/src/xtwork/team.test.ts
node scripts/prepare.mjs
node --test .build/t3code/apps/web/src/components/team/teamViewHelpers.test.ts
node --test scripts/team-relay-e2e.test.ts
node scripts/check-all.mjs
node scripts/check-repo-invariants.mjs --diff HEAD
```

## Production Deployment (`relay.skykale.cn`)

Production deployment (live as of 2026-12-09):

- Worker & Custom Domain: `xtwork-relay-worker` on `https://relay.skykale.cn` (Version ID `70e2d9e2-b6ff-458b-a0e9-e7e7764072dc`)
- Binding: `TEAM_RELAY_ROOM` (`TeamRelayRoom` SQLite Durable Object, migration `v1`, zero storage writes)
- Access mode: open stateless relay (`RELAY_REGISTRATION_KEY` unset so desktop clients work out of the box with the default `https://relay.skykale.cn` endpoint)
- Verified live endpoints: `GET https://relay.skykale.cn/health` (`200 OK`), `GET https://relay.skykale.cn/agent` (`400` without `th`), and `GET https://relay.skykale.cn/c/<offline-code>/api/team/ping` (`503 Team host is offline`)

To re-deploy, restrict registrations with an optional key, or self-host on your own Cloudflare Free account:

```bash
cd relay-worker
npx wrangler login
npx wrangler secret put RELAY_REGISTRATION_KEY
npm run deploy
```

`RELAY_REGISTRATION_KEY` is optional. Omit it for an open relay, or set it and enter the matching token in the desktop Team Host relay settings. Teams can also deploy `relay-worker/` to their own Cloudflare Free account and enter their custom URL in the desktop UI.
