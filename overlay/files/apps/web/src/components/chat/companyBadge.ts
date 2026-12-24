import {
  extractPastedCompanyInvitation,
  isCompanyInvitationText,
} from "@t3tools/shared/xtworkCompanyInvitation";
import { useEffect, useState } from "react";
import { BUILT_IN_ASSISTANT_ID } from "../../desktopFeatureVisibility";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { loadModelChannels } from "../xtwork/modelChannelsApi";

const teamId = "xiaotong-work-team";

export { isCompanyInvitationText };

export function hasCompanyAccess(
  state: Pick<ModelChannelsStateView, "companyAccess"> | null | undefined,
): boolean {
  return state?.companyAccess?.eligible === true;
}

export function hasAssignedModel(selection: { instanceId: string; model: string } | null | undefined) {
  return Boolean(selection?.model && (
    selection.instanceId !== BUILT_IN_ASSISTANT_ID ||
    (selection.model !== "default" && selection.model !== "xtwork/standard")
  ));
}

export function isCompanyInvitation(text: string, clipboard: Pick<DataTransfer, "files" | "items">) {
  return (
    isCompanyInvitationText(text) &&
    !clipboard.files.length &&
    !Array.from(clipboard.items).some((item) => item.kind === "file")
  );
}

export function extractCompanyInvitationFromPaste(
  text: string,
  clipboard: Pick<DataTransfer, "files" | "items">,
): string | null {
  if (
    clipboard.files.length > 0 ||
    Array.from(clipboard.items).some((item) => item.kind === "file")
  ) {
    return null;
  }
  return extractPastedCompanyInvitation(text);
}

export function companyChannel(
  state: Pick<ModelChannelsStateView, "channels" | "companyAuth" | "companyAccess">,
) {
  if (!hasCompanyAccess(state)) return;
  if (state.companyAuth.phase !== "signed-in" || !state.companyAuth.member) return;
  return state.channels.find(
    (channel) =>
      channel.id === teamId &&
      channel.isTeamChannel &&
      channel.provider === "company-team" &&
      channel.enabled &&
      channel.hasCredentials &&
      channel.models.some((model) => model.enabled),
  );
}

export function companyModelGranted(
  state: Pick<ModelChannelsStateView, "channels" | "companyAuth" | "companyAccess">,
  slug: string,
) {
  const team = companyChannel(state);
  return !!team && (
    team.models.some((model) => model.enabled && team.id + "/" + model.id === slug) ||
    (team.mixEnabled && team.id + "/mix" === slug)
  );
}

export function firstCompanyModel(
  state: ModelChannelsStateView,
  startedEmpty: boolean,
  stillEmpty: boolean,
) {
  const slug = state.defaultModelSlug;
  return startedEmpty && stillEmpty && !state.companyAuth.error && slug && companyModelGranted(state, slug)
    ? slug
    : null;
}

export function useCompanySelection(
  entry: ProviderInstanceEntry | undefined,
  model: string,
) {
  const pi = entry?.instanceId === BUILT_IN_ASSISTANT_ID ? entry : undefined;
  const catalog = pi && isProviderInstancePickerReady(pi) ? pi.models : undefined;
  const selected = pi && model.startsWith(teamId + "/");
  const reported = selected && catalog?.some(
    (item) => item.slug === model && item.subProvider === teamId && !item.isCustom,
  );
  const [checked, setChecked] = useState<{
    model: string;
    catalog: typeof catalog;
    granted: boolean;
  } | null>(null);
  useEffect(() => {
    if (!reported) return;
    const controller = new AbortController();
    void loadModelChannels(controller.signal).then(
      (state) => {
        if (controller.signal.aborted) return;
        setChecked({ model, catalog, granted: companyModelGranted(state, model) });
      },
      () => {
        if (!controller.signal.aborted) setChecked({ model, catalog, granted: false });
      },
    );
    return () => controller.abort();
  }, [reported, catalog, model]);
  const settled = Boolean(reported && checked?.model === model && checked.catalog === catalog);
  const checking = Boolean(reported && !settled);
  const active = Boolean(settled && checked?.granted);
  const unselected = pi && !hasAssignedModel({ instanceId: pi.instanceId, model })
    && catalog?.some((item) => item.subProvider === teamId && !item.isCustom);
  return { active, blocked: (selected && !active) || unselected, checking };
}
