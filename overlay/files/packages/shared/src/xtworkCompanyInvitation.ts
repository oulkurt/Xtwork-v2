export const COMPANY_INVITATION = "【小瞳工牌·XTWORK】";

export function isCompanyInvitationText(value: string): boolean {
  return (
    value === COMPANY_INVITATION ||
    value === `${COMPANY_INVITATION}\n` ||
    value === `${COMPANY_INVITATION}\r\n`
  );
}

export function extractPastedCompanyInvitation(value: string): string | null {
  return value.includes(COMPANY_INVITATION) ? COMPANY_INVITATION : null;
}
