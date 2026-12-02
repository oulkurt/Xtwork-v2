import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeSignoffSignature,
  formatIssueBody,
  formatReplyComment,
  formatSignoffComment,
  type GithubComment,
  type GithubIssue,
  type GithubRelease,
} from "./github.ts";
import type { Env, FeedbackBoardSnapshot, FeedbackItem } from "./types.ts";
import worker, { FeedbackCoordinator, hashInstallId, stripXtworkMarkers } from "./worker.ts";

class MemoryKvNamespace {
  readonly store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

type StoredR2Entry = {
  readonly bytes: Uint8Array;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  readonly httpEtag: string;
};

class MemoryR2Bucket {
  readonly objects = new Map<string, StoredR2Entry>();

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null,
    options?: R2PutOptions,
  ): Promise<R2Object> {
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) {
      bytes = value.slice();
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else {
      bytes = new Uint8Array(0);
    }
    const httpMetadata =
      options?.httpMetadata && !(options.httpMetadata instanceof Headers)
        ? options.httpMetadata
        : undefined;
    const entry: StoredR2Entry = {
      bytes,
      httpMetadata,
      customMetadata: options?.customMetadata,
      httpEtag: `"etag-${key}-${bytes.byteLength}"`,
    };
    this.objects.set(key, entry);
    return {
      key,
      size: bytes.byteLength,
      httpEtag: entry.httpEtag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
    } as unknown as R2Object;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const bodyBytes = entry.bytes.slice();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bodyBytes);
        controller.close();
      },
    });
    return {
      key,
      size: bodyBytes.byteLength,
      httpEtag: entry.httpEtag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
      body: stream,
      async arrayBuffer() {
        return bodyBytes.buffer.slice(bodyBytes.byteOffset, bodyBytes.byteOffset + bodyBytes.byteLength);
      },
    } as unknown as R2ObjectBody;
  }
}

class MemoryDurableObjectStorage {
  readonly entries = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.entries.get(key) as T | undefined;
  }

  async put(
    keyOrEntries: string | Record<string, unknown>,
    value?: unknown,
  ): Promise<void> {
    if (typeof keyOrEntries === "string") {
      this.entries.set(keyOrEntries, value);
      return;
    }
    for (const [key, entryValue] of Object.entries(keyOrEntries)) {
      this.entries.set(key, entryValue);
    }
  }

  async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    if (Array.isArray(keyOrKeys)) {
      let deletedCount = 0;
      for (const key of keyOrKeys) {
        if (this.entries.delete(key)) {
          deletedCount += 1;
        }
      }
      return deletedCount;
    }
    return this.entries.delete(keyOrKeys);
  }

  async list<T = unknown>(options?: { readonly prefix?: string }): Promise<Map<string, T>> {
    const prefix = options?.prefix ?? "";
    const result = new Map<string, T>();
    for (const [key, value] of this.entries) {
      if (!prefix || key.startsWith(prefix)) {
        result.set(key, value as T);
      }
    }
    return result;
  }
}

class MemoryCoordinatorNamespace {
  private readonly instances = new Map<string, FeedbackCoordinator>();
  readonly storages = new Map<string, MemoryDurableObjectStorage>();

  idFromName(name: string): DurableObjectId {
    return {
      toString: () => name,
      equals: (other: DurableObjectId) => other.toString() === name,
      name,
    } as unknown as DurableObjectId;
  }

  get(id: DurableObjectId): DurableObjectStub {
    const key = id.toString();
    let instance = this.instances.get(key);
    if (!instance) {
      const storage = new MemoryDurableObjectStorage();
      const state = { storage } as unknown as DurableObjectState;
      instance = new FeedbackCoordinator(state);
      this.instances.set(key, instance);
      this.storages.set(key, storage);
    }
    const target = instance;
    return {
      id,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        return target.fetch(
          request as unknown as Parameters<FeedbackCoordinator["fetch"]>[0],
        ) as unknown as Promise<Response>;
      },
    } as unknown as DurableObjectStub;
  }
}

function createTestEnv(overrides: Partial<Env> = {}): {
  readonly env: Env;
  readonly kv: MemoryKvNamespace;
  readonly r2: MemoryR2Bucket;
} {
  const kv = new MemoryKvNamespace();
  const r2 = new MemoryR2Bucket();
  const env: Env = {
    FEEDBACK_KV: kv as unknown as KVNamespace,
    FEEDBACK_R2: r2 as unknown as R2Bucket,
    GITHUB_OWNER: "oulkurt",
    GITHUB_REPO: "Xtwork-v2-feedback",
    PUBLIC_BASE_URL: "https://feedback.skykale.cn",
    GITHUB_TOKEN: "ghp_test_token",
    GITHUB_WEBHOOK_SECRET: "whsec_test_secret_123",
    INSTALL_ID_SALT: "test-salt-2026",
    MAINTAINER_LOGINS: "oulkurt",
    BOARD_CACHE_TTL_SECONDS: "60",
    ...overrides,
  };
  return { env, kv, r2 };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

function jsonFetchResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function invokeWorker(request: Request, env: Env): Promise<Response> {
  return worker.fetch!(
    request as unknown as Parameters<NonNullable<ExportedHandler<Env>["fetch"]>>[0],
    env,
    {} as ExecutionContext,
  ) as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("feedback-worker", () => {
  it("reports health status with repository and binding readiness", async () => {
    const { env } = createTestEnv();
    const response = await invokeWorker(new Request("https://feedback.skykale.cn/v1/health"), env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      repository: "oulkurt/Xtwork-v2-feedback",
      hasGithubAuth: true,
      hasR2: true,
      hasKv: true,
    });
  });

  it("syncs GitHub Issues into 4 columns, contributor buckets, changelog, and personalized isMine", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const { env, kv } = createTestEnv();
    const aliceInstallId = "install-alice-secret-raw-id";
    const aliceHash = await hashInstallId(aliceInstallId, env.INSTALL_ID_SALT ?? "");
    const bobHash = await hashInstallId("install-bob-raw-id", env.INSTALL_ID_SALT ?? "");

    const issues: GithubIssue[] = [
      {
        number: 10,
        title: "Sidebar flickers on resize",
        body: formatIssueBody("Flickers when resizing panel.", {
          v: 1,
          authorName: "Alice",
          installIdHash: aliceHash,
          isCompanyMember: true,
          images: ["https://feedback.skykale.cn/media/abcdef1234567890.png"],
          diagnosticId: "diag_0123456789abcdef01234567",
        }),
        state: "closed",
        state_reason: "completed",
        labels: [{ name: "public-feedback" }, { name: "kind:bug" }, { name: "status:resolved" }],
        comments: 1,
        created_at: "2026-11-29T10:00:00.000Z",
        updated_at: "2026-12-01T10:00:00.000Z",
        closed_at: "2026-12-01T10:00:00.000Z",
        html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/10",
      },
      {
        number: 11,
        title: "Add workspace quick switcher",
        body: formatIssueBody("Cmd+K switcher would help.", {
          v: 1,
          authorName: "Bob",
          installIdHash: bobHash,
          isCompanyMember: false,
          images: [],
        }),
        state: "open",
        labels: [{ name: "public-feedback" }, { name: "kind:feature" }],
        assignee: { login: "oulkurt" },
        comments: 0,
        created_at: "2026-11-20T09:00:00.000Z",
        updated_at: "2026-11-21T09:00:00.000Z",
        html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/11",
      },
      {
        number: 12,
        title: "Support custom font size",
        body: formatIssueBody("Allow scaling chat text.", {
          v: 1,
          authorName: "Alice",
          installIdHash: aliceHash,
          isCompanyMember: true,
          images: [],
        }),
        state: "open",
        labels: [{ name: "kind:improvement" }],
        comments: 0,
        created_at: "2026-12-01T08:00:00.000Z",
        updated_at: "2026-12-01T08:00:00.000Z",
        html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/12",
      },
      {
        number: 13,
        title: "Bundle local browser binary",
        body: "Too large to bundle.",
        state: "closed",
        state_reason: "not_planned",
        labels: [{ name: "public-feedback" }, { name: "kind:feature" }],
        user: { login: "carol" },
        comments: 0,
        created_at: "2026-10-01T08:00:00.000Z",
        updated_at: "2026-10-02T08:00:00.000Z",
        closed_at: "2026-10-02T08:00:00.000Z",
        html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/13",
      },
      {
        number: 14,
        title: "Internal pull request should be skipped",
        body: "PR body",
        state: "open",
        labels: [{ name: "public-feedback" }],
        comments: 0,
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
        pull_request: { url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/pulls/14" },
      },
    ];

    const comments: GithubComment[] = [
      {
        id: 501,
        body: "1.0.20 已补充: 修复了侧边栏 resize 抖动问题。",
        user: { login: "oulkurt" },
        author_association: "OWNER",
        created_at: "2026-12-01T09:30:00.000Z",
        issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/10",
      },
    ];

    const releases: GithubRelease[] = [
      {
        tag_name: "v1.0.20",
        name: "v1.0.20 Desktop Stability",
        published_at: "2026-12-01T18:00:00.000Z",
        html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/releases/tag/v1.0.20",
        body: "- Fixed sidebar resize flicker (#10)\n- Improved startup speed\n* Also closes #10 and #99",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/issues/comments")) return jsonFetchResponse(comments);
      if (url.includes("/issues?")) return jsonFetchResponse(issues);
      if (url.includes("/releases?")) return jsonFetchResponse(releases);
      return jsonFetchResponse({ message: "Not Found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const aliceResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        headers: { "X-Xtwork-Install-Id": aliceInstallId },
      }),
      env,
    );
    expect(aliceResponse.status).toBe(200);
    const aliceText = await aliceResponse.text();
    expect(aliceText).not.toContain(aliceInstallId);
    expect(aliceText).not.toContain(aliceHash);
    expect(aliceText).not.toContain("xtwork-feedback:");

    const snapshot = JSON.parse(aliceText) as FeedbackBoardSnapshot;
    expect(snapshot.source).toBe("remote");
    expect(snapshot.repository).toBe("oulkurt/Xtwork-v2-feedback");
    expect(snapshot.items).toHaveLength(4);
    expect(snapshot.counts).toEqual({
      proposed: 1,
      accepted: 1,
      resolved: 1,
      declined: 1,
    });

    const item10 = snapshot.items.find((entry) => entry.number === 10);
    expect(item10?.status).toBe("resolved");
    expect(item10?.body).toBe("Flickers when resizing panel.");
    expect(item10?.maintainerName).toBe("oulkurt");
    expect(item10?.maintainerNote).toContain("修复了侧边栏 resize 抖动问题");
    expect(item10?.resolvedVersion).toBe("1.0.20");
    expect(item10?.diagnosticId).toBe("diag_0123456789abcdef01234567");
    expect(item10?.images).toEqual(["https://feedback.skykale.cn/media/abcdef1234567890.png"]);
    expect(item10?.isMine).toBe(true);
    expect(item10?.author.isCurrentUser).toBe(true);

    const item11 = snapshot.items.find((entry) => entry.number === 11);
    expect(item11?.status).toBe("accepted");
    expect(item11?.isMine).toBe(false);

    expect(snapshot.contributors.week.resolvedTotal).toBe(1);
    expect(snapshot.contributors.week.contributorTotal).toBe(1);
    expect(snapshot.contributors.week.leaders[0]?.name).toBe("Alice");
    expect(snapshot.contributors.month.contributorTotal).toBe(2);
    expect(snapshot.contributors.all.contributorTotal).toBe(3);

    expect(snapshot.changelog).toHaveLength(1);
    expect(snapshot.changelog[0]?.version).toBe("v1.0.20");
    expect(snapshot.changelog[0]?.highlights).toEqual([
      "Fixed sidebar resize flicker (#10)",
      "Improved startup speed",
      "Also closes #10 and #99",
    ]);
    expect(snapshot.changelog[0]?.resolvedNumbers).toEqual([10, 99]);

    expect(kv.store.has("board:v1:oulkurt/Xtwork-v2-feedback")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const bobResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        headers: { "X-Xtwork-Install-Id": "install-bob-raw-id" },
      }),
      env,
    );
    expect(bobResponse.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bobSnapshot = (await bobResponse.json()) as FeedbackBoardSnapshot;
    expect(bobSnapshot.items.find((entry) => entry.number === 10)?.isMine).toBe(false);
    expect(bobSnapshot.items.find((entry) => entry.number === 11)?.isMine).toBe(true);
  });

  it("creates feedback with image upload to R2 media/, strips metadata in response, and invalidates KV cache", async () => {
    const { env, kv, r2 } = createTestEnv();
    await kv.put("board:v1:oulkurt/Xtwork-v2-feedback", JSON.stringify({ stale: true }));

    const rawInstallId = "raw-device-id-xyz";
    const expectedHash = await hashInstallId(rawInstallId, env.INSTALL_ID_SALT ?? "");
    let createdGithubPayload: { title: string; body: string; labels: string[] } | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        createdGithubPayload = JSON.parse(String(init?.body ?? "{}")) as {
          title: string;
          body: string;
          labels: string[];
        };
        const createdIssue: GithubIssue = {
          number: 42,
          title: createdGithubPayload.title,
          body: createdGithubPayload.body,
          state: "open",
          labels: createdGithubPayload.labels.map((name) => ({ name })),
          comments: 0,
          created_at: "2026-12-02T11:00:00.000Z",
          updated_at: "2026-12-02T11:00:00.000Z",
          html_url: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/42",
        };
        return jsonFetchResponse(createdIssue, 201);
      }),
    );

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const response = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": rawInstallId,
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify({
          category: "bug",
          title: "Editor freezes on paste",
          body: "Steps to reproduce: paste 200 lines.",
          nickname: "Lin Mei",
          isCompanyMember: true,
          diagnosticId: "diag_0123456789abcdef01234567",
          appVersion: "1.0.21",
          platform: "darwin-arm64",
          images: [
            {
              filename: "freeze.png",
              mimeType: "image/png",
              dataUrl: `data:image/png;base64,${bytesToBase64(pngBytes)}`,
            },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(201);
    expect(kv.store.has("board:v1:oulkurt/Xtwork-v2-feedback")).toBe(false);

    const mediaKeys = Array.from(r2.objects.keys());
    expect(mediaKeys).toHaveLength(1);
    expect(mediaKeys[0]).toMatch(/^media\/[a-f0-9]{32}\.png$/);
    expect(r2.objects.get(mediaKeys[0]!)?.bytes).toEqual(pngBytes);

    expect(createdGithubPayload).not.toBeNull();
    expect(createdGithubPayload!.labels).toEqual([
      "public-feedback",
      "kind:bug",
      "status:proposed",
    ]);
    expect(createdGithubPayload!.body).toContain(
      "> 诊断包编号: diag_0123456789abcdef01234567 (仅开发者私有可见)",
    );
    expect(createdGithubPayload!.body).toContain(expectedHash);
    expect(createdGithubPayload!.body).toContain('"isCompanyMember":false');
    expect(createdGithubPayload!.body).not.toContain(rawInstallId);

    const responseJson = (await response.json()) as { item: FeedbackItem };
    expect(responseJson.item.number).toBe(42);
    expect(responseJson.item.body).toBe("Steps to reproduce: paste 200 lines.");
    expect(responseJson.item.body).not.toContain("xtwork-feedback:");
    expect(responseJson.item.author.displayName).toBe("Lin Mei");
    expect(responseJson.item.author.isCompanyMember).toBe(false);
    expect(responseJson.item.diagnosticId).toBe("diag_0123456789abcdef01234567");
    expect(responseJson.item.isMine).toBe(true);
    expect(responseJson.item.images).toHaveLength(1);
    expect(responseJson.item.images[0]).toBe(
      `https://feedback.skykale.cn/${mediaKeys[0]}`,
    );

    const invalidMimeResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "bug",
          title: "SVG should fail",
          body: "Reject SVG",
          images: [
            {
              filename: "xss.svg",
              mimeType: "image/svg+xml",
              dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            },
          ],
        }),
      }),
      env,
    );
    expect(invalidMimeResponse.status).toBe(400);
  });

  it("serves valid media keys with security headers and rejects traversal or private-diagnostics keys with 404", async () => {
    const { env, r2 } = createTestEnv();
    const validKey = "abcdef0123456789abcdef0123456789.png";
    const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    await r2.put(`media/${validKey}`, imageBytes, {
      httpMetadata: { contentType: "image/png" },
    });
    await r2.put(
      "private-diagnostics/diag_0123456789abcdef01234567.json.gz",
      new Uint8Array([0x1f, 0x8b, 8, 0]),
    );

    const okResponse = await invokeWorker(
      new Request(`https://feedback.skykale.cn/media/${validKey}`),
      env,
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers.get("Content-Type")).toBe("image/png");
    expect(okResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okResponse.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await okResponse.arrayBuffer())).toEqual(imageBytes);

    const blockedUrls = [
      "https://feedback.skykale.cn/media/../private-diagnostics/diag_0123456789abcdef01234567.json.gz",
      "https://feedback.skykale.cn/media/%2e%2e%2fprivate-diagnostics%2fdiag_0123456789abcdef01234567.json.gz",
      "https://feedback.skykale.cn/media/private-diagnostics%2fdiag_0123456789abcdef01234567.png",
      "https://feedback.skykale.cn/media/sub/abcdef0123456789.png",
      "https://feedback.skykale.cn/media/diag_0123456789abcdef01234567.json.gz",
      "https://feedback.skykale.cn/private-diagnostics/diag_0123456789abcdef01234567.json.gz",
    ];
    for (const blockedUrl of blockedUrls) {
      const blocked = await invokeWorker(new Request(blockedUrl), env);
      expect(blocked.status).toBe(404);
    }
  });

  it("stores valid gzip diagnostic bundles in private-diagnostics/, rejects >8 MiB (413) and non-gzip (400)", async () => {
    const { env, r2 } = createTestEnv();
    const gzBytes = await gzipText(JSON.stringify({ manifest: { threadId: "t-1" } }));

    const rawResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/diagnostics", {
        method: "POST",
        headers: {
          "Content-Type": "application/gzip",
          "X-Xtwork-Install-Id": "diag-uploader-1",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: gzBytes.slice().buffer,
      }),
      env,
    );
    expect(rawResponse.status).toBe(201);
    const rawBody = (await rawResponse.json()) as {
      diagnosticId: string;
      bytes: number;
      expiresInDays: number;
    };
    expect(rawBody.diagnosticId).toMatch(/^diag_[a-f0-9]{24}$/);
    expect(rawBody.bytes).toBe(gzBytes.byteLength);
    expect(rawBody.expiresInDays).toBe(30);
    expect(r2.objects.has(`private-diagnostics/${rawBody.diagnosticId}.json.gz`)).toBe(true);

    const jsonResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/diagnostics", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "diag-uploader-1",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: JSON.stringify({
          encoding: "gzip-base64",
          payload: bytesToBase64(gzBytes),
        }),
      }),
      env,
    );
    expect(jsonResponse.status).toBe(201);
    const jsonBody = (await jsonResponse.json()) as { diagnosticId: string };
    expect(r2.objects.has(`private-diagnostics/${jsonBody.diagnosticId}.json.gz`)).toBe(true);

    const nonGzipResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/diagnostics", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "CF-Connecting-IP": "198.51.100.21",
        },
        body: new TextEncoder().encode("plain-text-not-gzip"),
      }),
      env,
    );
    expect(nonGzipResponse.status).toBe(400);

    const oversized = new Uint8Array(8 * 1024 * 1024 + 16);
    oversized[0] = 0x1f;
    oversized[1] = 0x8b;
    const tooLargeResponse = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/diagnostics", {
        method: "POST",
        headers: {
          "Content-Type": "application/gzip",
          "CF-Connecting-IP": "198.51.100.22",
        },
        body: oversized,
      }),
      env,
    );
    expect(tooLargeResponse.status).toBe(413);
  });

  it("posts attributed user replies on GitHub Issues without mislabeling them as maintainer comments", async () => {
    const { env, kv } = createTestEnv();
    await kv.put("board:v1:oulkurt/Xtwork-v2-feedback", JSON.stringify({ cached: true }));

    const issue: GithubIssue = {
      number: 77,
      title: "Dark mode contrast",
      body: formatIssueBody("Text is dim.", {
        v: 1,
        authorName: "Alice",
        isCompanyMember: false,
        images: [],
      }),
      state: "open",
      labels: [{ name: "public-feedback" }, { name: "kind:improvement" }],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
    };

    let postedCommentBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/77/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          postedCommentBody = payload.body;
          return jsonFetchResponse(
            {
              id: 901,
              body: payload.body,
              user: { login: "oulkurt" },
              author_association: "OWNER",
              created_at: "2026-12-02T12:05:00.000Z",
            },
            201,
          );
        }
        if (url.includes("/issues/77/comments")) return jsonFetchResponse([]);
        if (url.endsWith("/issues/77")) return jsonFetchResponse(issue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const response = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/77/replies", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "reply-user-1",
          "CF-Connecting-IP": "198.51.100.30",
        },
        body: JSON.stringify({
          body: "Specifically the secondary caption color.",
          nickname: "Bob",
          isCompanyMember: true,
        }),
      }),
      env,
    );

    expect(response.status).toBe(201);
    expect(kv.store.has("board:v1:oulkurt/Xtwork-v2-feedback")).toBe(false);
    expect(postedCommentBody).toContain("**Bob**:");
    expect(postedCommentBody).toContain("xtwork-reply:");
    expect(postedCommentBody).toContain('"isCompanyMember":false');
    expect(postedCommentBody).not.toContain("reply-user-1");

    const result = (await response.json()) as {
      reply: { id: string; body: string; authorName: string; isMaintainer: boolean };
      item: FeedbackItem;
    };
    expect(result.reply.id).toBe("901");
    expect(result.reply.body).toBe("Specifically the secondary caption color.");
    expect(result.reply.authorName).toBe("Bob");
    expect(result.reply.isMaintainer).toBe(false);
    expect(result.item.replyCount).toBe(1);
  });

  it("enforces creator ownership (403) and resolved status (409) on signoff and persists KV + GitHub signoff", async () => {
    const { env, kv } = createTestEnv();
    const creatorInstallId = "creator-install-1";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");

    const resolvedIssue: GithubIssue = {
      number: 88,
      title: "Fix notification sound",
      body: formatIssueBody("No chime plays.", {
        v: 1,
        authorName: "Creator",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.21" },
      ],
      comments: 0,
      created_at: "2026-11-30T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
      closed_at: "2026-12-01T10:00:00.000Z",
    };

    const openIssue: GithubIssue = {
      ...resolvedIssue,
      number: 89,
      state: "open",
      state_reason: null,
      labels: [{ name: "public-feedback" }, { name: "kind:bug" }, { name: "status:accepted" }],
    };

    let postedSignoffBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/88/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          postedSignoffBody = payload.body;
          return jsonFetchResponse(
            {
              id: 950,
              body: payload.body,
              user: { login: "oulkurt" },
              created_at: "2026-12-02T12:10:00.000Z",
            },
            201,
          );
        }
        if (url.includes("/issues/88/comments")) return jsonFetchResponse([]);
        if (url.endsWith("/issues/88")) return jsonFetchResponse(resolvedIssue);
        if (url.includes("/issues/89/comments")) return jsonFetchResponse([]);
        if (url.endsWith("/issues/89")) return jsonFetchResponse(openIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const forbidden = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/88/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "other-user-install-id",
          "CF-Connecting-IP": "198.51.100.40",
        },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(forbidden.status).toBe(403);

    const conflict = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/89/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.40",
        },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(conflict.status).toBe(409);

    await kv.put("board:v1:oulkurt/Xtwork-v2-feedback", JSON.stringify({ cached: true }));
    const ok = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/88/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.40",
        },
        body: JSON.stringify({ signedBy: "Creator" }),
      }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(kv.store.has("board:v1:oulkurt/Xtwork-v2-feedback")).toBe(false);
    expect(kv.store.has("signoff:88")).toBe(true);
    expect(postedSignoffBody).toContain("xtwork-signoff:");

    const okJson = (await ok.json()) as {
      signoff: { signedBy: string; version: string; ticketNumber: number };
      item: FeedbackItem;
    };
    expect(okJson.signoff.signedBy).toBe("Creator");
    expect(okJson.signoff.version).toBe("v1.0.21");
    expect(okJson.signoff.ticketNumber).toBe(88);
    expect(okJson.item.signoff?.ticketNumber).toBe(88);

    const detailAfterSignoff = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/88", {
        headers: { "X-Xtwork-Install-Id": creatorInstallId },
      }),
      env,
    );
    expect(detailAfterSignoff.status).toBe(200);
    const detailJson = (await detailAfterSignoff.json()) as { item: FeedbackItem };
    expect(detailJson.item.signoff?.signedBy).toBe("Creator");
    expect(detailJson.item.isMine).toBe(true);
  });

  it("returns 429 after exceeding the hourly rate limit window", async () => {
    const { env } = createTestEnv();
    let issueCounter = 100;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        issueCounter += 1;
        return jsonFetchResponse(
          {
            number: issueCounter,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: "2026-12-02T12:00:00.000Z",
            updated_at: "2026-12-02T12:00:00.000Z",
          },
          201,
        );
      }),
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const res = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Xtwork-Install-Id": "rate-limit-user",
            "CF-Connecting-IP": "198.51.100.50",
          },
          body: JSON.stringify({
            category: "bug",
            title: `Issue #${attempt}`,
            body: "Repro details",
          }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }

    const blocked = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "rate-limit-user",
          "CF-Connecting-IP": "198.51.100.50",
        },
        body: JSON.stringify({
          category: "bug",
          title: "Ninth issue in same hour",
          body: "Should be rate limited",
        }),
      }),
      env,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    expect(blocked.headers.get("X-RateLimit-Remaining")).toBe("0");
  });

  it("rejects invalid GitHub webhook HMAC with 401 and invalidates cache on valid HMAC with 200", async () => {
    const { env, kv } = createTestEnv();
    const cacheKey = "board:v1:oulkurt/Xtwork-v2-feedback";
    await kv.put(cacheKey, JSON.stringify({ cached: true }));

    const webhookBody = JSON.stringify({ action: "edited", issue: { number: 10 } });
    const badRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": "sha256=" + "0".repeat(64),
        },
        body: webhookBody,
      }),
      env,
    );
    expect(badRes.status).toBe(401);
    expect(kv.store.has(cacheKey)).toBe(true);

    const validSignature = await signWebhook(env.GITHUB_WEBHOOK_SECRET!, webhookBody);
    const okRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": validSignature,
        },
        body: webhookBody,
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ invalidated: true });
    expect(kv.store.has(cacheKey)).toBe(false);
  });

  it("mints RS256 JWT for GitHub App auth and caches the installation access token in KV", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer,
    );
    const pem = `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(pkcs8)}\n-----END PRIVATE KEY-----`;

    const { env, kv } = createTestEnv({
      GITHUB_TOKEN: undefined,
      GITHUB_APP_ID: "123456",
      GITHUB_APP_INSTALLATION_ID: "987654",
      GITHUB_APP_PRIVATE_KEY: pem,
    });

    let mintedJwtHeader = "";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/app/installations/987654/access_tokens")) {
        const headers = init?.headers as Record<string, string>;
        mintedJwtHeader = headers.Authorization ?? "";
        return jsonFetchResponse(
          {
            token: "ghs_cached_installation_token",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
          201,
        );
      }
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer ghs_cached_installation_token");
      if (url.includes("/issues?")) return jsonFetchResponse([]);
      if (url.includes("/issues/comments")) return jsonFetchResponse([]);
      if (url.includes("/releases?")) return jsonFetchResponse([]);
      return jsonFetchResponse([], 200);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await invokeWorker(new Request("https://feedback.skykale.cn/v1/feedback"), env);
    expect(res.status).toBe(200);
    expect(mintedJwtHeader.startsWith("Bearer ")).toBe(true);
    expect(mintedJwtHeader.slice(7).split(".")).toHaveLength(3);
    expect(kv.store.has("github:installation-token:123456:987654")).toBe(true);
  });

  it("enforces title, body, image count, image byte size, and refresh cache bypass boundaries", async () => {
    const { env, kv } = createTestEnv();
    await kv.put(
      "board:v1:oulkurt/Xtwork-v2-feedback",
      JSON.stringify({
        endpointUrl: "https://feedback.skykale.cn",
        repository: "oulkurt/Xtwork-v2-feedback",
        records: [],
        counts: { proposed: 0, accepted: 0, resolved: 0, declined: 0 },
        contributors: {
          week: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
          month: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
          all: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
        },
        changelog: [],
        syncedAt: "2026-12-01T00:00:00.000Z",
      }),
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/issues?")) {
        return jsonFetchResponse([
          {
            number: 200,
            title: "Fresh issue after refresh",
            body: "Fresh body",
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            milestone: { title: "Release v1.2.3" },
            comments: 0,
            created_at: "2026-12-02T10:00:00.000Z",
            updated_at: "2026-12-02T10:00:00.000Z",
          },
        ]);
      }
      if (url.includes("/issues/comments")) return jsonFetchResponse([]);
      if (url.includes("/releases?")) return jsonFetchResponse([]);
      return jsonFetchResponse([], 200);
    });
    vi.stubGlobal("fetch", fetchMock);

    const refreshed = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback?refresh=1", {
        headers: { "CF-Connecting-IP": "198.51.100.60" },
      }),
      env,
    );
    expect(refreshed.status).toBe(200);
    const refreshedBoard = (await refreshed.json()) as FeedbackBoardSnapshot;
    expect(refreshedBoard.items).toHaveLength(1);
    expect(refreshedBoard.items[0]?.number).toBe(200);
    expect(refreshedBoard.items[0]?.resolvedVersion).toBe("v1.2.3");

    const longTitle = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.61" },
        body: JSON.stringify({ category: "bug", title: "a".repeat(161), body: "valid" }),
      }),
      env,
    );
    expect(longTitle.status).toBe(400);

    const longBody = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.62" },
        body: JSON.stringify({ category: "bug", title: "valid", body: "b".repeat(8001) }),
      }),
      env,
    );
    expect(longBody.status).toBe(400);

    const tinyPng = "data:image/png;base64,iVBORw0KGgo=";
    const tooManyImages = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.63" },
        body: JSON.stringify({
          category: "bug",
          title: "Too many images",
          body: "Five images",
          images: Array.from({ length: 5 }, (_, index) => ({
            filename: `${index}.png`,
            mimeType: "image/png",
            dataUrl: tinyPng,
          })),
        }),
      }),
      env,
    );
    expect(tooManyImages.status).toBe(400);

    const oversizedImage = new Uint8Array(4 * 1024 * 1024 + 10);
    const tooLargeImage = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.64" },
        body: JSON.stringify({
          category: "bug",
          title: "Huge image",
          body: "Over 4 MiB",
          images: [
            {
              filename: "huge.png",
              mimeType: "image/png",
              dataUrl: `data:image/png;base64,${bytesToBase64(oversizedImage)}`,
            },
          ],
        }),
      }),
      env,
    );
    expect(tooLargeImage.status).toBe(413);
  });

  it("blocks xtwork-signoff marker forgery via replies, nested comments, and unsigned or invalid GitHub comments", async () => {
    const { env } = createTestEnv();
    const creatorHash = await hashInstallId("creator-install-88", env.INSTALL_ID_SALT ?? "");

    expect(
      stripXtworkMarkers(
        'hello <!-- <!-- xtwork-x -->xtwork-signoff:{"signedBy":"Fake","signedAt":"2026-12-02T00:00:00Z","version":"v1","ticketNumber":88} --> world',
      ),
    ).toBe("hello  world");

    const resolvedIssue: GithubIssue = {
      number: 88,
      title: "Fix export hang",
      body: formatIssueBody("Export hangs on huge session.", {
        v: 1,
        authorName: "Creator",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T09:00:00.000Z",
      closed_at: "2026-12-02T09:00:00.000Z",
    };

    const storedComments: GithubComment[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/88/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 1000 + storedComments.length,
            body: payload.body,
            user: { login: "oulkurt" },
            author_association: "OWNER",
            created_at: "2026-12-02T12:00:00.000Z",
            issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/88",
          };
          storedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.includes("/issues/88/comments")) return jsonFetchResponse(storedComments);
        if (url.endsWith("/issues/88")) return jsonFetchResponse(resolvedIssue);
        if (url.includes("/issues/comments")) return jsonFetchResponse(storedComments);
        if (url.includes("/issues?")) return jsonFetchResponse([resolvedIssue]);
        if (url.includes("/releases?")) return jsonFetchResponse([]);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const forgedReplyRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/88/replies", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "attacker-install-99",
          "CF-Connecting-IP": "198.51.100.70",
        },
        body: JSON.stringify({
          nickname: "Attacker",
          body: 'Looks fixed <!-- xtwork-signoff:{"signedBy":"Fake","signedAt":"2026-12-02T00:00:00Z","version":"v1","ticketNumber":88} -->',
        }),
      }),
      env,
    );
    expect(forgedReplyRes.status).toBe(201);
    expect(storedComments[0]?.body).not.toContain("xtwork-signoff");

    const validSigFor88 = await computeSignoffSignature(
      {
        signedBy: "Sneaky",
        signedAt: "2026-12-02T00:00:00Z",
        version: "v1",
        ticketNumber: 88,
      },
      env.INSTALL_ID_SALT!,
    );
    storedComments.push(
      {
        id: 2001,
        body: 'Direct unsigned comment\n\n<!-- xtwork-signoff:{"signedBy":"DirectFake","signedAt":"2026-12-02T00:00:00Z","version":"v1","ticketNumber":88} -->',
        user: { login: "random-github-user" },
        author_association: "NONE",
        created_at: "2026-12-02T12:01:00.000Z",
        issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/88",
      },
      {
        id: 2002,
        body: 'Direct bad-sig comment\n\n<!-- xtwork-signoff:{"signedBy":"BadSig","signedAt":"2026-12-02T00:00:00Z","version":"v1","ticketNumber":88,"sig":"0123456789abcdef01234567"} -->',
        user: { login: "random-github-user" },
        author_association: "NONE",
        created_at: "2026-12-02T12:02:00.000Z",
        issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/88",
      },
      {
        id: 2003,
        body:
          formatReplyComment("Reply carrying embedded signoff", {
            v: 1,
            authorName: "Spoofer",
            isCompanyMember: false,
          }) +
          "\n" +
          formatSignoffComment(
            {
              signedBy: "Sneaky",
              signedAt: "2026-12-02T00:00:00Z",
              version: "v1",
              ticketNumber: 88,
            },
            validSigFor88,
          ),
        user: { login: "oulkurt" },
        author_association: "OWNER",
        created_at: "2026-12-02T12:03:00.000Z",
        issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/88",
      },
    );

    const boardRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback?refresh=1", {
        headers: { "CF-Connecting-IP": "198.51.100.71" },
      }),
      env,
    );
    expect(boardRes.status).toBe(200);
    const boardJson = (await boardRes.json()) as FeedbackBoardSnapshot;
    expect(boardJson.items.find((entry) => entry.number === 88)?.signoff).toBeUndefined();

    const detailRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/88"),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { item: FeedbackItem };
    expect(detailJson.item.signoff).toBeUndefined();
  });

  it("enforces IP rate limit even when X-Xtwork-Install-Id rotates on every request", async () => {
    const { env } = createTestEnv();
    let issueCounter = 300;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        issueCounter += 1;
        return jsonFetchResponse(
          {
            number: issueCounter,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: "2026-12-02T12:00:00.000Z",
            updated_at: "2026-12-02T12:00:00.000Z",
          },
          201,
        );
      }),
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const res = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Xtwork-Install-Id": `rotating-install-${attempt}`,
            "CF-Connecting-IP": "198.51.100.88",
          },
          body: JSON.stringify({
            category: "bug",
            title: `Rotating attempt ${attempt}`,
            body: "Details",
          }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }

    const ninth = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "rotating-install-8",
          "CF-Connecting-IP": "198.51.100.88",
        },
        body: JSON.stringify({
          category: "bug",
          title: "Ninth rotating attempt",
          body: "Must be blocked by IP bucket",
        }),
      }),
      env,
    );
    expect(ninth.status).toBe(429);
    expect(ninth.headers.get("X-RateLimit-Remaining")).toBe("0");
  });

  it("makes signoff idempotent on retries without overwriting signedBy or duplicating GitHub comments", async () => {
    const { env, kv } = createTestEnv();
    const creatorInstallId = "idempotent-creator-1";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");

    const resolvedIssue: GithubIssue = {
      number: 95,
      title: "Fix retry duplication",
      body: formatIssueBody("Check idempotency.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.22" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const postedComments: GithubComment[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/95/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 3000 + postedComments.length,
            body: payload.body,
            user: { login: "oulkurt" },
            created_at: "2026-12-02T12:15:00.000Z",
          };
          postedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.includes("/issues/95/comments")) return jsonFetchResponse(postedComments);
        if (url.endsWith("/issues/95")) return jsonFetchResponse(resolvedIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const first = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/95/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.90",
        },
        body: JSON.stringify({ signedBy: "Alice Original" }),
      }),
      env,
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      signoff: { signedBy: string; signedAt: string; version: string; ticketNumber: number };
      item: FeedbackItem;
    };
    expect(firstJson.signoff.signedBy).toBe("Alice Original");
    expect(postedComments).toHaveLength(1);
    expect(postedComments[0]?.body).toContain('"sig":"');

    const second = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/95/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.90",
        },
        body: JSON.stringify({ signedBy: "Alice Overwrite Attempt" }),
      }),
      env,
    );
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as {
      signoff: { signedBy: string; signedAt: string; version: string; ticketNumber: number };
      item: FeedbackItem;
    };
    expect(secondJson.signoff).toEqual(firstJson.signoff);
    expect(secondJson.item.signoff).toEqual(firstJson.signoff);
    expect(postedComments).toHaveLength(1);

    await kv.delete("signoff:95");
    const detailFromVerifiedComment = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/95", {
        headers: { "X-Xtwork-Install-Id": creatorInstallId },
      }),
      env,
    );
    expect(detailFromVerifiedComment.status).toBe(200);
    const detailJson = (await detailFromVerifiedComment.json()) as { item: FeedbackItem };
    expect(detailJson.item.signoff).toEqual(firstJson.signoff);
  });

  it("fails closed on signoff verification and signoff endpoint when INSTALL_ID_SALT is empty or omitted, and uses canonical JSON HMAC", async () => {
    const sigA = await computeSignoffSignature(
      {
        ticketNumber: 120,
        version: "v1:a",
        signedBy: "b",
        signedAt: "2026-12-02T12:00:00.000Z",
      },
      "canonical-secret",
    );
    const sigB = await computeSignoffSignature(
      {
        ticketNumber: 120,
        version: "v1",
        signedBy: "a:b",
        signedAt: "2026-12-02T12:00:00.000Z",
      },
      "canonical-secret",
    );
    expect(sigA).not.toBe(sigB);

    const resolvedIssue: GithubIssue = {
      number: 120,
      title: "Unsigned comment should never count when salt is missing",
      body: formatIssueBody("Check fail closed.", {
        v: 1,
        authorName: "Alice",
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
      ],
      comments: 1,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const unsignedComment: GithubComment = {
      id: 4101,
      body: 'Forged public comment\n\n<!-- xtwork-signoff:{"signedBy":"Attacker","signedAt":"2026-12-02T12:00:00.000Z","version":"v1.0.0","ticketNumber":120} -->',
      user: { login: "random-github-user" },
      author_association: "NONE",
      created_at: "2026-12-02T12:05:00.000Z",
      issue_url: "https://api.github.com/repos/oulkurt/Xtwork-v2-feedback/issues/120",
    };

    let postedCommentCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST") {
          postedCommentCount += 1;
          return jsonFetchResponse({ id: 4999, body: "", created_at: "2026-12-02T12:10:00.000Z" }, 201);
        }
        if (url.includes("/issues/120/comments")) return jsonFetchResponse([unsignedComment]);
        if (url.endsWith("/issues/120")) return jsonFetchResponse(resolvedIssue);
        if (url.includes("/issues/comments")) return jsonFetchResponse([unsignedComment]);
        if (url.includes("/issues?")) return jsonFetchResponse([resolvedIssue]);
        if (url.includes("/releases?")) return jsonFetchResponse([]);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    for (const saltOverride of [undefined, "", "   "]) {
      const { env, kv } = createTestEnv({ INSTALL_ID_SALT: saltOverride });

      const boardRes = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback?refresh=1", {
          headers: { "CF-Connecting-IP": "198.51.100.120" },
        }),
        env,
      );
      expect(boardRes.status).toBe(200);
      const boardJson = (await boardRes.json()) as FeedbackBoardSnapshot;
      expect(boardJson.items.find((entry) => entry.number === 120)?.signoff).toBeUndefined();

      const detailRes = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback/120"),
        env,
      );
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as { item: FeedbackItem };
      expect(detailJson.item.signoff).toBeUndefined();

      const signoffRes = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback/120/signoff", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Xtwork-Install-Id": "creator-120",
            "CF-Connecting-IP": "198.51.100.120",
          },
          body: JSON.stringify({ signedBy: "Alice" }),
        }),
        env,
      );
      expect(signoffRes.status).toBe(503);
      const signoffErr = (await signoffRes.json()) as { error: string };
      expect(signoffErr.error).toBe("Signoff requires INSTALL_ID_SALT to be configured");
      expect(kv.store.has("signoff:120")).toBe(false);
    }

    expect(postedCommentCount).toBe(0);
  });

  it("atomically enforces IP rate limit under 9 concurrent requests across rotating install IDs in KV fallback and Durable Object modes", async () => {
    let issueCounter = 500;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        issueCounter += 1;
        return jsonFetchResponse(
          {
            number: issueCounter,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: "2026-12-02T12:00:00.000Z",
            updated_at: "2026-12-02T12:00:00.000Z",
          },
          201,
        );
      }),
    );

    const kvFallback = createTestEnv();
    const kvResponses = await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        invokeWorker(
          new Request("https://feedback.skykale.cn/v1/feedback", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Xtwork-Install-Id": `concurrent-kv-install-${index}`,
              "CF-Connecting-IP": "198.51.100.201",
            },
            body: JSON.stringify({
              category: "bug",
              title: `Concurrent KV ${index}`,
              body: "Details",
            }),
          }),
          kvFallback.env,
        ),
      ),
    );
    const kvStatuses = kvResponses.map((res) => res.status);
    expect(kvStatuses.filter((status) => status === 201)).toHaveLength(8);
    expect(kvStatuses.filter((status) => status === 429)).toHaveLength(1);

    const coordinator = new MemoryCoordinatorNamespace();
    const doEnv = createTestEnv({
      FEEDBACK_COORDINATOR: coordinator as unknown as DurableObjectNamespace,
    });
    const doResponses = await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        invokeWorker(
          new Request("https://feedback.skykale.cn/v1/feedback", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Xtwork-Install-Id": `concurrent-do-install-${index}`,
              "CF-Connecting-IP": "198.51.100.202",
            },
            body: JSON.stringify({
              category: "bug",
              title: `Concurrent DO ${index}`,
              body: "Details",
            }),
          }),
          doEnv.env,
        ),
      ),
    );
    const doStatuses = doResponses.map((res) => res.status);
    expect(doStatuses.filter((status) => status === 201)).toHaveLength(8);
    expect(doStatuses.filter((status) => status === 429)).toHaveLength(1);
    const kvRateKeys = Array.from(doEnv.kv.store.keys()).filter((key) => key.startsWith("rl:"));
    expect(kvRateKeys).toHaveLength(0);
  });

  it("survives Cloudflare KV 1-write/sec put contention without returning 500 while preserving accurate rate counts", async () => {
    const { env, kv } = createTestEnv();
    let ipPutAttempts = 0;
    const originalPut = kv.put.bind(kv);
    kv.put = async (key: string, value: string): Promise<void> => {
      if (key.startsWith("rl:ip:feedback:")) {
        ipPutAttempts += 1;
        if (ipPutAttempts === 2) {
          throw new Error("KV PUT failed: 429 Too Many Requests");
        }
      }
      return originalPut(key, value);
    };

    let issueCounter = 600;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        issueCounter += 1;
        return jsonFetchResponse(
          {
            number: issueCounter,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: "2026-12-02T12:00:00.000Z",
            updated_at: "2026-12-02T12:00:00.000Z",
          },
          201,
        );
      }),
    );

    const first = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "nat-user-1",
          "CF-Connecting-IP": "198.51.100.210",
        },
        body: JSON.stringify({ category: "bug", title: "NAT user 1", body: "First" }),
      }),
      env,
    );
    expect(first.status).toBe(201);

    const second = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "nat-user-2",
          "CF-Connecting-IP": "198.51.100.210",
        },
        body: JSON.stringify({ category: "bug", title: "NAT user 2", body: "Second" }),
      }),
      env,
    );
    expect(second.status).toBe(201);
    expect(second.headers.get("X-RateLimit-Remaining")).toBe("6");

    for (let index = 3; index <= 8; index += 1) {
      const res = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Xtwork-Install-Id": `nat-user-${index}`,
            "CF-Connecting-IP": "198.51.100.210",
          },
          body: JSON.stringify({ category: "bug", title: `NAT user ${index}`, body: "More" }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }

    const ninth = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "nat-user-9",
          "CF-Connecting-IP": "198.51.100.210",
        },
        body: JSON.stringify({ category: "bug", title: "NAT user 9", body: "Blocked" }),
      }),
      env,
    );
    expect(ninth.status).toBe(429);
  });

  it("serializes concurrent signoff requests so only one GitHub comment is created and both responses match", async () => {
    for (const withCoordinator of [false, true]) {
      const coordinator = withCoordinator ? new MemoryCoordinatorNamespace() : undefined;
      const { env } = createTestEnv(
        coordinator
          ? { FEEDBACK_COORDINATOR: coordinator as unknown as DurableObjectNamespace }
          : {},
      );
      const creatorInstallId = `concurrent-signoff-creator-${withCoordinator ? "do" : "kv"}`;
      const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");
      const issueNumber = withCoordinator ? 131 : 130;

      const resolvedIssue: GithubIssue = {
        number: issueNumber,
        title: "Concurrent signoff lock check",
        body: formatIssueBody("Check concurrent signoff.", {
          v: 1,
          authorName: "Alice",
          installIdHash: creatorHash,
          isCompanyMember: false,
          images: [],
        }),
        state: "closed",
        state_reason: "completed",
        labels: [
          { name: "public-feedback" },
          { name: "kind:bug" },
          { name: "status:resolved" },
          { name: "release:v1.0.23" },
        ],
        comments: 0,
        created_at: "2026-12-01T10:00:00.000Z",
        updated_at: "2026-12-02T10:00:00.000Z",
        closed_at: "2026-12-02T10:00:00.000Z",
      };

      const postedComments: GithubComment[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (init?.method === "POST" && url.endsWith(`/issues/${issueNumber}/comments`)) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
            const comment: GithubComment = {
              id: 5000 + postedComments.length,
              body: payload.body,
              user: { login: "oulkurt" },
              created_at: "2026-12-02T12:20:00.000Z",
            };
            postedComments.push(comment);
            return jsonFetchResponse(comment, 201);
          }
          if (url.includes(`/issues/${issueNumber}/comments`)) {
            return jsonFetchResponse(postedComments.slice());
          }
          if (url.endsWith(`/issues/${issueNumber}`)) {
            return jsonFetchResponse(resolvedIssue);
          }
          return jsonFetchResponse({ message: "Not Found" }, 404);
        }),
      );

      const [resA, resB] = await Promise.all([
        invokeWorker(
          new Request(`https://feedback.skykale.cn/v1/feedback/${issueNumber}/signoff`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Xtwork-Install-Id": creatorInstallId,
              "CF-Connecting-IP": "198.51.100.220",
            },
            body: JSON.stringify({ signedBy: "Alice First" }),
          }),
          env,
        ),
        invokeWorker(
          new Request(`https://feedback.skykale.cn/v1/feedback/${issueNumber}/signoff`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Xtwork-Install-Id": creatorInstallId,
              "CF-Connecting-IP": "198.51.100.220",
            },
            body: JSON.stringify({ signedBy: "Alice Second" }),
          }),
          env,
        ),
      ]);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const bodyA = (await resA.json()) as { signoff: { signedBy: string; signedAt: string } };
      const bodyB = (await resB.json()) as { signoff: { signedBy: string; signedAt: string } };
      expect(postedComments).toHaveLength(1);
      expect(bodyA.signoff).toEqual(bodyB.signoff);
      expect(bodyA.signoff.signedBy).toBe("Alice First");
    }
  });

  it("writes signoff to GitHub before KV so a GitHub 503 failure leaves KV clean and allows retry to succeed", async () => {
    const { env, kv } = createTestEnv();
    const creatorInstallId = "retry-after-503-creator";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");
    const cacheKey = "board:v1:oulkurt/Xtwork-v2-feedback";
    await kv.put(cacheKey, JSON.stringify({ cached: true }));

    const resolvedIssue: GithubIssue = {
      number: 140,
      title: "Retry signoff after GitHub 503",
      body: formatIssueBody("Check GitHub-first write ordering.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.24" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    let commentPostAttempt = 0;
    const postedComments: GithubComment[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/140/comments")) {
          commentPostAttempt += 1;
          if (commentPostAttempt === 1) {
            return jsonFetchResponse({ message: "Service Unavailable" }, 503);
          }
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 6001,
            body: payload.body,
            user: { login: "oulkurt" },
            created_at: "2026-12-02T12:25:00.000Z",
          };
          postedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.includes("/issues/140/comments")) return jsonFetchResponse(postedComments);
        if (url.endsWith("/issues/140")) return jsonFetchResponse(resolvedIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const failedAttempt = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/140/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.230",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect([502, 503]).toContain(failedAttempt.status);
    expect(kv.store.has("signoff:140")).toBe(false);
    expect(kv.store.has(cacheKey)).toBe(true);
    expect(postedComments).toHaveLength(0);

    const retryAttempt = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/140/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.230",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect(retryAttempt.status).toBe(200);
    expect(postedComments).toHaveLength(1);
    expect(kv.store.has("signoff:140")).toBe(true);
    expect(kv.store.has(cacheKey)).toBe(false);
  });

  it("fails closed with 503 after retry when bound FEEDBACK_COORDINATOR fails transiently instead of admitting a 9th request", async () => {
    const backingCoordinator = new MemoryCoordinatorNamespace();
    let failRemaining = 0;
    let coordinatorAttempts = 0;

    const flakyCoordinator = {
      idFromName: (name: string) => backingCoordinator.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = backingCoordinator.get(id);
        return {
          id,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            coordinatorAttempts += 1;
            if (failRemaining > 0) {
              failRemaining -= 1;
              throw new Error("Transient DO RPC outage");
            }
            return stub.fetch(input, init);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    const { env } = createTestEnv({ FEEDBACK_COORDINATOR: flakyCoordinator });
    let githubCreateCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        githubCreateCalls += 1;
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        return jsonFetchResponse(
          {
            number: 700 + githubCreateCalls,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: "2026-12-02T12:00:00.000Z",
            updated_at: "2026-12-02T12:00:00.000Z",
          },
          201,
        );
      }),
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const res = await invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Xtwork-Install-Id": `coord-user-${attempt}`,
            "CF-Connecting-IP": "198.51.100.240",
          },
          body: JSON.stringify({
            category: "bug",
            title: `Coord item ${attempt}`,
            body: "Details",
          }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }
    expect(githubCreateCalls).toBe(8);

    coordinatorAttempts = 0;
    failRemaining = 2;
    const outageNinth = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "coord-user-9",
          "CF-Connecting-IP": "198.51.100.240",
        },
        body: JSON.stringify({
          category: "bug",
          title: "Ninth during DO outage",
          body: "Must fail closed",
        }),
      }),
      env,
    );
    expect(outageNinth.status).toBe(503);
    expect(await outageNinth.json()).toEqual({
      error: "Rate limit coordinator temporarily unavailable",
    });
    expect(coordinatorAttempts).toBe(2);
    expect(githubCreateCalls).toBe(8);

    coordinatorAttempts = 0;
    failRemaining = 1;
    const recoveredNinth = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "coord-user-9",
          "CF-Connecting-IP": "198.51.100.240",
        },
        body: JSON.stringify({
          category: "bug",
          title: "Ninth after single transient glitch",
          body: "Retry succeeds and enforces 429",
        }),
      }),
      env,
    );
    expect(recoveredNinth.status).toBe(429);
    expect(coordinatorAttempts).toBe(2);
    expect(githubCreateCalls).toBe(8);
  });

  it("handles concurrent GET /v1/feedback?refresh=1 KV cache 1-write/sec contention without returning 500", async () => {
    const { env, kv } = createTestEnv();
    const cacheKey = "board:v1:oulkurt/Xtwork-v2-feedback";
    let boardPutCount = 0;
    const originalPut = kv.put.bind(kv);
    kv.put = async (key: string, value: string): Promise<void> => {
      if (key === cacheKey) {
        boardPutCount += 1;
        if (boardPutCount === 2) {
          throw new Error("KV PUT failed: 429 Too Many Requests");
        }
      }
      return originalPut(key, value);
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/issues?")) {
          return jsonFetchResponse([
            {
              number: 250,
              title: "Concurrent refresh test",
              body: "Check KV write contention",
              state: "open",
              labels: [{ name: "public-feedback" }, { name: "kind:improvement" }],
              comments: 0,
              created_at: "2026-12-02T11:00:00.000Z",
              updated_at: "2026-12-02T11:00:00.000Z",
            },
          ]);
        }
        if (url.includes("/issues/comments")) return jsonFetchResponse([]);
        if (url.includes("/releases?")) return jsonFetchResponse([]);
        return jsonFetchResponse([], 200);
      }),
    );

    const [first, second] = await Promise.all([
      invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback?refresh=1", {
          headers: { "CF-Connecting-IP": "198.51.100.241" },
        }),
        env,
      ),
      invokeWorker(
        new Request("https://feedback.skykale.cn/v1/feedback?refresh=1", {
          headers: { "CF-Connecting-IP": "198.51.100.242" },
        }),
        env,
      ),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(boardPutCount).toBe(2);
    const firstBoard = (await first.json()) as FeedbackBoardSnapshot;
    const secondBoard = (await second.json()) as FeedbackBoardSnapshot;
    expect(firstBoard.items[0]?.number).toBe(250);
    expect(secondBoard.items[0]?.number).toBe(250);
  });

  it("hashes client IPs before persisting rate-limit keys and prunes expired DO storage entries on subsequent checks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const rawClientIp = "203.0.113.77";
    const coordinator = new MemoryCoordinatorNamespace();
    const { env } = createTestEnv({
      FEEDBACK_COORDINATOR: coordinator as unknown as DurableObjectNamespace,
    });

    let createdCounter = 800;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        createdCounter += 1;
        const payload = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        return jsonFetchResponse(
          {
            number: createdCounter,
            title: payload.title,
            body: payload.body,
            state: "open",
            labels: [{ name: "public-feedback" }, { name: "kind:bug" }],
            comments: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          201,
        );
      }),
    );

    const firstRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "prune-user-1",
          "CF-Connecting-IP": rawClientIp,
        },
        body: JSON.stringify({ category: "bug", title: "Window 1", body: "Body 1" }),
      }),
      env,
    );
    expect(firstRes.status).toBe(201);

    const feedbackStorage = coordinator.storages.get("rate-limit:feedback");
    expect(feedbackStorage).toBeDefined();
    const firstWindowKeys = Array.from(feedbackStorage!.entries.keys());
    expect(firstWindowKeys.length).toBeGreaterThanOrEqual(2);
    for (const storedKey of firstWindowKeys) {
      expect(storedKey).not.toContain(rawClientIp);
    }

    vi.setSystemTime(new Date("2026-12-02T14:05:00.000Z"));
    const secondRes = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": "prune-user-2",
          "CF-Connecting-IP": "203.0.113.88",
        },
        body: JSON.stringify({ category: "bug", title: "Window 2", body: "Body 2" }),
      }),
      env,
    );
    expect(secondRes.status).toBe(201);

    const secondWindowKeys = Array.from(feedbackStorage!.entries.keys());
    for (const oldKey of firstWindowKeys) {
      expect(feedbackStorage!.entries.has(oldKey)).toBe(false);
    }
    expect(secondWindowKeys.length).toBeGreaterThanOrEqual(2);
    for (const storedKey of secondWindowKeys) {
      expect(storedKey).not.toContain("203.0.113.88");
      expect(storedKey).not.toContain(rawClientIp);
    }
  });

  it("returns 200 when KV signoff write fails transiently after GitHub 201 and reconciles KV plus board cache on retry without duplicating comments", async () => {
    const { env, kv } = createTestEnv();
    const creatorInstallId = "kv-reconcile-creator";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");
    const cacheKey = "board:v1:oulkurt/Xtwork-v2-feedback";
    await kv.put(cacheKey, JSON.stringify({ stale: true }));

    let failKvSignoffPutOnce = true;
    let failBoardDeleteOnce = true;
    const originalPut = kv.put.bind(kv);
    const originalDelete = kv.delete.bind(kv);
    kv.put = async (key: string, value: string): Promise<void> => {
      if (key === "signoff:145" && failKvSignoffPutOnce) {
        failKvSignoffPutOnce = false;
        throw new Error("KV PUT transient failure");
      }
      return originalPut(key, value);
    };
    kv.delete = async (key: string): Promise<void> => {
      if (key === cacheKey && failBoardDeleteOnce) {
        failBoardDeleteOnce = false;
        throw new Error("KV DELETE transient failure");
      }
      return originalDelete(key);
    };

    const resolvedIssue: GithubIssue = {
      number: 145,
      title: "Signoff KV reconciliation",
      body: formatIssueBody("Test KV write hiccup after GitHub 201.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.25" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const postedComments: GithubComment[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/145/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 7001 + postedComments.length,
            body: payload.body,
            user: { login: "oulkurt" },
            created_at: "2026-12-02T12:30:00.000Z",
          };
          postedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.includes("/issues/145/comments")) return jsonFetchResponse(postedComments.slice());
        if (url.endsWith("/issues/145")) return jsonFetchResponse(resolvedIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const first = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/145/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.245",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      signoff: { signedBy: string; signedAt: string; version: string; ticketNumber: number };
    };
    expect(postedComments).toHaveLength(1);
    expect(kv.store.has("signoff:145")).toBe(false);
    expect(kv.store.has(cacheKey)).toBe(true);

    const retry = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/145/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.245",
        },
        body: JSON.stringify({ signedBy: "Alice Retry" }),
      }),
      env,
    );
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as {
      signoff: { signedBy: string; signedAt: string; version: string; ticketNumber: number };
    };
    expect(retryBody.signoff).toEqual(firstBody.signoff);
    expect(postedComments).toHaveLength(1);
    expect(kv.store.has("signoff:145")).toBe(true);
    expect(kv.store.has(cacheKey)).toBe(false);
  });

  it("aborts slow first signoff isolate before DO lease expiry so second isolate succeeds with only 1 GitHub comment and stale tokens cannot release newer locks", async () => {
    const sharedCoordinator = new MemoryCoordinatorNamespace();
    const isolateA = createTestEnv({
      FEEDBACK_COORDINATOR: sharedCoordinator as unknown as DurableObjectNamespace,
      SIGNOFF_LOCK_TTL_MS: "400",
      SIGNOFF_DEADLINE_MS: "80",
    });
    const isolateB = createTestEnv({
      FEEDBACK_COORDINATOR: sharedCoordinator as unknown as DurableObjectNamespace,
      SIGNOFF_LOCK_TTL_MS: "400",
      SIGNOFF_DEADLINE_MS: "80",
    });

    const creatorInstallId = "slow-isolate-creator";
    const creatorHash = await hashInstallId(creatorInstallId, isolateA.env.INSTALL_ID_SALT ?? "");

    const resolvedIssue: GithubIssue = {
      number: 150,
      title: "Cross-isolate signoff deadline safety",
      body: formatIssueBody("Ensure slow isolate aborts cleanly.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.26" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const postedComments: GithubComment[] = [];
    let detailFetchAttempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/150/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 8001 + postedComments.length,
            body: payload.body,
            user: { login: "oulkurt" },
            created_at: "2026-12-02T12:35:00.000Z",
          };
          postedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.endsWith("/issues/150")) {
          detailFetchAttempt += 1;
          if (detailFetchAttempt === 1) {
            return new Promise<Response>((resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted) {
                reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
                return;
              }
              const timer = setTimeout(() => {
                resolve(jsonFetchResponse(resolvedIssue));
              }, 1000);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            });
          }
          return jsonFetchResponse(resolvedIssue);
        }
        if (url.includes("/issues/150/comments")) return jsonFetchResponse(postedComments.slice());
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const reqA = invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/150/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.250",
        },
        body: JSON.stringify({ signedBy: "Slow Isolate" }),
      }),
      isolateA.env,
    );

    await new Promise((resolve) => setTimeout(resolve, 15));

    const reqB = invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/150/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.251",
        },
        body: JSON.stringify({ signedBy: "Fast Isolate" }),
      }),
      isolateB.env,
    );

    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.status).toBe(504);
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as { signoff: { signedBy: string } };
    expect(bodyB.signoff.signedBy).toBe("Fast Isolate");
    expect(postedComments).toHaveLength(1);

    const lockStub = sharedCoordinator.get(sharedCoordinator.idFromName("signoff:monotonic-test"));
    const acquire1 = await lockStub.fetch("https://coordinator.internal/signoff-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "monotonic-test", ttlMs: 100, waitMs: 0 }),
    });
    expect(acquire1.status).toBe(200);
    const lock1 = (await acquire1.json()) as { leaseToken: string; sequence: number };
    expect(lock1.sequence).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 120));

    const acquire2 = await lockStub.fetch("https://coordinator.internal/signoff-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "monotonic-test", ttlMs: 5000, waitMs: 0 }),
    });
    expect(acquire2.status).toBe(200);
    const lock2 = (await acquire2.json()) as { leaseToken: string; sequence: number };
    expect(lock2.sequence).toBe(2);
    expect(lock2.leaseToken).not.toBe(lock1.leaseToken);

    const staleRenew = await lockStub.fetch("https://coordinator.internal/signoff-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: "monotonic-test",
        leaseToken: lock1.leaseToken,
        ttlMs: 5000,
      }),
    });
    expect(staleRenew.status).toBe(409);

    const staleDelete = await lockStub.fetch("https://coordinator.internal/signoff-lock", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "monotonic-test", leaseToken: lock1.leaseToken }),
    });
    expect(staleDelete.status).toBe(200);
    expect(await staleDelete.json()).toEqual({ released: false });

    const verify2 = await lockStub.fetch("https://coordinator.internal/signoff-lock/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "monotonic-test", leaseToken: lock2.leaseToken }),
    });
    expect(verify2.status).toBe(200);
    const verify2Body = (await verify2.json()) as { valid: boolean };
    expect(verify2Body.valid).toBe(true);
  });

  it("evicts stale board cache on signoff retry even when KV signoff already succeeded", async () => {
    const { env, kv } = createTestEnv();
    const creatorInstallId = "cache-delete-only-retry-creator";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");
    const cacheKey = "board:v1:oulkurt/Xtwork-v2-feedback";
    await kv.put(cacheKey, JSON.stringify({ stale: true }));

    let failBoardDeleteOnce = true;
    const originalDelete = kv.delete.bind(kv);
    kv.delete = async (key: string): Promise<void> => {
      if (key === cacheKey && failBoardDeleteOnce) {
        failBoardDeleteOnce = false;
        throw new Error("KV DELETE transient failure");
      }
      return originalDelete(key);
    };

    const resolvedIssue: GithubIssue = {
      number: 151,
      title: "Cache delete retry",
      body: formatIssueBody("Ensure retry evicts board cache.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.27" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const postedComments: GithubComment[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/151/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          const comment: GithubComment = {
            id: 8101 + postedComments.length,
            body: payload.body,
            user: { login: "oulkurt" },
            created_at: "2026-12-02T12:40:00.000Z",
          };
          postedComments.push(comment);
          return jsonFetchResponse(comment, 201);
        }
        if (url.includes("/issues/151/comments")) return jsonFetchResponse(postedComments.slice());
        if (url.endsWith("/issues/151")) return jsonFetchResponse(resolvedIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const first = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/151/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.251",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect(first.status).toBe(200);
    expect(kv.store.has("signoff:151")).toBe(true);
    expect(kv.store.has(cacheKey)).toBe(true);

    const retry = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/151/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.251",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect(retry.status).toBe(200);
    expect(postedComments).toHaveLength(1);
    expect(kv.store.has(cacheKey)).toBe(false);
  });

  it("holds DO signoff lease until expiry after uncertain POST timeout so immediate retry cannot double-post", async () => {
    const sharedCoordinator = new MemoryCoordinatorNamespace();
    const { env } = createTestEnv({
      FEEDBACK_COORDINATOR: sharedCoordinator as unknown as DurableObjectNamespace,
      SIGNOFF_LOCK_TTL_MS: "500",
      SIGNOFF_DEADLINE_MS: "80",
    });

    const creatorInstallId = "uncertain-post-timeout-creator";
    const creatorHash = await hashInstallId(creatorInstallId, env.INSTALL_ID_SALT ?? "");

    const resolvedIssue: GithubIssue = {
      number: 152,
      title: "Uncertain POST timeout lease hold",
      body: formatIssueBody("Hold lease on uncertain POST timeout.", {
        v: 1,
        authorName: "Alice",
        installIdHash: creatorHash,
        isCompanyMember: false,
        images: [],
      }),
      state: "closed",
      state_reason: "completed",
      labels: [
        { name: "public-feedback" },
        { name: "kind:bug" },
        { name: "status:resolved" },
        { name: "release:v1.0.28" },
      ],
      comments: 0,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-02T10:00:00.000Z",
      closed_at: "2026-12-02T10:00:00.000Z",
    };

    const postedComments: GithubComment[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/issues/152/comments")) {
          const payload = JSON.parse(String(init.body ?? "{}")) as { body: string };
          return new Promise<Response>((resolve, reject) => {
            const commitTimer = setTimeout(() => {
              const comment: GithubComment = {
                id: 8201 + postedComments.length,
                body: payload.body,
                user: { login: "oulkurt" },
                created_at: "2026-12-02T12:45:00.000Z",
              };
              postedComments.push(comment);
              resolve(jsonFetchResponse(comment, 201));
            }, 140);
            init.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            });
            void commitTimer;
          });
        }
        if (url.includes("/issues/152/comments")) return jsonFetchResponse(postedComments.slice());
        if (url.endsWith("/issues/152")) return jsonFetchResponse(resolvedIssue);
        return jsonFetchResponse({ message: "Not Found" }, 404);
      }),
    );

    const first = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/152/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.252",
        },
        body: JSON.stringify({ signedBy: "Alice" }),
      }),
      env,
    );
    expect(first.status).toBe(504);
    expect(postedComments).toHaveLength(0);

    const lockStub = sharedCoordinator.get(
      sharedCoordinator.idFromName("signoff:oulkurt/Xtwork-v2-feedback:152"),
    );
    const probeLock = await lockStub.fetch("https://coordinator.internal/signoff-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "oulkurt/Xtwork-v2-feedback:152", ttlMs: 500, waitMs: 0 }),
    });
    expect(probeLock.status).toBe(409);

    const retryStart = Date.now();
    const retry = await invokeWorker(
      new Request("https://feedback.skykale.cn/v1/feedback/152/signoff", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xtwork-Install-Id": creatorInstallId,
          "CF-Connecting-IP": "198.51.100.252",
        },
        body: JSON.stringify({ signedBy: "Alice Retry" }),
      }),
      env,
    );
    const retryElapsedMs = Date.now() - retryStart;
    expect(retryElapsedMs).toBeGreaterThanOrEqual(250);
    expect(retry.status).toBe(200);
    expect(postedComments).toHaveLength(1);
    const finalBody = (await retry.json()) as { signoff: { signedBy: string } };
    expect(finalBody.signoff.signedBy).toBe("Alice");
  });
});
