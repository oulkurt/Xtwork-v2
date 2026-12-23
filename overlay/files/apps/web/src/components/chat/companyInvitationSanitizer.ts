import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isCompanyInvitationText } from "@t3tools/shared/xtworkCompanyInvitation";

export function isStandaloneCompanyInvitationForGuard(value: string): boolean {
  return isCompanyInvitationText(value.trim());
}

export function stripCompanyInvitationIgnoringContextReferences(value: string): {
  readonly matched: boolean;
  readonly cleaned: string;
} {
  if (isStandaloneCompanyInvitationForGuard(value)) {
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
  if (!isStandaloneCompanyInvitationForGuard(remaining)) {
    return { matched: false, cleaned: value };
  }
  return {
    matched: true,
    cleaned: keptRefs.join(" "),
  };
}

function answerValueContainsStandaloneCompanyInvitation(value: unknown): boolean {
  if (typeof value === "string") {
    return stripCompanyInvitationIgnoringContextReferences(value).matched;
  }
  if (Array.isArray(value)) {
    return value.some(
      (entry) =>
        typeof entry === "string" &&
        stripCompanyInvitationIgnoringContextReferences(entry).matched,
    );
  }
  return false;
}

export function findCompanyInvitationAnswerQuestionIds(
  answers: Record<string, unknown>,
  draftAnswers?: Readonly<Record<string, { readonly customAnswer?: string } | undefined>>,
): ReadonlyArray<string> {
  const ids = new Set<string>();
  for (const [questionId, value] of Object.entries(answers)) {
    if (answerValueContainsStandaloneCompanyInvitation(value)) {
      ids.add(questionId);
    }
  }
  if (draftAnswers) {
    for (const [questionId, draft] of Object.entries(draftAnswers)) {
      if (
        typeof draft?.customAnswer === "string" &&
        stripCompanyInvitationIgnoringContextReferences(draft.customAnswer).matched
      ) {
        ids.add(questionId);
      }
    }
  }
  return Array.from(ids);
}
