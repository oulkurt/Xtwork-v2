import { describe, expect, it } from "vite-plus/test";
import { redactJsonValue, redactSensitiveText } from "./feedbackRedactor.ts";

describe("feedbackRedactor", () => {
  it("redacts API keys, GitHub tokens, Bearer tokens, headers, query params, env vars, and PEM keys", () => {
    const sample = [
      "openai=sk-proj-AbCdEfGhIjKlMnOpQrSt1234",
      "anthropic=sk-ant-1234567890abcdefXYZ",
      "deepseek=sk-deepseek1234567890",
      "gh1=ghp_1234567890abcdefghij123456",
      "gh2=gho_abcdefghijklmnopqrst123456",
      "gh3=github_pat_11AABBCCDD001122334455_abcdef",
      "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      "Authorization: Basic dXNlcjpwYXNz",
      "Set-Cookie: sid=supersecretcookie123; HttpOnly",
      "x-api-key: raw-key-header-9999",
      "x-auth-token=raw-auth-token-8888",
      "https://example.com/api?access_token=tok_secret_999&api_key=abc12345&ok=1",
      '{"apiKey": "my-secret-json-key", "password": "hunter2-password"}',
      "XTWORK_FEEDBACK_TOKEN=xt_secret_value_123",
      "XTWORK_SIGNING_SECRET=\"quoted-secret-456\"",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const result = redactSensitiveText(sample);

    expect(result.redactedCount).toBeGreaterThanOrEqual(16);
    expect(result.text).not.toContain("sk-proj-AbCdEfGhIjKlMnOpQrSt1234");
    expect(result.text).not.toContain("sk-ant-1234567890abcdefXYZ");
    expect(result.text).not.toContain("sk-deepseek1234567890");
    expect(result.text).not.toContain("ghp_1234567890abcdefghij123456");
    expect(result.text).not.toContain("gho_abcdefghijklmnopqrst123456");
    expect(result.text).not.toContain("github_pat_11AABBCCDD001122334455_abcdef");
    expect(result.text).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(result.text).not.toContain("dXNlcjpwYXNz");
    expect(result.text).not.toContain("supersecretcookie123");
    expect(result.text).not.toContain("raw-key-header-9999");
    expect(result.text).not.toContain("raw-auth-token-8888");
    expect(result.text).not.toContain("tok_secret_999");
    expect(result.text).not.toContain("abc12345");
    expect(result.text).not.toContain("my-secret-json-key");
    expect(result.text).not.toContain("hunter2-password");
    expect(result.text).not.toContain("xt_secret_value_123");
    expect(result.text).not.toContain("quoted-secret-456");
    expect(result.text).not.toContain("MIIEowIBAAKCAQEAtest");
    expect(result.text).toContain("&ok=1");
    expect(result.text).not.toContain("HttpOnly");
    expect(result.text).toContain("Set-Cookie: [REDACTED]");
  });

  it("redacts full multi-cookie header values and preserves valid JSON when secret strings contain escaped quotes", () => {
    const cookieLine = "Cookie: a=1; session_id=supersecret999; theme=dark";
    const setCookieLine = "Set-Cookie: sid=abc; HttpOnly; Secure";
    const cookieResult = redactSensitiveText(`${cookieLine}\n${setCookieLine}`);
    expect(cookieResult.text).toBe("Cookie: [REDACTED]\nSet-Cookie: [REDACTED]");
    expect(cookieResult.text).not.toContain("supersecret999");
    expect(cookieResult.text).not.toContain("theme=dark");
    expect(cookieResult.text).not.toContain("HttpOnly");
    expect(cookieResult.text).not.toContain("Secure");

    const jsonWithEscapedQuotes = '{"apiKey":"abc\\"def\\"ghi","ok":true}';
    const jsonResult = redactSensitiveText(jsonWithEscapedQuotes);
    const parsed = JSON.parse(jsonResult.text) as { apiKey: string; ok: boolean };
    expect(parsed).toEqual({ apiKey: "[REDACTED]", ok: true });
    expect(jsonResult.text).not.toContain("def");
    expect(jsonResult.text).not.toContain("ghi");

    const embeddedCookieJson = '{"msg":"Cookie: a=1; session_id=supersecret999; theme=dark","ok":true}';
    const embeddedResult = redactSensitiveText(embeddedCookieJson);
    const parsedEmbedded = JSON.parse(embeddedResult.text) as { msg: string; ok: boolean };
    expect(parsedEmbedded).toEqual({ msg: "Cookie: [REDACTED]", ok: true });
  });

  it("redacts inline quoted Cookie tails completely and preserves valid JSON for escaped-quote Cookies and mixed embedded JSON logs", () => {
    const inlineQuotedCookie = 'req Cookie: a="1"; b=secret123; c=tail999';
    const inlineResult = redactSensitiveText(inlineQuotedCookie);
    expect(inlineResult.text).toBe("req Cookie: [REDACTED]");
    expect(inlineResult.text).not.toContain("secret123");
    expect(inlineResult.text).not.toContain("tail999");

    const jsonQuotedCookie = '{"msg":"Cookie: a=\\"1\\"; b=secret123","ok":true}';
    const jsonResult = redactSensitiveText(jsonQuotedCookie);
    const parsedJson = JSON.parse(jsonResult.text) as { msg: string; ok: boolean };
    expect(parsedJson).toEqual({ msg: "Cookie: [REDACTED]", ok: true });
    expect(jsonResult.text).not.toContain("secret123");

    const mixedLog = 'LOG payload={"msg":"Set-Cookie: sid=\\"abc\\"; secret=xyz999","ok":true}';
    const mixedResult = redactSensitiveText(mixedLog);
    expect(mixedResult.text.startsWith("LOG payload=")).toBe(true);
    expect(mixedResult.text).not.toContain("xyz999");
    const parsedMixed = JSON.parse(mixedResult.text.slice("LOG payload=".length)) as {
      msg: string;
      ok: boolean;
    };
    expect(parsedMixed).toEqual({ msg: "Set-Cookie: [REDACTED]", ok: true });
  });

  it("redacts macOS, Linux, and Windows home directory user paths to ~", () => {
    const sample = [
      "mac=/Users/alice/.xtwork/config.json",
      "linux=/home/bob/workspace/app.ts",
      "win=C:\\Users\\charlie\\Documents\\project",
      'jsonWin={"cwd":"C:\\\\Users\\\\diana\\\\repo"}',
    ].join("\n");

    const result = redactSensitiveText(sample);

    expect(result.redactedCount).toBe(4);
    expect(result.text).toContain("mac=~/.xtwork/config.json");
    expect(result.text).toContain("linux=~/workspace/app.ts");
    expect(result.text).toContain("win=~\\Documents\\project");
    expect(result.text).toContain('jsonWin={"cwd":"~\\\\repo"}');
    expect(result.text).not.toContain("alice");
    expect(result.text).not.toContain("bob");
    expect(result.text).not.toContain("charlie");
    expect(result.text).not.toContain("diana");
  });

  it("recursively redacts JSON secret keys, custom redactKeys, and nested string secrets", () => {
    const input = {
      title: "Error in /Users/mizu/project",
      config: {
        apiKey: "plain-key",
        refreshToken: "rt-value",
        customSecretHeader: "should-be-redacted",
        nestedList: ["Bearer abcdefghijklmnop", { password: "pw", safe: "ok" }],
      },
    };

    const result = redactJsonValue(input, {
      redactKeys: new Set(["customSecretHeader"]),
    });

    expect(result.value).toEqual({
      title: "Error in ~/project",
      config: {
        apiKey: "[REDACTED]",
        refreshToken: "[REDACTED]",
        customSecretHeader: "[REDACTED]",
        nestedList: ["Bearer [REDACTED]", { password: "[REDACTED]", safe: "ok" }],
      },
    });
    expect(result.redactedCount).toBe(6);
  });

  it("omits message text/content/prompt/markdown when includeConversationText is false while preserving metadata", () => {
    const input = {
      thread: {
        threadId: "thread-1",
        title: "Keep title for /Users/mizu/app",
      },
      messages: [
        {
          messageId: "msg-1",
          role: "user",
          text: "hello world",
          markdown: "# hi",
        },
        {
          messageId: "msg-2",
          role: "assistant",
          content: [
            { type: "text", text: "first " },
            { type: "text", text: "second" },
          ],
        },
      ],
      runs: [
        {
          runId: "run-1",
          status: "failed",
          payload: {
            prompt: "fix my bug",
            error: "Failed with sk-1234567890abcdef",
          },
        },
      ],
    };

    const result = redactJsonValue(input, { includeConversationText: false });

    expect(result.value).toEqual({
      thread: {
        threadId: "thread-1",
        title: "Keep title for ~/app",
      },
      messages: [
        {
          messageId: "msg-1",
          role: "user",
          text: "[conversation-text-omitted: 11 chars]",
          markdown: "[conversation-text-omitted: 4 chars]",
        },
        {
          messageId: "msg-2",
          role: "assistant",
          content: "[conversation-text-omitted: 12 chars]",
        },
      ],
      runs: [
        {
          runId: "run-1",
          status: "failed",
          payload: {
            prompt: "[conversation-text-omitted: 10 chars]",
            error: "Failed with [REDACTED]",
          },
        },
      ],
    });
    expect(result.redactedCount).toBe(2);
  });

  it("reserializes duplicate-key JSON, preserves multi-line prefixed JSON, and redacts JSON property names", () => {
    const duplicateKeyJson = '{"cookie":"secret_old","cookie":"[REDACTED]"}';
    const duplicateResult = redactSensitiveText(duplicateKeyJson);
    expect(duplicateResult.text).not.toContain("secret_old");
    expect(JSON.parse(duplicateResult.text)).toEqual({ cookie: "[REDACTED]" });

    const multilinePrefixed =
      'LOG payload={\n  "msg": "Cookie: a=\\"1\\"; b=secret123",\n  "ok": true\n}';
    const multilineResult = redactSensitiveText(multilinePrefixed);
    expect(multilineResult.text.startsWith("LOG payload=")).toBe(true);
    expect(multilineResult.text).not.toContain("secret123");
    const parsedMultiline = JSON.parse(multilineResult.text.slice("LOG payload=".length)) as {
      msg: string;
      ok: boolean;
    };
    expect(parsedMultiline).toEqual({ msg: "Cookie: [REDACTED]", ok: true });

    const keyWithHomePathText = '{"/Users/alice/notes.md": "hello"}';
    const keyTextResult = redactSensitiveText(keyWithHomePathText);
    expect(keyTextResult.text).not.toContain("/Users/alice");
    expect(JSON.parse(keyTextResult.text)).toEqual({ "~/notes.md": "hello" });

    const keyObjectResult = redactJsonValue({ "/Users/alice/notes.md": "hello" });
    expect(keyObjectResult.value).toEqual({ "~/notes.md": "hello" });
    expect(keyObjectResult.redactedCount).toBe(1);
  });

  it("redacts valid JSONL logs beyond 64 lines without falling back to plain text", () => {
    const lines: string[] = [];
    for (let i = 0; i < 70; i += 1) {
      lines.push(JSON.stringify({ line: i, status: "ok" }));
    }
    lines.push('{"msg":"Cookie: a=\\"1\\"; b=tail_secret_71","ok":true}');
    lines.push('{"cookie":"dup_secret_72","cookie":"[REDACTED]"}');

    const result = redactSensitiveText(lines.join("\n"));
    const outLines = result.text.split("\n");
    expect(outLines).toHaveLength(72);
    expect(result.text).not.toContain("tail_secret_71");
    expect(result.text).not.toContain("dup_secret_72");
    expect(JSON.parse(outLines[70] ?? "")).toEqual({ msg: "Cookie: [REDACTED]", ok: true });
    expect(JSON.parse(outLines[71] ?? "")).toEqual({ cookie: "[REDACTED]" });
  });
});
