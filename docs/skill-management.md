# Skill management and automatic skill extraction

## Overview

Desktop users manage Agent Skills from `/settings/skills` and receive in-chat extraction suggestions after substantial conversations. Bundled 小瞳 Agent sessions load only enabled skills from an active symlink directory projected by the local server.

## Tool names in bundled skills

Skills use the [built-in MCP tool names](mcp-management.md#built-in-tool-names) returned by `tools/list`. Use the full name declared in the current session when calling a tool. For example, Pi exposes `mcp__t3-code__thread_read` and sends `thread_read` to the server.

- [Agent collaboration](../runtime/pi/skills/agent-collaboration/SKILL.md) uses `orchestrator_capabilities`, `delegate_task`, `task_status` and `task_cancel`. When a running delegate returns `next`, follow its instructions and let completion wake the parent. Claude and OpenCode use `background_wait` to keep a thread marked as working while a background command runs. It cannot collect delegated results.
- [Session cleaner](../runtime/pi/skills/session-cleaner/SKILL.md) uses `thread_list`, `thread_search` and `thread_read`. Search skips subagent threads, so read a child directly using the identifiers returned by the delegation.

## Shared contracts

[xtworkSkills.ts](../overlay/files/packages/shared/src/xtworkSkills.ts) defines source precedence (`personal`, `bundled`, `workbuddy`, `claude-code`, `codex`, `agents`, `claude-plugins`, where `workbuddy` scans both `~/.codebuddy/skills` and `~/.workbuddy/skills`), external directory specs, `SKILL.md` frontmatter parsing (supporting unquoted as well as single- and double-quoted YAML keys), slug normalization, configuration defaults, and the doubling extraction cadence (`shouldTriggerSkillExtraction`).

## Multi-source catalog, active symlink projection, and HTTP routes

- **Catalog, projection, and filesystem boundaries**: [skillsCatalog.ts](../overlay/files/apps/server/src/xtwork/skillsCatalog.ts) scans the personal skills directory, bundled runtime skills, and enabled external directories, applies precedence deduplication, and reconciles symlinks inside the bundled Pi `active-skills` directory via `reconcileActiveSkillsDir`. Before touching `active-skills`, both `reconcileActiveSkillsDir` and [gateway.ts](../runtime/gateway.ts) inspect `lstat(activeSkillsDir)` so a pre-existing symlink is unlinked without traversing its target and replaced with a verified real directory. Collision resolution loops deterministically with hash and counter fallbacks so enabled skills are never silently dropped, and each reconciliation atomically updates `active-skills-revision.json` beside `models.json` when active skill links or `SKILL.md` contents change. `deletePersonalSkill` and `writePersonalSkill` enforce `realpath` parent and target confinement inside `personalDir` even for symlink targets, refusing ancestor-symlink escapes with HTTP 403 while unlinking direct symlinks safely without touching external targets.
- **Service, Copy-on-Write safety, and HTTP/SSE API**: [skillsService.ts](../overlay/files/apps/server/src/xtwork/skillsService.ts) and [skillsRoutes.ts](../overlay/files/apps/server/src/xtwork/skillsRoutes.ts) mount wildcard routes at `/api/xtwork/skills/*` exposing `/api/xtwork/skills`, `/api/xtwork/skills/events`, `/api/xtwork/skills/config`, `/api/xtwork/skills/refresh`, `/api/xtwork/skills/open-folder`, `/api/xtwork/skills/suggestions`, `/api/xtwork/skills/suggestions/:id/accept`, `/api/xtwork/skills/suggestions/:id/dismiss`, and per-skill GET, PUT, and DELETE endpoints with bearer authentication and local desktop operator checks on writes. On Windows, directory junctions under `active-skills` and personal skills fall back to `rmdir` without touching target files, and bundled `pi.cmd` extraction unwraps directly to bundled `node.exe` + `launch.mjs`. `createPersonalSkill` refuses overwriting an existing directory with HTTP 409 (`SKILL_ALREADY_EXISTS`). Copy-on-Write saves (`acceptSuggestion`, `autoSaveExtractedSkill`, `commitExtractionOutcome`) update existing `personal` skills (and established personal shadows of previously shadowed imports) in-place, allocate a fresh non-existing personal directory (`<slug>`, `<slug>-2`, `<slug>-3`, ...) with `failIfExists: true` whenever creating a new skill or first shadowing a bundled or external skill, always preserve the target imported/bundled skill's frontmatter `name` via `rewriteSkillFrontmatterName` so the saved personal shadow cleanly overrides the source skill without duplicating it, copy companion assets (`scripts/`, `references/`, `assets/`, etc.) while skipping `.git`, `node_modules`, escaping symlinks, and the destination directory itself when `baseDir` resides inside a source skill root, and propagate `disabledSkillIds` onto the newly allocated personal shadow before writing and reconciling so disabled imported skills stay disabled. `acceptSuggestion` runs inside `catalogLock` and is idempotent on already-accepted suggestions (returning HTTP 409 on dismissed suggestions), while suggestions are ordered by `createdAt` descending with `pending` suggestions prioritized ahead of resolved records so dismissing an older suggestion never hides a newer pending one. Pending update suggestions persist `targetSkillPath` so disabling an external folder before accepting still copies companion assets, while missing source directories fail cleanly with HTTP 409 (`TARGET_SKILL_UNAVAILABLE`).
- **Automatic skill extraction**: [skillExtractionService.ts](../overlay/files/apps/server/src/xtwork/skillExtractionService.ts) is **disabled by default** (`extraction.enabled: false`) so completed conversation transcripts and tool calls are never sent to the bundled Xiaotong model without explicit opt-in from `/settings/skills` (where the toggle discloses the model recipient). When enabled, it watches completed runs from `OrchestratorV2.streamDomainEvents`, loads thread transcripts from `ProjectionStoreV2`, skips protected IM, team, and leader threads, reads the active app UI language from `<baseDir>/client-settings.json` (`language`, defaulting to `zh`), runs an ephemeral tool-less Pi RPC pass that keeps `SKILL.md` body instructions in imperative English while tailoring `description` and `reasoning` to the active app language (English-only when `en`; English purpose/trigger phrasing plus a concise Simplified Chinese summary when `zh`), re-checks `extraction.enabled` before authoring, and linearizes the final save or suggestion inside `catalogLock` via `commitExtractionOutcome` so turning off `extraction.enabled` aborts with `skipped` without writing files or suggestions and turning off `extraction.autoSave` mid-flight downgrades cleanly to a `pending` suggestion without writing to disk.
- **Bundled skill descriptions**: Every bundled skill in `runtime/pi/skills/*/SKILL.md` provides a Chinese-first frontmatter `description` retaining essential English trigger keywords (such as `.docx`, `PDF`, `.pptx`, `.xlsx`, `evals`) so desktop users can read every built-in skill card at a glance while preserving bilingual triggering accuracy.

## Upstream wiring and UI

[066-skill-management.patch](../overlay/patches/066-skill-management.patch) wires the feature into upstream T3:

- Exports `./xtworkSkills` from `packages/shared/package.json`.
- Mounts `XtworkSkillsRoutes.route` and provides `XtworkSkillsRoutes.layer.pipe(Layer.provide(ProjectionStoreV2.layer))` in `apps/server/src/server.ts`.
- Registers `/_chat/settings/skills` in `apps/web/src/routeTree.gen.ts` pointing to [_chat.settings.skills.tsx](../overlay/files/apps/web/src/routes/_chat.settings.skills.tsx) and [XtworkSkillsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkSkillsSettings.tsx).
- Adds `/settings/skills` (`msg("Skills")`, localized as `技能` via GT key `75d18dac06f4f037` in `zh.json`) with `SparklesIcon` to `settingsSearch.ts`, `SettingsSidebarNav.tsx`, and `SETTINGS_DEVICE_ONLY_PATHS` in `SettingsScopeSentence.tsx`.
- Mounts [XtworkSkillSuggestionCard.tsx](../overlay/files/apps/web/src/components/chat/XtworkSkillSuggestionCard.tsx) inside `timelineFooter` of `apps/web/src/components/ChatView.tsx` for real server threads, guarding both monotonic `liveVersionRef` and active suggestion ID so delayed initial `GET`, `accept`, or `dismiss` responses never overwrite or hide a newer live SSE `suggestion_updated` card, and scoping submitting state per suggestion ID so incoming SSE suggestions stay immediately interactive.
- Adds `/xtwork-reload-skills <nonce>` (`ctx.reload()`) in `packages/provider-pi/src/server/mcpExtensionSource.ts` and watches `active-skills-revision.json` inside `packages/provider-pi/src/server/adapter.ts`. The extension command writes `.skills-reload-ack-<nonce>` in `PI_CODING_AGENT_DIR` only after `ctx.reload()` completes, while the adapter verifies the exact nonce ack, cleans it up in `Effect.ensuring`, and advances `appliedSkillsRevision` only when both ack verification and `discoverModels()` succeed (so early returns on `!ctx.isIdle()` or thrown reloads retry on the next turn) while re-binding the active model, thinking level, and service tier.

## Screenshots

- Settings catalog and inline `SKILL.md` preview (`/settings/skills`):

  ![Skills settings overview](./screenshots/skill-management/settings-skills-overview.png)

- In-chat automatic skill extraction suggestion card:

  ![Chat skill suggestion card](./screenshots/skill-management/chat-suggestion-card.png)

- Expanded editable `SKILL.md` preview inside the suggestion card:

  ![Chat skill suggestion preview](./screenshots/skill-management/chat-suggestion-preview.png)

## Verification

- [Delegation integration tests](../overlay/files/apps/server/src/xtwork/codingAgentDelegation.integration.test.ts) compare both skills with the prepared server's MCP toolkits. Run `pnpm exec vp test run src/xtwork/codingAgentDelegation.integration.test.ts` from `.build/t3code/apps/server` after preparing the server and installing its dependencies.
- Shared contract unit tests: [xtworkSkills.test.ts](../overlay/files/packages/shared/src/xtworkSkills.test.ts).
- Server catalog, service, extraction, and route tests: [skillsCatalog.test.ts](../overlay/files/apps/server/src/xtwork/skillsCatalog.test.ts), [skillsService.test.ts](../overlay/files/apps/server/src/xtwork/skillsService.test.ts), [skillExtractionService.test.ts](../overlay/files/apps/server/src/xtwork/skillExtractionService.test.ts), and [skillsRoutes.test.ts](../overlay/files/apps/server/src/xtwork/skillsRoutes.test.ts).
- Chromium browser tests: [XtworkSkillsSettings.browser.test.tsx](../overlay/files/apps/web/src/components/settings/XtworkSkillsSettings.browser.test.tsx) and [XtworkSkillSuggestionCard.browser.test.tsx](../overlay/files/apps/web/src/components/chat/XtworkSkillSuggestionCard.browser.test.tsx).
- Localization check: [brandCatalog.test.mjs](../scripts/brandCatalog.test.mjs) asserts `msg("Skills")` resolves to `技能` in prepared `zh.json` and verifies every bundled `runtime/pi/skills/*/SKILL.md` carries a Chinese-readable frontmatter `description`.
