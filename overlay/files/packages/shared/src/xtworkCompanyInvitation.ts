export const COMPANY_INVITATION = "【小瞳工牌·XTWORK】";

export function isCompanyInvitationText(value: string): boolean {
  return (
    value === COMPANY_INVITATION ||
    value === `${COMPANY_INVITATION}\n` ||
    value === `${COMPANY_INVITATION}\r\n`
  );
}
