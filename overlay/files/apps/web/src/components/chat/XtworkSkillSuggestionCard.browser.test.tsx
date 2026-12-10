import "~/index.css";
import {
  DEFAULT_XTWORK_SKILLS_CONFIG,
  type SkillExtractionSuggestion,
  type SkillsCatalogSnapshot,
} from "@t3tools/shared/xtworkSkills";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { XtworkSkillSuggestionCard } from "./XtworkSkillSuggestionCard";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-suggestion-bearer",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const EMPTY_SNAPSHOT: SkillsCatalogSnapshot = {
  skills: [],
  countsBySource: {
    personal: 0,
    bundled: 0,
    workbuddy: 0,
    "claude-code": 0,
    codex: 0,
    agents: 0,
    "claude-plugins": 0,
  },
  enabledCount: 0,
  totalCount: 0,
  personalDir: "/Users/test/.xtwork/skills",
  folders: [],
  config: DEFAULT_XTWORK_SKILLS_CONFIG,
  warnings: [],
};

function makeSuggestion(
  overrides: Partial<SkillExtractionSuggestion> = {},
): SkillExtractionSuggestion {
  return {
    id: "sug-1",
    threadId: "thread-alpha",
    runId: "run-1",
    status: "pending",
    action: "create",
    skillName: "pr-review-checklist",
    skillDescription: "在代码审查时按安全、测试、边界条件三步输出精简结论",
    reasoning: "Repeated multi-step PR review workflow detected.",
    content:
      "---\nname: pr-review-checklist\ndescription: 在代码审查时按安全、测试、边界条件三步输出精简结论\n---\n\n# PR Review Checklist\n\n1. Check boundaries.",
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T09:00:00.000Z",
    ...overrides,
  };
}

function createHoldOpenSseResponse(
  signal?: AbortSignal | null,
  onController?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      onController?.(controller);
      if (signal) {
        const handleAbort = () => {
          try {
            controller.close();
          } catch {
            return;
          }
        };
        if (signal.aborted) {
          handleAbort();
        } else {
          signal.addEventListener("abort", handleAbort, { once: true });
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function parseUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return new URL(raw, "http://localhost");
}

it("renders pending suggestion card, expands editable preview, submits edited content to /accept, and transitions to saved confirmation", async () => {
  const pending = makeSuggestion();
  const acceptCalls: Array<{ id: string; content?: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (
        url.pathname === "/api/xtwork/skills/suggestions" &&
        url.searchParams.get("threadId") === "thread-alpha"
      ) {
        return Response.json({ suggestion: pending, suggestions: [pending] });
      }
      if (
        url.pathname === "/api/xtwork/skills/suggestions/sug-1/accept" &&
        init?.method === "POST"
      ) {
        const body = JSON.parse(String(init.body ?? "{}")) as { content?: string };
        acceptCalls.push({ id: "sug-1", ...(body.content !== undefined ? { content: body.content } : {}) });
        return Response.json({
          suggestion: {
            ...pending,
            status: "created",
            content: body.content ?? pending.content,
            savedPath: "/Users/test/.xtwork/skills/pr-review-checklist/SKILL.md",
          },
          snapshot: EMPTY_SNAPSHOT,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillSuggestionCard threadId="thread-alpha" />);

  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).toBeVisible();
  await expect.element(screen.getByText("建议提取技能")).toBeVisible();
  await expect.element(screen.getByText("pr-review-checklist")).toBeVisible();
  await expect.element(screen.getByTestId("skill-suggestion-preview")).not.toBeInTheDocument();

  await screen.getByTestId("skill-suggestion-preview-toggle").click();
  const editor = screen.getByTestId("skill-suggestion-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveValue(pending.content);

  const editedMarkdown = `${pending.content}\n2. Verify error handling.`;
  await editor.fill(editedMarkdown);
  await expect.element(screen.getByText("已编辑")).toBeVisible();

  await screen.getByTestId("skill-suggestion-accept").click();
  await vi.waitFor(() => {
    expect(acceptCalls).toEqual([{ id: "sug-1", content: editedMarkdown }]);
  });

  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("xtwork-skill-suggestion-saved")).toBeVisible();
  await expect.element(screen.getByText("已保存技能：pr-review-checklist")).toBeVisible();

  await screen.getByRole("button", { name: "查看技能" }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/skills");
  });

  await screen.getByRole("button", { name: "关闭技能提示" }).click();
  await expect.element(screen.getByTestId("xtwork-skill-suggestion-saved")).not.toBeInTheDocument();
});

it("dismisses pending suggestion via /dismiss and hides the card", async () => {
  const pending = makeSuggestion({
    id: "sug-update-2",
    action: "update",
    skillName: "release-notes",
  });
  const dismissedIds: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (
        url.pathname === "/api/xtwork/skills/suggestions" &&
        url.searchParams.get("threadId") === "thread-alpha"
      ) {
        return Response.json({ suggestion: pending, suggestions: [pending] });
      }
      if (
        url.pathname === "/api/xtwork/skills/suggestions/sug-update-2/dismiss" &&
        init?.method === "POST"
      ) {
        dismissedIds.push("sug-update-2");
        return Response.json({
          suggestion: {
            ...pending,
            status: "dismissed",
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillSuggestionCard threadId="thread-alpha" />);

  await expect.element(screen.getByText("建议更新技能")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "更新技能" })).toBeVisible();

  await screen.getByTestId("skill-suggestion-dismiss").click();
  await vi.waitFor(() => {
    expect(dismissedIds).toEqual(["sug-update-2"]);
  });
  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).not.toBeInTheDocument();
});

it("reveals a new suggestion card live via SSE suggestion_updated and ignores other threads", async () => {
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal, (controller) => {
          sseController = controller;
        });
      }
      if (url.pathname === "/api/xtwork/skills/suggestions") {
        return Response.json({ suggestion: null, suggestions: [] });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillSuggestionCard threadId="thread-live" />);

  await vi.waitFor(() => {
    expect(sseController).not.toBeNull();
  });
  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).not.toBeInTheDocument();

  const otherThreadSuggestion = makeSuggestion({
    id: "sug-other",
    threadId: "thread-other",
    skillName: "ignored-skill",
  });
  sseController!.enqueue(
    new TextEncoder().encode(
      `data: ${JSON.stringify({ type: "suggestion_updated", timestamp: "2026-12-10T10:00:00.000Z", suggestion: otherThreadSuggestion })}\n\n`,
    ),
  );
  await expect.element(screen.getByText("ignored-skill")).not.toBeInTheDocument();

  const matchingSuggestion = makeSuggestion({
    id: "sug-live-9",
    threadId: "thread-live",
    skillName: "live-extracted-skill",
    skillDescription: "由后台自动提取并在当前对话实时推送的新技能",
  });
  sseController!.enqueue(
    new TextEncoder().encode(
      `data: ${JSON.stringify({ type: "suggestion_updated", timestamp: "2026-12-10T10:00:02.000Z", suggestion: matchingSuggestion })}\n\n`,
    ),
  );

  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).toBeVisible();
  await expect.element(screen.getByText("live-extracted-skill")).toBeVisible();
  await expect.element(screen.getByText("由后台自动提取并在当前对话实时推送的新技能")).toBeVisible();
});

it("discards a stale delayed empty GET response after SSE already delivered a newer suggestion_updated", async () => {
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let resolveDelayedGet!: (response: Response) => void;
  const delayedGetPromise = new Promise<Response>((resolve) => {
    resolveDelayedGet = resolve;
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal, (controller) => {
          sseController = controller;
        });
      }
      if (url.pathname === "/api/xtwork/skills/suggestions") {
        return delayedGetPromise;
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillSuggestionCard threadId="thread-race" />);

  await vi.waitFor(() => {
    expect(sseController).not.toBeNull();
  });

  const liveSuggestion = makeSuggestion({
    id: "sug-race-live",
    threadId: "thread-race",
    skillName: "sse-first-skill",
    skillDescription: "SSE 先到达的新建议不应被滞后的空 GET 覆盖",
  });
  sseController!.enqueue(
    new TextEncoder().encode(
      `data: ${JSON.stringify({ type: "suggestion_updated", timestamp: "2026-12-10T10:05:00.000Z", suggestion: liveSuggestion })}\n\n`,
    ),
  );

  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).toBeVisible();
  await expect.element(screen.getByText("sse-first-skill")).toBeVisible();

  resolveDelayedGet(Response.json({ suggestion: null, suggestions: [] }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  await expect.element(screen.getByTestId("xtwork-skill-suggestion-card")).toBeVisible();
  await expect.element(screen.getByText("sse-first-skill")).toBeVisible();
  await expect.element(screen.getByText("SSE 先到达的新建议不应被滞后的空 GET 覆盖")).toBeVisible();
});
