# Skill management and automatic skill extraction

## Overview

Desktop users manage Agent Skills from `/settings/skills` and receive in-chat extraction suggestions after substantial conversations. Bundled 小瞳 Agent sessions load only enabled skills from an active symlink directory projected by the local server.

## Shared contracts

[xtworkSkills.ts](../overlay/files/packages/shared/src/xtworkSkills.ts) defines source precedence (`personal`, `bundled`, `workbuddy`, `codebuddy`, `claude-code`, `claude-plugins`, `codex`, `agents`), external directory specs, `SKILL.md` frontmatter parsing, slug normalization, configuration defaults, and the doubling extraction cadence (`shouldTriggerSkillExtraction`).

## Multi-source catalog, active symlink projection, and HTTP routes

- **Catalog and projection**: [skillsCatalog.ts](../overlay/files/apps/server/src/xtwork/skillsCatalog.ts) scans the personal skills directory, bundled runtime skills, and enabled external directories, applies precedence deduplication, and reconciles symlinks inside the bundled Pi `active-skills` directory via `reconcileActiveSkillsDir`. [gateway.ts](../runtime/gateway.ts) launches bundled Pi with `--skill <activeSkillsDir>` and seeds bundled skills when no config exists yet.
- **Service and HTTP/SSE API**: [skillsService.ts](../overlay/files/apps/server/src/xtwork/skillsService.ts) and [skillsRoutes.ts](../overlay/files/apps/server/src/xtwork/skillsRoutes.ts) expose `/api/xtwork/skills`, `/api/xtwork/skills/events`, `/api/xtwork/skills/config`, `/api/xtwork/skills/refresh`, `/api/xtwork/skills/open-folder`, `/api/xtwork/skills/suggestions`, `/api/xtwork/skills/suggestions/:id/accept`, `/api/xtwork/skills/suggestions/:id/dismiss`, and per-skill GET, PUT, and DELETE endpoints with bearer authentication and local desktop operator checks on writes.
- **Automatic skill extraction**: [skillExtractionService.ts](../overlay/files/apps/server/src/xtwork/skillExtractionService.ts) watches completed runs from `OrchestratorV2.streamDomainEvents`, loads thread transcripts from `ProjectionStoreV2`, skips protected IM, team, and leader threads, runs an ephemeral tool-less Pi RPC pass, and emits `extraction_progress` and `suggestion_updated` SSE events (auto-saving when `autoSave` is enabled or creating a pending suggestion card otherwise).

## Upstream wiring and UI

[063-skill-management.patch](../overlay/patches/063-skill-management.patch) wires the feature into upstream T3:

- Exports `./xtworkSkills` from `packages/shared/package.json`.
- Mounts `XtworkSkillsRoutes.route` and provides `XtworkSkillsRoutes.layer.pipe(Layer.provide(ProjectionStoreV2.layer))` in `apps/server/src/server.ts`.
- Registers `/_chat/settings/skills` in `apps/web/src/routeTree.gen.ts` pointing to [_chat.settings.skills.tsx](../overlay/files/apps/web/src/routes/_chat.settings.skills.tsx) and [XtworkSkillsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkSkillsSettings.tsx).
- Adds `/settings/skills` (`msg("Skills")`, localized as `技能` via GT key `75d18dac06f4f037` in `zh.json`) with `SparklesIcon` to `settingsSearch.ts`, `SettingsSidebarNav.tsx`, and `SETTINGS_DEVICE_ONLY_PATHS` in `SettingsScopeSentence.tsx`.
- Mounts [XtworkSkillSuggestionCard.tsx](../overlay/files/apps/web/src/components/chat/XtworkSkillSuggestionCard.tsx) inside `timelineFooter` of `apps/web/src/components/ChatView.tsx` for real server threads.

## Verification

- Shared contract unit tests: [xtworkSkills.test.ts](../overlay/files/packages/shared/src/xtworkSkills.test.ts).
- Server catalog, service, extraction, and route tests: [skillsCatalog.test.ts](../overlay/files/apps/server/src/xtwork/skillsCatalog.test.ts), [skillsService.test.ts](../overlay/files/apps/server/src/xtwork/skillsService.test.ts), [skillExtractionService.test.ts](../overlay/files/apps/server/src/xtwork/skillExtractionService.test.ts), and [skillsRoutes.test.ts](../overlay/files/apps/server/src/xtwork/skillsRoutes.test.ts).
- Chromium browser tests: [XtworkSkillsSettings.browser.test.tsx](../overlay/files/apps/web/src/components/settings/XtworkSkillsSettings.browser.test.tsx) and [XtworkSkillSuggestionCard.browser.test.tsx](../overlay/files/apps/web/src/components/chat/XtworkSkillSuggestionCard.browser.test.tsx).
- Localization check: [brandCatalog.test.mjs](../scripts/brandCatalog.test.mjs) asserts `msg("Skills")` resolves to `技能` in prepared `zh.json`.
