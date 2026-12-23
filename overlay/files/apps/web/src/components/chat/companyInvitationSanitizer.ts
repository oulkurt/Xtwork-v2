import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isCompanyInvitationText } from "@t3tools/shared/xtworkCompanyInvitation";

export function stripCompanyInvitationIgnoringContextReferences(value: string): {
  readonly matched: boolean;
  readonly cleaned: string;
} {
  if (isCompanyInvitationText(value)) {
    return { matched: true, cleaned: "" };
  }
  const refs = collectComposerContextReferences(value);
  if (refs.length === 0) {
    return { matched: false, cleaned: value };
  }
  let cursor = 0;
  let remaining = "";
  const keptRefs: string[] = [];
  for (const ref of refs) {
    remaining += value.slice(cursor, ref.start);
    keptRefs.push(ref.source);
    cursor = ref.end;
  }
  remaining += value.slice(cursor);
  if (!isCompanyInvitationText(remaining.trim())) {
    return { matched: false, cleaned: value };
  }
  return {
    matched: true,
    cleaned: keptRefs.join(" "),
  };
}
