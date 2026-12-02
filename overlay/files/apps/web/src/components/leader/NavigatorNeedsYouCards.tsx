import { useState } from "react";
import {
  BrainCircuitIcon,
  CheckIcon,
  HelpCircleIcon,
  RocketIcon,
  SparklesIcon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import {
  emitNavigatorsChanged,
  leaderRequest,
  type AskInquiryPayload,
  type CapabilityTier,
  type CrewDispatchInquiryPayload,
  type MemoryGuardInquiryPayload,
  type NavigatorInquiryRecord,
  type OfferInquiryPayload,
  type PeerCreateInquiryPayload,
  type SquadHandoffInquiryPayload,
  type NavigatorScenarioTemplate,
} from "./leaderTypes";

export interface NavigatorNeedsYouCardsProps {
  readonly leaderId: string;
  readonly inquiries: readonly NavigatorInquiryRecord[];
  readonly templates?: readonly NavigatorScenarioTemplate[];
  readonly busy: boolean;
  readonly isEn: boolean;
  readonly onResolved: (message: string) => Promise<void>;
}

function InquiryCardRow({
  leaderId,
  inquiry,
  templates,
  parentBusy,
  isEn,
  onResolved,
}: {
  readonly leaderId: string;
  readonly inquiry: NavigatorInquiryRecord;
  readonly templates?: readonly NavigatorScenarioTemplate[];
  readonly parentBusy: boolean;
  readonly isEn: boolean;
  readonly onResolved: (message: string) => Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [cardError, setCardError] = useState("");
  const askPayload = inquiry.kind === "ask" ? (inquiry.payload as AskInquiryPayload) : null;
  const recommendedOption = askPayload?.options.find((opt) => opt.recommended)?.id;
  const [selectedIds, setSelectedIds] = useState<readonly string[]>(() =>
    recommendedOption ? [recommendedOption] : [],
  );
  const [customText, setCustomText] = useState("");
  const [addWhitelist, setAddWhitelist] = useState(false);
  const peerPayload = inquiry.kind === "peer_create" ? (inquiry.payload as PeerCreateInquiryPayload) : null;
  const [peerName, setPeerName] = useState(() => peerPayload?.name ?? "");
  const [peerRole, setPeerRole] = useState(() => peerPayload?.role ?? "");
  const [peerTier, setPeerTier] = useState<CapabilityTier>(() => peerPayload?.capabilityTier ?? "propose");

  const disabled = parentBusy || submitting;

  async function submitDecision(
    decision: "accepted" | "rejected",
    extra?: {
      readonly result?: Record<string, unknown>;
      readonly edits?: Record<string, unknown>;
    },
  ) {
    if (disabled) return;
    setSubmitting(true);
    setCardError("");
    try {
      await leaderRequest(`leaders/${leaderId}/inquiries/${inquiry.id}/decide`, {
        expectedPayloadHash: inquiry.payloadHash,
        decision,
        ...(extra?.result ? { result: extra.result } : {}),
        ...(extra?.edits ? { edits: extra.edits } : {}),
      });
      if (inquiry.kind === "peer_create" && decision === "accepted") {
        emitNavigatorsChanged();
      }
      await onResolved(
        decision === "accepted"
          ? isEn
            ? `Confirmed: ${inquiry.title}`
            : `已确认：${inquiry.title}`
          : isEn
            ? `Declined: ${inquiry.title}`
            : `已忽略：${inquiry.title}`,
      );
    } catch (cause) {
      setCardError(
        cause instanceof Error ? cause.message : isEn ? "Failed to submit decision." : "提交决策失败。",
      );
      setSubmitting(false);
    }
  }

  const kindMeta = (() => {
    switch (inquiry.kind) {
      case "ask":
        return {
          icon: <HelpCircleIcon className="size-3.5 text-sky-600" aria-hidden="true" />,
          badge: isEn ? "Decision" : "待选决策",
          tone: "border-sky-500/35 bg-sky-500/5",
        };
      case "offer":
        return {
          icon: <SparklesIcon className="size-3.5 text-indigo-600" aria-hidden="true" />,
          badge: isEn ? "Proposal" : "行动提议",
          tone: "border-indigo-500/35 bg-indigo-500/5",
        };
      case "peer_create":
        return {
          icon: <UserPlusIcon className="size-3.5 text-emerald-600" aria-hidden="true" />,
          badge: isEn ? "New peer" : "建员提案",
          tone: "border-emerald-500/35 bg-emerald-500/5",
        };
      case "crew_dispatch":
        return {
          icon: <RocketIcon className="size-3.5 text-amber-600" aria-hidden="true" />,
          badge: isEn ? "Crew dispatch" : "派单审批",
          tone: "border-amber-500/35 bg-amber-500/5",
        };
      case "memory_guard":
        return {
          icon: <BrainCircuitIcon className="size-3.5 text-rose-600" aria-hidden="true" />,
          badge: isEn ? "Memory guard" : "记忆大删减告警",
          tone: "border-rose-500/35 bg-rose-500/5",
        };
      case "squad_handoff":
        return {
          icon: <UsersIcon className="size-3.5 text-violet-600" aria-hidden="true" />,
          badge: isEn ? "Squad escalation" : "Squad 跨权交接确认",
          tone: "border-violet-500/35 bg-violet-500/5",
        };
    }
  })();

  return (
    <div
      data-testid={`navigator-inquiry-card-${inquiry.id}`}
      data-inquiry-kind={inquiry.kind}
      className={`space-y-2 rounded-xl border p-3 text-xs ${kindMeta.tone}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {kindMeta.icon}
          <span className="truncate font-semibold text-foreground">{inquiry.title}</span>
        </div>
        <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {kindMeta.badge}
        </span>
      </div>
      {inquiry.summary ? <p className="text-[11px] text-muted-foreground">{inquiry.summary}</p> : null}

      {askPayload ? (
        <div className="space-y-2">
          <div className="font-medium text-foreground">{askPayload.question}</div>
          <div className="space-y-1">
            {askPayload.options.map((opt) => {
              const checked = selectedIds.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-1.5 transition-colors ${
                    checked ? "border-primary bg-primary/10" : "border-border/80 bg-background/80"
                  }`}
                >
                  <input
                    type={askPayload.multiSelect ? "checkbox" : "radio"}
                    name={`ask-${inquiry.id}`}
                    data-testid={`navigator-ask-option-${inquiry.id}-${opt.id}`}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => {
                      if (askPayload.multiSelect) {
                        setSelectedIds((prev) =>
                          prev.includes(opt.id) ? prev.filter((id) => id !== opt.id) : [...prev, opt.id],
                        );
                      } else {
                        setSelectedIds([opt.id]);
                      }
                    }}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <span>{opt.label}</span>
                      {opt.recommended ? (
                        <span className="rounded bg-primary/15 px-1 py-0.2 text-[10px] text-primary">
                          {isEn ? "Recommended" : "推荐"}
                        </span>
                      ) : null}
                    </div>
                    {opt.description ? (
                      <div className="text-[11px] text-muted-foreground">{opt.description}</div>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
          {askPayload.allowCustomText !== false ? (
            <input
              type="text"
              data-testid={`navigator-ask-custom-${inquiry.id}`}
              value={customText}
              disabled={disabled}
              onChange={(e) => setCustomText(e.target.value)}
              placeholder={isEn ? "Optional custom answer..." : "可选补充说明或自定义方案…"}
              className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
            />
          ) : null}
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`navigator-inquiry-reject-${inquiry.id}`}
              disabled={disabled}
              onClick={() => void submitDecision("rejected")}
            >
              <XIcon className="mr-1 size-3" aria-hidden="true" />
              {isEn ? "Dismiss" : "忽略"}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid={`navigator-inquiry-accept-${inquiry.id}`}
              disabled={disabled || (selectedIds.length === 0 && !customText.trim())}
              onClick={() =>
                void submitDecision("accepted", {
                  result: {
                    selectedOptionIds: selectedIds,
                    ...(customText.trim() ? { customText: customText.trim() } : {}),
                  },
                })
              }
            >
              <CheckIcon className="mr-1 size-3" aria-hidden="true" />
              {isEn ? "Confirm choice" : "提交选择"}
            </Button>
          </div>
        </div>
      ) : null}

      {inquiry.kind === "offer"
        ? (() => {
            const payload = inquiry.payload as OfferInquiryPayload;
            const fields = payload.fields ?? {};
            const effectiveTier =
              typeof fields.capabilityTier === "string" && fields.capabilityTier
                ? fields.capabilityTier
                : payload.actionType === "apply_template" && typeof fields.templateId === "string"
                  ? templates?.find((tpl) => tpl.id === fields.templateId)?.defaultCapabilityTier
                  : undefined;
            const boundItems: string[] = [
              `action=${payload.actionType}`,
              typeof fields.projectId === "string" && fields.projectId ? `project=${fields.projectId}` : "",
              typeof fields.itemId === "string" && fields.itemId
                ? `item=${fields.itemId}`
                : inquiry.itemId
                  ? `item=${inquiry.itemId}`
                  : "",
              typeof fields.title === "string" && fields.title ? `title=${fields.title}` : "",
              typeof fields.status === "string" && fields.status ? `status=${fields.status}` : "",
              typeof fields.priority === "string" && fields.priority ? `priority=${fields.priority}` : "",
              typeof fields.doneMeans === "string"
                ? `doneMeans=${fields.doneMeans || (isEn ? "(empty)" : "(清空)")}`
                : "",
              typeof fields.description === "string"
                ? `description=${fields.description || (isEn ? "(empty)" : "(清空)")}`
                : "",
              typeof fields.prompt === "string" && fields.prompt
                ? `prompt=${fields.prompt}`
                : "",
              typeof fields.expectedVersion === "number" && Number.isFinite(fields.expectedVersion)
                ? `expectedVersion=${fields.expectedVersion}`
                : "",
              typeof fields.note === "string"
                ? `note=${fields.note || (isEn ? "(empty)" : "(清空)")}`
                : "",
              fields.snoozedUntil === null
                ? `snoozedUntil=${isEn ? "(clear)" : "(清空)"}`
                : fields.snoozedUntil !== undefined
                  ? `snoozedUntil=${String(fields.snoozedUntil)}`
                  : "",
              typeof fields.templateId === "string" && fields.templateId ? `template=${fields.templateId}` : "",
              effectiveTier ? `tier=${effectiveTier}` : "",
              fields.awarenessScope !== undefined
                ? `scope=${JSON.stringify(fields.awarenessScope)}`
                : "",
              Array.isArray(fields.dispatchProjectIds)
                ? `whitelist=${fields.dispatchProjectIds.join(",") || "[]"}`
                : "",
              fields.pluginToolPolicy !== undefined
                ? `plugins=${JSON.stringify(fields.pluginToolPolicy)}`
                : "",
            ].filter(Boolean);
            return (
              <div className="space-y-2">
                <div className="rounded-lg bg-background/80 px-2.5 py-1.5 text-[11px] text-foreground">
                  {payload.rationale}
                </div>
                <div
                  data-testid={`navigator-offer-details-${inquiry.id}`}
                  className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1 font-mono text-[10px] text-muted-foreground"
                >
                  {boundItems.join(" · ")}
                </div>
                {payload.doneMeans ? (
                  <div className="text-[11px] text-muted-foreground">
                    {isEn ? "Done means: " : "完成标准："}
                    {payload.doneMeans}
                  </div>
                ) : null}
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`navigator-inquiry-reject-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("rejected")}
                  >
                    {isEn ? "Decline" : "拒绝"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`navigator-inquiry-accept-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("accepted")}
                  >
                    {isEn ? "Approve action" : "同意执行"}
                  </Button>
                </div>
              </div>
            );
          })()
        : null}

      {peerPayload ? (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <input
              type="text"
              data-testid={`navigator-peer-name-${inquiry.id}`}
              value={peerName}
              disabled={disabled}
              onChange={(e) => setPeerName(e.target.value)}
              placeholder={isEn ? "Navigator name" : "新领航员名字"}
              className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            />
            <select
              data-testid={`navigator-peer-tier-${inquiry.id}`}
              value={peerTier}
              disabled={disabled}
              onChange={(e) => setPeerTier(e.target.value as CapabilityTier)}
              className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              <option value="observe">observe ({isEn ? "Read-only" : "只读观察"})</option>
              <option value="propose">propose ({isEn ? "Ask on dispatch" : "派单需批准"})</option>
              <option value="scoped_dispatch">scoped_dispatch ({isEn ? "Project whitelist" : "白名单免批"})</option>
              <option value="full_crew">full_crew ({isEn ? "Full Crew" : "全量授权"})</option>
            </select>
          </div>
          <input
            type="text"
            data-testid={`navigator-peer-role-${inquiry.id}`}
            value={peerRole}
            disabled={disabled}
            onChange={(e) => setPeerRole(e.target.value)}
            placeholder={isEn ? "Role prompt (SOUL.md)" : "职责说明（写入 SOUL.md）"}
            className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
          />
          <div
            data-testid={`navigator-peer-permissions-${inquiry.id}`}
            className="flex flex-wrap gap-1.5 rounded-lg bg-muted/45 px-2 py-1.5 font-mono text-[10px] text-muted-foreground"
          >
            <span>
              {isEn ? "scope" : "感知"}:{" "}
              {peerPayload.awarenessScope.kind === "projects"
                ? `projects(${peerPayload.awarenessScope.projectIds.join(",") || "none"})`
                : peerPayload.awarenessScope.kind}
            </span>
            <span>
              {isEn ? "dispatch" : "派单白名单"}:{" "}
              {peerPayload.dispatchProjectIds.length > 0
                ? peerPayload.dispatchProjectIds.join(",")
                : "none"}
            </span>
            <span>
              {isEn ? "plugins" : "插件"}:{" "}
              {peerPayload.pluginToolPolicy?.mode === "allowlist"
                ? `allowlist(${peerPayload.pluginToolPolicy.tools.join(",") || "empty"})`
                : peerPayload.pluginToolPolicy?.mode ?? "inherit"}
            </span>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`navigator-inquiry-reject-${inquiry.id}`}
              disabled={disabled}
              onClick={() => void submitDecision("rejected")}
            >
              {isEn ? "Decline" : "拒绝"}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid={`navigator-inquiry-accept-${inquiry.id}`}
              disabled={disabled || !peerName.trim()}
              onClick={() =>
                void submitDecision("accepted", {
                  edits: {
                    name: peerName.trim(),
                    role: peerRole,
                    capabilityTier: peerTier,
                  },
                })
              }
            >
              {isEn ? "Create Navigator" : "确认新建"}
            </Button>
          </div>
        </div>
      ) : null}

      {inquiry.kind === "crew_dispatch"
        ? (() => {
            const payload = inquiry.payload as CrewDispatchInquiryPayload;
            return (
              <div className="space-y-2">
                <div className="rounded-lg bg-background/80 p-2 font-mono text-[11px] text-foreground">
                  <div className="font-sans font-medium">
                    {payload.projectTitle || payload.projectId} · {payload.title}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap text-muted-foreground">{payload.prompt}</div>
                </div>
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    data-testid={`navigator-crew-whitelist-${inquiry.id}`}
                    checked={addWhitelist}
                    disabled={disabled}
                    onChange={(e) => setAddWhitelist(e.target.checked)}
                  />
                  <span>
                    {isEn
                      ? "Add this project to Navigator Crew whitelist"
                      : "同时将该文件夹加入此领航员派单白名单"}
                  </span>
                </label>
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`navigator-inquiry-reject-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("rejected")}
                  >
                    {isEn ? "Decline" : "拒绝派单"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`navigator-inquiry-accept-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() =>
                      void submitDecision("accepted", {
                        result: { addProjectToWhitelist: addWhitelist },
                      })
                    }
                  >
                    {isEn ? "Approve Crew run" : "批准启动 Crew"}
                  </Button>
                </div>
              </div>
            );
          })()
        : null}

      {inquiry.kind === "memory_guard"
        ? (() => {
            const payload = inquiry.payload as MemoryGuardInquiryPayload;
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono text-foreground">{payload.relativePath}</span>
                  <span>
                    {isEn
                      ? `Shrink ${Math.round(payload.shrinkRatio * 100)}% (${payload.previousChars} -> ${payload.nextChars} chars)`
                      : `体积缩减 ${Math.round(payload.shrinkRatio * 100)}%（${payload.previousChars} -> ${payload.nextChars} 字）`}
                  </span>
                  <span>
                    {isEn
                      ? `Headings ${payload.previousHeadings} -> ${payload.nextHeadings}`
                      : `标题 ${payload.previousHeadings} -> ${payload.nextHeadings}`}
                  </span>
                </div>
                {payload.diffPreview ? (
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-lg bg-muted/60 p-2 font-mono text-[10px] text-foreground">
                    {payload.diffPreview}
                  </pre>
                ) : null}
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`navigator-inquiry-reject-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("rejected")}
                  >
                    {isEn ? "Keep original" : "拒绝删改"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    data-testid={`navigator-inquiry-accept-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("accepted")}
                  >
                    {isEn ? "Allow overwrite" : "确认覆盖写入"}
                  </Button>
                </div>
              </div>
            );
          })()
        : null}

      {inquiry.kind === "squad_handoff"
        ? (() => {
            const payload = inquiry.payload as SquadHandoffInquiryPayload;
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className="rounded bg-background/85 px-1.5 py-0.5 font-medium text-foreground">
                    {payload.squadName}
                  </span>
                  <span className="font-medium text-foreground">
                    {payload.fromLeaderName} -&gt; {payload.toLeaderName}
                  </span>
                  <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                    {payload.requestedAction} · hop {payload.hopCount}/1
                  </span>
                  {payload.projectTitle || payload.projectId ? (
                    <span className="rounded bg-background/85 px-1.5 py-0.5 text-[10px]">
                      {payload.projectTitle ?? payload.projectId}
                    </span>
                  ) : null}
                </div>
                {payload.escalationReasons.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {payload.escalationReasons.map((reason) => (
                      <span
                        key={reason}
                        className="rounded border border-violet-500/35 bg-background/85 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300"
                      >
                        {reason}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="rounded-lg bg-muted/60 p-2 text-[11px] text-foreground">
                  {payload.message}
                </div>
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`navigator-inquiry-reject-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("rejected")}
                  >
                    <XIcon className="mr-1 size-3" aria-hidden="true" />
                    {isEn ? "Deny handoff" : "拒绝跨权交接"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`navigator-inquiry-accept-${inquiry.id}`}
                    disabled={disabled}
                    onClick={() => void submitDecision("accepted")}
                  >
                    <CheckIcon className="mr-1 size-3" aria-hidden="true" />
                    {isEn ? "Approve once" : "批准本次交接"}
                  </Button>
                </div>
              </div>
            );
          })()
        : null}

      {cardError ? (
        <p className="text-[11px] text-destructive" role="alert">
          {cardError}
        </p>
      ) : null}
    </div>
  );
}

export function NavigatorNeedsYouCards({
  leaderId,
  inquiries,
  templates,
  busy,
  isEn,
  onResolved,
}: NavigatorNeedsYouCardsProps) {
  if (inquiries.length === 0) return null;
  return (
    <div data-testid="navigator-needs-you-inquiries" className="space-y-2">
      <h3 className="text-xs font-semibold text-foreground">
        {isEn ? "Navigator inquiries" : "领航员待拍板征询"}
      </h3>
      {inquiries.map((inquiry) => (
        <InquiryCardRow
          key={inquiry.id}
          leaderId={leaderId}
          inquiry={inquiry}
          {...(templates !== undefined ? { templates } : {})}
          parentBusy={busy}
          isEn={isEn}
          onResolved={onResolved}
        />
      ))}
    </div>
  );
}
