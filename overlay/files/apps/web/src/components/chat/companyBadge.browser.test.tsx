import { expect, it } from "vite-plus/test";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { companyModelGranted, firstCompanyModel, hasAssignedModel, isCompanyInvitation } from "./companyBadge";

it("recognizes one invitation line and leaves mixed text and file pastes alone", () => {
  const token = "【小瞳工牌·XTWORK】";
  const data = new DataTransfer();
  for (const suffix of ["", "\n", "\r\n"]) {
    expect(isCompanyInvitation(token + suffix, data)).toBe(true);
  }
  for (const text of [" " + token, token + "\n\n", token + "\r", token + "\nnotes"]) {
    expect(isCompanyInvitation(text, data)).toBe(false);
  }
  data.items.add(new File(["notes"], "notes.txt"));
  expect(isCompanyInvitation(token, data)).toBe(false);
});

it("only adopts an authorized company model for a draft that stays empty", () => {
  const state: ModelChannelsStateView = {
    catalogVersion: "test",
    catalog: [],
    channels: [{
      id: "xiaotong-work-team", name: "Team", provider: "company-team", baseUrl: "",
      enabled: true, hasCredentials: true, isTeamChannel: true, mixEnabled: true,
      immutableFields: [], createdAt: 0, updatedAt: 0,
      models: [{ id: "a", name: "A", enabled: true }, { id: "b", name: "B", enabled: true }],
    }],
    companyAuth: {
      phase: "signed-in", revision: 3,
      member: { subject: "test", userId: 1, name: "Test", username: "test" },
    },
    oauthSessions: [],
    defaultModelSlug: "xiaotong-work-team/a",
    enabledModelCount: 2,
    zeroChannelState: false,
  };
  expect(firstCompanyModel(state, true, true)).toBe(state.defaultModelSlug);
  expect(firstCompanyModel(state, true, false)).toBeNull();
  expect(firstCompanyModel(state, false, true)).toBeNull();
  expect(firstCompanyModel({ ...state, channels: [] }, true, true)).toBeNull();
  expect(firstCompanyModel({ ...state, companyAuth: { revision: 4, phase: "signed-out" } }, true, true)).toBeNull();
  expect(companyModelGranted(state, "xiaotong-work-team/mix")).toBe(true);
  expect(companyModelGranted(state, "personal/mix")).toBe(false);
  expect(companyModelGranted(state, "xiaotong-work-team/c")).toBe(false);
  expect(hasAssignedModel({ instanceId: "xtworkPi", model: "personal/mix" })).toBe(true);
  expect(hasAssignedModel({ instanceId: "personal", model: "default" })).toBe(true);
});
