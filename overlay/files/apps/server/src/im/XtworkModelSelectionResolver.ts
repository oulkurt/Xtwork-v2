import {
  ProjectId,
  ThreadId,
  resolveProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { PI_DRIVER, PI_INHERIT_MODEL, PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import {
  COMPANY_CHANNEL_ID,
  COMPANY_DEFAULT_MODEL_ID,
  MODEL_PROVIDER,
  STANDARD_MODEL,
} from "../xtwork/gateway.ts";

export const UNSELECTED_PI_MODEL_SELECTION: ModelSelection = {
  instanceId: PI_INSTANCE_ID,
  model: PI_INHERIT_MODEL,
};

export const LEGACY_STANDARD_MODEL_SLUG = `${MODEL_PROVIDER}/${STANDARD_MODEL}`;
export const COMPANY_CHANNEL_PREFIX = `${COMPANY_CHANNEL_ID}/`;
export const COMPANY_DEFAULT_MODEL_SLUG = `${COMPANY_CHANNEL_ID}/${COMPANY_DEFAULT_MODEL_ID}`;

export const NO_AVAILABLE_MODEL_ERROR_CODE = "NO_AVAILABLE_MODEL";
export const NO_BUILT_IN_MODEL_ERROR_MESSAGE =
  "当前尚未配置可用的内置小瞳模型，请先在「模型渠道」连接模型或在该领航员对话中选择可用模型后再试。";
export const NO_AVAILABLE_MODEL_ERROR_MESSAGE =
  "当前尚未配置可用模型，请先在「模型渠道」连接模型或在该领航员对话中选择可用模型后再试。";

export const noAvailableModelErrorMessage = (requireBuiltInPi: boolean): string =>
  requireBuiltInPi ? NO_BUILT_IN_MODEL_ERROR_MESSAGE : NO_AVAILABLE_MODEL_ERROR_MESSAGE;

export const isBuiltInPiProvider = (
  provider: Pick<ServerProvider, "instanceId" | "driver">,
): boolean => provider.instanceId === PI_INSTANCE_ID && provider.driver === PI_DRIVER;

export const isUsableProviderForDispatch = (
  provider: ServerProvider,
  settings: ServerSettings | undefined,
): boolean => {
  const configured = settings?.providerInstances?.[provider.instanceId];
  if (configured !== undefined && !resolveProviderInstanceEnabled(configured)) {
    return false;
  }
  if (
    !provider.enabled ||
    provider.installed === false ||
    provider.status === "disabled" ||
    provider.status === "error" ||
    provider.availability === "unavailable"
  ) {
    return false;
  }
  if (provider.instanceId === PI_INSTANCE_ID) {
    return provider.driver === PI_DRIVER;
  }
  return provider.status === "ready";
};

export const isHiddenCatalogModel = (
  instanceId: ProviderInstanceId,
  slug: string,
  settings: ServerSettings | undefined,
  isCustom: boolean,
): boolean => {
  if (isCustom) return false;
  const hiddenModels = settings?.providerModelPreferences?.[instanceId]?.hiddenModels;
  return hiddenModels !== undefined && hiddenModels.includes(slug);
};

export const isVerifiedSelectionInCatalog = (
  selection: ModelSelection | null | undefined,
  providers: ReadonlyArray<ServerProvider> | undefined,
  settings: ServerSettings | undefined,
  options?: {
    readonly requireBuiltInPi?: boolean;
  },
): selection is ModelSelection => {
  if (!selection || !providers) return false;
  const slug = selection.model.trim();
  if (!slug) return false;
  const provider = providers.find((item) => item.instanceId === selection.instanceId);
  if (!provider || !isUsableProviderForDispatch(provider, settings)) {
    return false;
  }
  if (options?.requireBuiltInPi === true && !isBuiltInPiProvider(provider)) {
    return false;
  }
  const isPi = provider.instanceId === PI_INSTANCE_ID || provider.driver === PI_DRIVER;
  if (isPi && slug === PI_INHERIT_MODEL) return false;
  const matched =
    provider.models.find((item) => item.slug === slug && !item.isCustom) ??
    provider.models.find((item) => item.slug === slug);
  if (!matched) return false;
  if (isHiddenCatalogModel(provider.instanceId, slug, settings, matched.isCustom)) {
    return false;
  }
  if (
    provider.instanceId === PI_INSTANCE_ID &&
    slug.startsWith(COMPANY_CHANNEL_PREFIX) &&
    matched.isCustom
  ) {
    return false;
  }
  return true;
};

export const pickSafeBuiltInPiFallbackModel = (
  providers: ReadonlyArray<ServerProvider> | undefined,
  settings: ServerSettings | undefined,
  options?: {
    readonly allowAuthenticatedCompanyFallback?: boolean;
    readonly preferredGatewaySlug?: string | null;
  },
): ModelSelection | null => {
  if (!providers) return null;
  const piProvider = providers.find((item) => item.instanceId === PI_INSTANCE_ID);
  if (!piProvider || !isUsableProviderForDispatch(piProvider, settings)) {
    return null;
  }
  const realModels = piProvider.models.filter((item) => item.slug !== PI_INHERIT_MODEL);
  const visibleModels = realModels.filter(
    (item) => !isHiddenCatalogModel(PI_INSTANCE_ID, item.slug, settings, item.isCustom),
  );
  const preferredSlug = options?.preferredGatewaySlug?.trim() || null;
  const personalModels = visibleModels.filter(
    (item) =>
      !item.isCustom &&
      !item.slug.startsWith(COMPANY_CHANNEL_PREFIX) &&
      item.slug !== LEGACY_STANDARD_MODEL_SLUG,
  );
  if (personalModels.length > 0) {
    const preferredPersonal =
      preferredSlug !== null
        ? personalModels.find((item) => item.slug === preferredSlug)
        : undefined;
    return {
      instanceId: PI_INSTANCE_ID,
      model: (preferredPersonal ?? personalModels[0]!).slug,
    };
  }
  const visibleCompanyModels = visibleModels.filter(
    (item) => !item.isCustom && item.slug.startsWith(COMPANY_CHANNEL_PREFIX),
  );
  if (options?.allowAuthenticatedCompanyFallback === true && visibleCompanyModels.length > 0) {
    const preferredCompany =
      preferredSlug !== null
        ? visibleCompanyModels.find((item) => item.slug === preferredSlug)
        : undefined;
    const defaultCompany = visibleCompanyModels.find(
      (item) => item.slug === COMPANY_DEFAULT_MODEL_SLUG,
    );
    return {
      instanceId: PI_INSTANCE_ID,
      model: (preferredCompany ?? defaultCompany ?? visibleCompanyModels[0]!).slug,
    };
  }
  const hasCompanyModel = realModels.some(
    (item) => item.slug.startsWith(COMPANY_CHANNEL_PREFIX) && !item.isCustom,
  );
  if (
    !hasCompanyModel &&
    visibleModels.some((item) => item.slug === LEGACY_STANDARD_MODEL_SLUG)
  ) {
    return { instanceId: PI_INSTANCE_ID, model: LEGACY_STANDARD_MODEL_SLUG };
  }
  return null;
};

const isLiveThreadShell = (
  shell: OrchestrationV2ThreadShell | null | undefined,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell !== undefined &&
  (shell.deletedAt === null || shell.deletedAt === undefined) &&
  (shell.archivedAt === null || shell.archivedAt === undefined);

const readShellModelSelection = (
  shell: OrchestrationV2ThreadShell | null | undefined,
): ModelSelection | undefined => {
  if (!isLiveThreadShell(shell)) return undefined;
  const sel = shell.modelSelection;
  if (
    sel &&
    typeof sel.instanceId === "string" &&
    sel.instanceId.length > 0 &&
    typeof sel.model === "string" &&
    sel.model.trim().length > 0
  ) {
    return sel;
  }
  return undefined;
};

const isUnverifiedCandidateUsableWithoutRegistry = (
  selection: ModelSelection | null | undefined,
  settings: ServerSettings | undefined,
  requireBuiltInPi: boolean,
): selection is ModelSelection => {
  if (!selection) return false;
  const slug = selection.model.trim();
  if (!slug) return false;
  if (requireBuiltInPi && selection.instanceId !== PI_INSTANCE_ID) return false;
  const configured = settings?.providerInstances?.[selection.instanceId];
  if (configured !== undefined && !resolveProviderInstanceEnabled(configured)) {
    return false;
  }
  if (selection.instanceId === PI_INSTANCE_ID) {
    if (configured !== undefined && configured.driver !== undefined && configured.driver !== PI_DRIVER) {
      return false;
    }
    if (slug === PI_INHERIT_MODEL || slug === LEGACY_STANDARD_MODEL_SLUG) {
      return false;
    }
  }
  return true;
};

export interface ResolveServerModelSelectionInput {
  readonly requireBuiltInPi: boolean;
  readonly allowAuthenticatedCompanyFallback: boolean;
  readonly allowUnselectedPiFallback?: boolean;
  readonly allowUnverifiedFallbackWithoutRegistry?: boolean;
  readonly targetThreadModelSelection?: ModelSelection | null | undefined;
  readonly targetThreadId?: ThreadId | null | undefined;
  readonly leader?: {
    readonly pinnedThreadId?: string | null | undefined;
    readonly defaultProjectId?: string | null | undefined;
  } | null | undefined;
  readonly projectId?: string | ProjectId | null | undefined;
  readonly orchestrator?: Pick<OrchestratorV2["Service"], "getThreadShell"> | undefined;
  readonly projects?: Partial<Pick<ManagedProjectFolders["Service"], "ensureScratchProject">> | undefined;
  readonly serverSettings?: Pick<ServerSettingsService["Service"], "getSettings" | "bundledPi"> | undefined;
  readonly providerRegistry?: Pick<ProviderRegistry["Service"], "getProviders"> | undefined;
  readonly preloaded?: {
    readonly settings?: ServerSettings | null;
    readonly providers?: ReadonlyArray<ServerProvider> | null;
    readonly scratchProjectId?: ProjectId | null;
  };
}

export const resolveServerModelSelection = Effect.fnUntraced(function* (
  input: ResolveServerModelSelectionInput,
): Effect.fn.Return<ModelSelection | null> {
  const emptyFallback = input.allowUnselectedPiFallback === true ? UNSELECTED_PI_MODEL_SELECTION : null;

  let settings: ServerSettings | undefined;
  if (input.preloaded && "settings" in input.preloaded) {
    if (input.preloaded.settings === null) return emptyFallback;
    settings = input.preloaded.settings;
  } else if (input.serverSettings) {
    const settingsRes = yield* input.serverSettings.getSettings.pipe(Effect.result);
    if (settingsRes._tag === "Failure") return emptyFallback;
    settings = settingsRes.success;
  }

  const hasProviderRegistry =
    (input.preloaded !== undefined && "providers" in input.preloaded) ||
    input.providerRegistry !== undefined;
  let providers: ReadonlyArray<ServerProvider> | undefined;
  if (input.preloaded && "providers" in input.preloaded) {
    if (input.preloaded.providers === null) return emptyFallback;
    providers = input.preloaded.providers;
  } else if (input.providerRegistry) {
    const providersRes = yield* input.providerRegistry.getProviders.pipe(Effect.result);
    if (providersRes._tag === "Failure") return emptyFallback;
    providers = providersRes.success;
  }

  let scratchProjectId: ProjectId | undefined;
  if (input.preloaded && "scratchProjectId" in input.preloaded) {
    scratchProjectId = input.preloaded.scratchProjectId ?? undefined;
  } else if (input.projects?.ensureScratchProject) {
    const scratchRes = yield* input.projects.ensureScratchProject.pipe(Effect.result);
    if (scratchRes._tag === "Success") {
      scratchProjectId = scratchRes.success.projectId;
    }
  }

  let targetSelection: ModelSelection | null | undefined = input.targetThreadModelSelection;
  if (
    targetSelection === undefined &&
    input.targetThreadId &&
    typeof input.orchestrator?.getThreadShell === "function"
  ) {
    const shell = yield* input.orchestrator
      .getThreadShell(input.targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    targetSelection = readShellModelSelection(shell);
  }

  let pinnedSelection: ModelSelection | undefined;
  const pinnedThreadId = input.leader?.pinnedThreadId ?? null;
  if (
    pinnedThreadId &&
    pinnedThreadId !== input.targetThreadId &&
    typeof input.orchestrator?.getThreadShell === "function"
  ) {
    const pinnedShell = yield* input.orchestrator
      .getThreadShell(ThreadId.make(pinnedThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    pinnedSelection = readShellModelSelection(pinnedShell);
  }

  const candidateSelections: Array<ModelSelection | null | undefined> = [];
  if (targetSelection) {
    candidateSelections.push(targetSelection);
  }
  if (pinnedSelection) {
    candidateSelections.push(pinnedSelection);
  }

  if (settings) {
    const seenProjects = new Set<string>();
    const pushProjectCandidate = (rawProjectId: string | ProjectId | null | undefined) => {
      if (!rawProjectId || seenProjects.has(rawProjectId)) return;
      seenProjects.add(rawProjectId);
      const override = settings.projectSettingsOverrides?.[ProjectId.make(rawProjectId)];
      const selection = override?.defaultModelSelection;
      if (!selection) return;
      if (override.providerInstances?.[selection.instanceId]?.enabled === false) {
        return;
      }
      candidateSelections.push(selection);
    };
    pushProjectCandidate(input.projectId);
    pushProjectCandidate(input.leader?.defaultProjectId);
    pushProjectCandidate(scratchProjectId);
    candidateSelections.push(settings.defaultModelSelection);
  }

  const preferredGatewaySlug =
    typeof input.serverSettings?.bundledPi?.getDefaultModelSlug === "function"
      ? input.serverSettings.bundledPi.getDefaultModelSlug()
      : null;

  if (hasProviderRegistry) {
    for (const candidate of candidateSelections) {
      if (
        isVerifiedSelectionInCatalog(candidate, providers, settings, {
          requireBuiltInPi: input.requireBuiltInPi,
        })
      ) {
        return candidate;
      }
    }
    const fallback = pickSafeBuiltInPiFallbackModel(providers, settings, {
      allowAuthenticatedCompanyFallback: input.allowAuthenticatedCompanyFallback,
      preferredGatewaySlug,
    });
    return fallback ?? emptyFallback;
  }

  if (input.allowUnverifiedFallbackWithoutRegistry === true) {
    for (const candidate of candidateSelections) {
      if (isUnverifiedCandidateUsableWithoutRegistry(candidate, settings, input.requireBuiltInPi)) {
        return candidate;
      }
    }
    const trimmedGatewaySlug = preferredGatewaySlug?.trim() ?? "";
    if (
      trimmedGatewaySlug.length > 0 &&
      trimmedGatewaySlug !== PI_INHERIT_MODEL &&
      trimmedGatewaySlug !== LEGACY_STANDARD_MODEL_SLUG
    ) {
      return { instanceId: PI_INSTANCE_ID, model: trimmedGatewaySlug };
    }
    return UNSELECTED_PI_MODEL_SELECTION;
  }

  return emptyFallback;
});
