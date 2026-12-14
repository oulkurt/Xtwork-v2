// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_MCP_LIST_TIMEOUT_SEC,
  DEFAULT_MCP_REMOTE_STARTUP_TIMEOUT_SEC,
  DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC,
  DEFAULT_MCP_TOOL_TIMEOUT_SEC,
  EXTERNAL_MCP_TOOL_PREFIX,
  KEEP_MCP_SECRET_SENTINEL,
  LOCAL_MCP_IMPORT_SOURCES,
  MAX_MCP_STARTUP_TIMEOUT_SEC,
  MAX_MCP_TOOL_TIMEOUT_SEC,
  MCP_MARKETPLACE_REGISTRY_URL,
  MCP_OAUTH_REFRESH_BUFFER_SEC,
  MCP_PERSISTED_STORE_VERSION,
  MCP_REDACTED_PLACEHOLDER,
  MIN_MCP_TIMEOUT_SEC,
  buildExternalMcpToolName,
  buildServerInputFromMarketplace,
  buildUniqueProjectedToolNames,
  clampStartupTimeoutSec,
  clampToolTimeoutSec,
  exportMcpServersJson,
  formatArgsString,
  formatKeyValueLines,
  isExternalMcpToolName,
  isSensitiveMcpKey,
  isValidMcpServerId,
  normalizeMarketplaceRegistry,
  normalizeMcpServerId,
  normalizePersistedMcpStore,
  parseArgsString,
  parseExternalMcpToolName,
  parseKeyValueLines,
  parseMcpServersJson,
  redactMcpServerConfig,
  sanitizeMcpToolName,
  validateAndNormalizeServerInput,
} from "./xtworkMcp.ts";
import type { XtworkMcpMarketplaceItem, XtworkMcpServerConfig } from "./xtworkMcp.ts";

describe("xtworkMcp constants", () => {
  it("defines stable protocol constants", () => {
    expect(EXTERNAL_MCP_TOOL_PREFIX).toBe("extmcp__");
    expect(KEEP_MCP_SECRET_SENTINEL).toBe("__XTWORK_MCP_KEEP_SECRET__");
    expect(MCP_REDACTED_PLACEHOLDER).toBe("<REDACTED>");
    expect(MCP_PERSISTED_STORE_VERSION).toBe(1);
    expect(DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC).toBe(60);
    expect(DEFAULT_MCP_REMOTE_STARTUP_TIMEOUT_SEC).toBe(30);
    expect(DEFAULT_MCP_LIST_TIMEOUT_SEC).toBe(120);
    expect(DEFAULT_MCP_TOOL_TIMEOUT_SEC).toBe(120);
    expect(MIN_MCP_TIMEOUT_SEC).toBe(5);
    expect(MAX_MCP_STARTUP_TIMEOUT_SEC).toBe(86_400);
    expect(MAX_MCP_TOOL_TIMEOUT_SEC).toBe(600);
    expect(MCP_OAUTH_REFRESH_BUFFER_SEC).toBe(300);
    expect(MCP_MARKETPLACE_REGISTRY_URL).toBe("https://ravitemer.github.io/mcp-registry/registry.json");
    expect(LOCAL_MCP_IMPORT_SOURCES).toEqual(["alma", "claude-code", "cursor"]);
  });
});

describe("normalizeMcpServerId and isValidMcpServerId", () => {
  it("normalizes names into dns-style ids", () => {
    expect(normalizeMcpServerId("My Cool Server")).toBe("my-cool-server");
    expect(normalizeMcpServerId("GitHub MCP!")).toBe("github-mcp");
    expect(normalizeMcpServerId("  __weird__  ")).toBe("weird");
    expect(normalizeMcpServerId("already-valid-1")).toBe("already-valid-1");
    expect(normalizeMcpServerId("一二三")).toBe("");
  });

  it("validates ids strictly", () => {
    expect(isValidMcpServerId("github")).toBe(true);
    expect(isValidMcpServerId("a")).toBe(true);
    expect(isValidMcpServerId("my-server-2")).toBe(true);
    expect(isValidMcpServerId("My-Server")).toBe(false);
    expect(isValidMcpServerId("-leading")).toBe(false);
    expect(isValidMcpServerId("trailing-")).toBe(false);
    expect(isValidMcpServerId("double--dash")).toBe(true);
    expect(isValidMcpServerId("")).toBe(false);
    expect(isValidMcpServerId("x".repeat(64))).toBe(false);
  });
});

describe("sanitizeMcpToolName", () => {
  it("replaces invalid characters and collapses underscores", () => {
    expect(sanitizeMcpToolName("read_file")).toBe("read_file");
    expect(sanitizeMcpToolName("list issues")).toBe("list_issues");
    expect(sanitizeMcpToolName("get++thing")).toBe("get_thing");
    expect(sanitizeMcpToolName("__padded__")).toBe("padded");
    expect(sanitizeMcpToolName("keep-dashes-9")).toBe("keep-dashes-9");
    expect(sanitizeMcpToolName("!!!")).toBe("unnamed_tool");
    expect(sanitizeMcpToolName("")).toBe("unnamed_tool");
  });
});

describe("external MCP tool names", () => {
  it("builds, detects, and parses projected tool names", () => {
    const built = buildExternalMcpToolName("github", "list issues");
    expect(built).toBe("extmcp__github__list_issues");
    expect(isExternalMcpToolName(built)).toBe(true);
    expect(isExternalMcpToolName("t3_local_tool")).toBe(false);
    expect(parseExternalMcpToolName(built)).toEqual({ serverId: "github", toolName: "list_issues" });
  });

  it("rejects malformed projected names", () => {
    expect(parseExternalMcpToolName("t3_local_tool")).toBeNull();
    expect(parseExternalMcpToolName("extmcp__")).toBeNull();
    expect(parseExternalMcpToolName("extmcp__github")).toBeNull();
    expect(parseExternalMcpToolName("extmcp____tool")).toBeNull();
    expect(parseExternalMcpToolName("extmcp__BadId__tool")).toBeNull();
  });

  it("parses tool names that contain additional separators", () => {
    expect(parseExternalMcpToolName("extmcp__github__ns__tool")).toEqual({
      serverId: "github",
      toolName: "ns__tool",
    });
  });

  it("does not misclassify a plugin tool with a single double-underscore as external", () => {
    expect(isExternalMcpToolName("extmcp__ping")).toBe(false);
    expect(parseExternalMcpToolName("extmcp__ping")).toBeNull();
    expect(isExternalMcpToolName("extmcp__demo__ping")).toBe(true);
    expect(isExternalMcpToolName("extmcp__")).toBe(false);
    expect(isExternalMcpToolName("extmcp__BadId__tool")).toBe(false);
  });
});

describe("buildUniqueProjectedToolNames", () => {
  it("assigns deterministic suffixes on collisions", () => {
    const names = buildUniqueProjectedToolNames("srv", [
      { name: "read file" },
      { name: "read_file" },
      { name: "other" },
      { name: "read file" },
    ]);
    expect(names).toEqual([
      "extmcp__srv__read_file",
      "extmcp__srv__read_file_3",
      "extmcp__srv__other",
      "extmcp__srv__read_file_2",
    ]);
  });

  it("never swaps projected names when the server reorders its tools", () => {
    const forward = buildUniqueProjectedToolNames("srv", [
      { name: "read file" },
      { name: "read_file" },
      { name: "other" },
      { name: "read file" },
    ]);
    const reversed = buildUniqueProjectedToolNames("srv", [
      { name: "read file" },
      { name: "other" },
      { name: "read_file" },
      { name: "read file" },
    ]);
    expect(forward[1]).toBe("extmcp__srv__read_file_3");
    expect(reversed[2]).toBe("extmcp__srv__read_file_3");
    expect(reversed[0]).toBe("extmcp__srv__read_file");
    expect(reversed[3]).toBe("extmcp__srv__read_file_2");
    const a = buildUniqueProjectedToolNames("srv", [{ name: "zeta" }, { name: "zeta_" }, { name: "zeta" }]);
    const b = buildUniqueProjectedToolNames("srv", [{ name: "zeta" }, { name: "zeta" }, { name: "zeta_" }]);
    expect(new Set(a)).toEqual(new Set(b));
  });

  it("skips suffixes that collide with real tool names", () => {
    const names = buildUniqueProjectedToolNames("srv", [
      { name: "a" },
      { name: "a_2" },
      { name: "a" },
    ]);
    expect(names).toEqual(["extmcp__srv__a", "extmcp__srv__a_2", "extmcp__srv__a_3"]);
  });

  it("returns empty output for empty input", () => {
    expect(buildUniqueProjectedToolNames("srv", [])).toEqual([]);
  });
});

describe("isSensitiveMcpKey", () => {
  it("detects sensitive keys case-insensitively", () => {
    expect(isSensitiveMcpKey("Authorization")).toBe(true);
    expect(isSensitiveMcpKey("authorization")).toBe(true);
    expect(isSensitiveMcpKey("proxy-authorization")).toBe(true);
    expect(isSensitiveMcpKey("X-API-Key")).toBe(true);
    expect(isSensitiveMcpKey("apikey")).toBe(true);
    expect(isSensitiveMcpKey("GITHUB_TOKEN")).toBe(true);
    expect(isSensitiveMcpKey("client_secret")).toBe(true);
    expect(isSensitiveMcpKey("DB_PASSWORD")).toBe(true);
    expect(isSensitiveMcpKey("passwd")).toBe(true);
    expect(isSensitiveMcpKey("aws_access_key_id")).toBe(true);
    expect(isSensitiveMcpKey("PRIVATE_KEY")).toBe(true);
    expect(isSensitiveMcpKey("my-credential-file")).toBe(true);
    expect(isSensitiveMcpKey("session_cookie")).toBe(true);
  });

  it("leaves non-sensitive keys alone", () => {
    expect(isSensitiveMcpKey("PATH")).toBe(false);
    expect(isSensitiveMcpKey("HOME")).toBe(false);
    expect(isSensitiveMcpKey("NODE_ENV")).toBe(false);
    expect(isSensitiveMcpKey("tokenizer")).toBe(false);
    expect(isSensitiveMcpKey("Monkey")).toBe(false);
    expect(isSensitiveMcpKey("X-Custom-Header")).toBe(false);
  });
});

describe("redactMcpServerConfig", () => {
  const baseConfig: XtworkMcpServerConfig = {
    id: "srv",
    name: "Srv",
    enabled: true,
    transport: {
      type: "stdio",
      command: "npx",
      args: ["-y", "pkg"],
      env: { NODE_ENV: "test", GITHUB_TOKEN: "leak-me" },
      secretEnvKeys: ["GITHUB_TOKEN"],
    },
    startupTimeoutSec: 60,
    toolTimeoutSec: 120,
    disabledTools: [],
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("strips secret values from stdio env while keeping key names", () => {
    const redacted = redactMcpServerConfig(baseConfig);
    expect(redacted.transport.type).toBe("stdio");
    if (redacted.transport.type !== "stdio") return;
    expect(redacted.transport.env).toEqual({ NODE_ENV: "test" });
    expect(redacted.transport.secretEnvKeys).toEqual(["GITHUB_TOKEN"]);
    expect(redacted.id).toBe("srv");
  });

  it("redacts sensitive-looking values even when undeclared", () => {
    const sloppy: XtworkMcpServerConfig = {
      ...baseConfig,
      transport: {
        type: "stdio",
        command: "npx",
        args: [],
        env: { NODE_ENV: "test", api_key: "accidental" },
        secretEnvKeys: [],
      },
    };
    const redacted = redactMcpServerConfig(sloppy);
    if (redacted.transport.type !== "stdio") return;
    expect(redacted.transport.env).toEqual({ NODE_ENV: "test" });
    expect(redacted.transport.secretEnvKeys).toEqual(["api_key"]);
  });

  it("strips secret headers for remote servers", () => {
    const remote: XtworkMcpServerConfig = {
      ...baseConfig,
      transport: {
        type: "remote",
        url: "https://example.com/mcp",
        transport: "streamable-http",
        headers: { "X-Tenant": "acme", Authorization: "Bearer abc" },
        secretHeaderKeys: ["Authorization"],
        requiresOAuth: false,
      },
    };
    const redacted = redactMcpServerConfig(remote);
    if (redacted.transport.type !== "remote") return;
    expect(redacted.transport.headers).toEqual({ "X-Tenant": "acme" });
    expect(redacted.transport.secretHeaderKeys).toEqual(["Authorization"]);
  });

  it("redacts sensitive cli flag values in stdio args", () => {
    const withArgs: XtworkMcpServerConfig = {
      ...baseConfig,
      transport: {
        type: "stdio",
        command: "npx",
        args: [
          "serve",
          "--api-key=sk-live",
          "--token",
          "tok-live",
          "--region",
          "us",
          "--token",
          "${XTWORK_ARG_SECRET_TOKEN}",
          "--verbose",
        ],
        env: {},
        secretEnvKeys: ["XTWORK_ARG_SECRET_TOKEN"],
      },
    };
    const redacted = redactMcpServerConfig(withArgs);
    if (redacted.transport.type !== "stdio") return;
    expect(redacted.transport.args).toEqual([
      "serve",
      "--api-key=<REDACTED>",
      "--token",
      "<REDACTED>",
      "--region",
      "us",
      "--token",
      "${XTWORK_ARG_SECRET_TOKEN}",
      "--verbose",
    ]);
  });

  it("redacts bare arg tokens that exactly match a stored env secret", () => {
    const bareLeak: XtworkMcpServerConfig = {
      ...baseConfig,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["run", "sk-duplicated", "--other", "sk-duplicated"],
        env: { MCP_API_KEY: "sk-duplicated" },
        secretEnvKeys: ["MCP_API_KEY"],
      },
    };
    const redacted = redactMcpServerConfig(bareLeak);
    if (redacted.transport.type !== "stdio") return;
    expect(redacted.transport.args).toEqual(["run", "<REDACTED>", "--other", "<REDACTED>"]);
  });
});

describe("parseArgsString", () => {
  it("splits on whitespace", () => {
    expect(parseArgsString("-y pkg --flag")).toEqual(["-y", "pkg", "--flag"]);
    expect(parseArgsString("")).toEqual([]);
    expect(parseArgsString("   ")).toEqual([]);
  });

  it("respects single and double quotes", () => {
    expect(parseArgsString(`'hello world' "foo bar"`)).toEqual(["hello world", "foo bar"]);
    expect(parseArgsString(`--name='a b c'`)).toEqual(["--name=a b c"]);
    expect(parseArgsString(`''`)).toEqual([""]);
  });

  it("handles backslash escapes", () => {
    expect(parseArgsString("a\\ b")).toEqual(["a b"]);
    expect(parseArgsString(`"a\\"b"`)).toEqual(['a"b']);
    expect(parseArgsString(`'a\\'b'`)).toEqual(["a\\b"]);
  });

  it("treats unterminated quotes leniently", () => {
    expect(parseArgsString(`'abc`)).toEqual(["abc"]);
    expect(parseArgsString(`"abc def`)).toEqual(["abc def"]);
  });

  it("preserves Windows drive paths and UNC paths unquoted and quoted", () => {
    expect(parseArgsString("C:\\Users\\Me\\Docs --root=D:\\work\\repo")).toEqual([
      "C:\\Users\\Me\\Docs",
      "--root=D:\\work\\repo",
    ]);
    expect(parseArgsString("\\\\server\\share\\docs")).toEqual(["\\\\server\\share\\docs"]);
    expect(parseArgsString('"C:\\Users\\Me\\My Docs" "\\\\server\\share\\My Docs"')).toEqual([
      "C:\\Users\\Me\\My Docs",
      "\\\\server\\share\\My Docs",
    ]);
    expect(parseArgsString('"C:\\Users\\Me\\My Docs\\\\"')).toEqual(["C:\\Users\\Me\\My Docs\\"]);
    const roundTrip = ["C:\\Users\\Me\\Docs", "\\\\server\\share\\My Docs"];
    expect(parseArgsString(formatArgsString(roundTrip))).toEqual(roundTrip);
  });
});

describe("formatArgsString", () => {
  it("round-trips simple args", () => {
    expect(formatArgsString(["-y", "pkg", "--flag"])).toBe("-y pkg --flag");
    expect(parseArgsString(formatArgsString(["-y", "pkg"]))).toEqual(["-y", "pkg"]);
  });

  it("quotes args with spaces and round-trips them", () => {
    const args = ["hello world", "it's", "", "plain"];
    expect(parseArgsString(formatArgsString(args))).toEqual(args);
  });
});

describe("parseKeyValueLines", () => {
  it("parses entries and skips blanks and comments", () => {
    const result = parseKeyValueLines("A=1\n\n# comment\nB=two=2\n", "=");
    expect(result).toEqual({
      ok: true,
      entries: [
        { key: "A", value: "1" },
        { key: "B", value: "two=2" },
      ],
    });
  });

  it("supports the colon separator", () => {
    const result = parseKeyValueLines("X-Tenant: acme", ":");
    expect(result).toEqual({ ok: true, entries: [{ key: "X-Tenant", value: "acme" }] });
  });

  it("reports the failing line for missing separators", () => {
    const result = parseKeyValueLines("A=1\nbroken line", "=");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.line).toBe(2);
    expect(result.error).toContain("Line 2");
  });

  it("reports empty keys", () => {
    const result = parseKeyValueLines("=value", "=");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.line).toBe(1);
  });
});

describe("formatKeyValueLines", () => {
  it("formats entries with the chosen separator", () => {
    expect(formatKeyValueLines({ A: "1", B: "2" })).toBe("A=1\nB=2");
    expect(formatKeyValueLines({ A: "1" }, ":")).toBe("A:1");
    expect(formatKeyValueLines({})).toBe("");
  });
});

describe("timeout clamps", () => {
  it("clamps startup timeouts into range", () => {
    expect(clampStartupTimeoutSec(60)).toBe(60);
    expect(clampStartupTimeoutSec(0)).toBe(MIN_MCP_TIMEOUT_SEC);
    expect(clampStartupTimeoutSec(999999)).toBe(MAX_MCP_STARTUP_TIMEOUT_SEC);
    expect(clampStartupTimeoutSec(4)).toBe(MIN_MCP_TIMEOUT_SEC);
    expect(clampStartupTimeoutSec(60.6)).toBe(61);
    expect(clampStartupTimeoutSec(Number.NaN)).toBe(DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC);
  });

  it("clamps tool timeouts into range", () => {
    expect(clampToolTimeoutSec(120)).toBe(120);
    expect(clampToolTimeoutSec(1)).toBe(MIN_MCP_TIMEOUT_SEC);
    expect(clampToolTimeoutSec(99999)).toBe(MAX_MCP_TOOL_TIMEOUT_SEC);
    expect(clampToolTimeoutSec(Number.POSITIVE_INFINITY)).toBe(DEFAULT_MCP_TOOL_TIMEOUT_SEC);
  });
});

describe("validateAndNormalizeServerInput", () => {
  const nowIso = "2026-06-01T12:00:00.000Z";

  it("creates a stdio config with derived id and defaults", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "My Server",
        transport: { type: "stdio", command: "npx", args: ["-y", "pkg"], env: { DEBUG: "1" } },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toEqual({
      id: "my-server",
      name: "My Server",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "pkg"],
        env: { DEBUG: "1" },
        secretEnvKeys: [],
      },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: nowIso,
      updatedAt: nowIso,
    });
    expect(result.envSecrets).toEqual({});
    expect(result.retainedEnvSecretKeys).toEqual([]);
  });

  it("splits sensitive env values into secrets", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "secrets",
        transport: {
          type: "stdio",
          command: "npx",
          args: [],
          env: { DEBUG: "1", GITHUB_TOKEN: "ghp_x", apiKey: "ak" },
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.env).toEqual({ DEBUG: "1" });
    expect(result.config.transport.secretEnvKeys).toEqual(["GITHUB_TOKEN", "apiKey"]);
    expect(result.envSecrets).toEqual({ GITHUB_TOKEN: "ghp_x", apiKey: "ak" });
  });

  it("validates remote configs with transport inference and oauth flag", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "remote",
        transport: {
          type: "remote",
          url: "https://mcp.example.com/sse",
          headers: { "X-Tenant": "acme", Authorization: "Bearer x" },
          requiresOAuth: true,
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "remote") throw new Error("expected remote");
    expect(result.config.transport.transport).toBe("streamable-http");
    expect(result.config.transport.headers).toEqual({ "X-Tenant": "acme" });
    expect(result.config.transport.secretHeaderKeys).toEqual(["Authorization"]);
    expect(result.config.transport.requiresOAuth).toBe(true);
    expect(result.config.startupTimeoutSec).toBe(30);
    expect(result.headerSecrets).toEqual({ Authorization: "Bearer x" });
  });

  it("rejects invalid inputs with clear errors", () => {
    expect(validateAndNormalizeServerInput(null, { nowIso })).toEqual({
      ok: false,
      error: "Server input must be an object",
    });
    expect(validateAndNormalizeServerInput({ transport: { type: "stdio", command: "x" } }, { nowIso })).toEqual({
      ok: false,
      error: "Server name is required",
    });
    const noCommand = validateAndNormalizeServerInput(
      { name: "x", transport: { type: "stdio", command: "  " } },
      { nowIso },
    );
    expect(noCommand.ok).toBe(false);
    const badUrl = validateAndNormalizeServerInput(
      { name: "x", transport: { type: "remote", url: "ftp://nope" } },
      { nowIso },
    );
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) {
      expect(badUrl.error).toContain("valid http or https URL");
    }
    const badId = validateAndNormalizeServerInput(
      { name: "x", id: "Bad Id", transport: { type: "stdio", command: "npx" } },
      { nowIso },
    );
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error).toContain('Invalid server id "Bad Id"');
    }
    const badTransport = validateAndNormalizeServerInput(
      { name: "x", transport: { type: "websocket", url: "https://x" } },
      { nowIso },
    );
    expect(badTransport.ok).toBe(false);
  });

  it("clamps explicit timeouts and dedupes disabledTools", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "timeouts",
        transport: { type: "stdio", command: "npx" },
        startupTimeoutSec: 2,
        toolTimeoutSec: 9999,
        disabledTools: ["a", "b", "a", "", "c"],
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.startupTimeoutSec).toBe(MIN_MCP_TIMEOUT_SEC);
    expect(result.config.toolTimeoutSec).toBe(MAX_MCP_TOOL_TIMEOUT_SEC);
    expect(result.config.disabledTools).toEqual(["a", "b", "c"]);
  });

  it("honors the snake_case startup timeout alias", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "alias",
        transport: { type: "stdio", command: "npx" },
        startup_timeout_sec: 45,
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.startupTimeoutSec).toBe(45);
  });

  it("retains existing secrets via the sentinel during update", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "up",
        transport: { type: "stdio", command: "npx", env: { GITHUB_TOKEN: "ghp_old", DEBUG: "1" } },
      },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    const updated = validateAndNormalizeServerInput(
      {
        name: "up",
        transport: {
          type: "stdio",
          command: "npx",
          env: { GITHUB_TOKEN: KEEP_MCP_SECRET_SENTINEL, DEBUG: "2" },
        },
      },
      { existing: created.config, nowIso: "2026-06-02T00:00:00.000Z" },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    if (updated.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(updated.config.transport.env).toEqual({ DEBUG: "2" });
    expect(updated.config.transport.secretEnvKeys).toEqual(["GITHUB_TOKEN"]);
    expect(updated.retainedEnvSecretKeys).toEqual(["GITHUB_TOKEN"]);
    expect(updated.envSecrets).toEqual({});
    expect(updated.config.installedAt).toBe(nowIso);
    expect(updated.config.updatedAt).toBe("2026-06-02T00:00:00.000Z");
  });

  it("drops sentinel entries for secrets that do not exist yet", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "fresh",
        transport: { type: "stdio", command: "npx", env: { GITHUB_TOKEN: KEEP_MCP_SECRET_SENTINEL } },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.secretEnvKeys).toEqual([]);
    expect(result.envSecrets).toEqual({});
    expect(result.retainedEnvSecretKeys).toEqual([]);
  });

  it("clears the description on explicit empty string and retains it when omitted", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "described",
        description: "My notes",
        transport: { type: "stdio", command: "npx" },
      },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    expect(created.config.description).toBe("My notes");

    const retained = validateAndNormalizeServerInput(
      { name: "described" },
      { existing: created.config, nowIso },
    );
    expect(retained.ok).toBe(true);
    if (!retained.ok) return;
    expect(retained.config.description).toBe("My notes");

    const cleared = validateAndNormalizeServerInput(
      { name: "described", description: "" },
      { existing: created.config, nowIso },
    );
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.config.description).toBeUndefined();
    expect("description" in cleared.config).toBe(false);
  });

  it("retains non-secret values through the sentinel on update", () => {
    const created = validateAndNormalizeServerInput(
      { name: "keep", transport: { type: "stdio", command: "npx", env: { REGION: "us" } } },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    const updated = validateAndNormalizeServerInput(
      {
        name: "keep",
        transport: { type: "stdio", command: "npx", env: { REGION: KEEP_MCP_SECRET_SENTINEL } },
      },
      { existing: created.config, nowIso },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    if (updated.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(updated.config.transport.env).toEqual({ REGION: "us" });
  });

  it("parses string args into tokens", () => {
    const result = validateAndNormalizeServerInput(
      { name: "strargs", transport: { type: "stdio", command: "npx", args: "-y 'some pkg'" } },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.args).toEqual(["-y", "some pkg"]);
  });

  it("treats explicitly declared secretEnvKeys as secret even when names are not sensitive", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "declared",
        transport: {
          type: "stdio",
          command: "npx",
          env: { DATABASE_URL: "postgres://user:pw@db", DEBUG: "1" },
          secretEnvKeys: ["DATABASE_URL"],
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.env).toEqual({ DEBUG: "1" });
    expect(result.config.transport.secretEnvKeys).toContain("DATABASE_URL");
    expect(result.envSecrets).toEqual({ DATABASE_URL: "postgres://user:pw@db" });
  });

  it("treats explicitly declared secretHeaderKeys as secret even when names are not sensitive", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "declared-remote",
        transport: {
          type: "remote",
          url: "https://example.com/mcp",
          headers: { "X-Tenant-Auth": "tenant-secret", "X-Plain": "yes" },
          secretHeaderKeys: ["X-Tenant-Auth"],
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "remote") throw new Error("expected remote");
    expect(result.config.transport.headers).toEqual({ "X-Plain": "yes" });
    expect(result.config.transport.secretHeaderKeys).toContain("X-Tenant-Auth");
    expect(result.headerSecrets).toEqual({ "X-Tenant-Auth": "tenant-secret" });
  });

  it("retains stored secrets when a redacted export is reimported over the same server", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "reimport",
        transport: { type: "stdio", command: "npx", env: { GITHUB_TOKEN: "ghp_real", DEBUG: "1" } },
      },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    const updated = validateAndNormalizeServerInput(
      {
        name: "reimport",
        transport: {
          type: "stdio",
          command: "npx",
          env: { GITHUB_TOKEN: MCP_REDACTED_PLACEHOLDER, DEBUG: "2" },
        },
      },
      { existing: created.config, nowIso },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.retainedEnvSecretKeys).toEqual(["GITHUB_TOKEN"]);
    expect(updated.envSecrets).toEqual({});
    expect(JSON.stringify(updated.envSecrets)).not.toContain("<REDACTED>");
  });

  it("never stores the redacted placeholder as a real secret on fresh create", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "fresh-redacted",
        transport: { type: "stdio", command: "npx", env: { GITHUB_TOKEN: MCP_REDACTED_PLACEHOLDER } },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.envSecrets).toEqual({});
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.secretEnvKeys).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("ghp");
  });

  it("extracts sensitive url query params and userinfo passwords into url param secrets", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "url-secrets",
        transport: {
          type: "remote",
          url: "https://user:s3cret@example.com/mcp?api_key=abc123&plain=x",
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "remote") throw new Error("expected remote");
    expect(result.config.transport.url).not.toContain("s3cret");
    expect(result.config.transport.url).not.toContain("abc123");
    expect(result.urlParamSecrets).toEqual({ url_password: "s3cret", api_key: "abc123" });
    expect(result.config.transport.secretParamKeys).toContain("api_key");
    expect(result.config.transport.secretParamKeys).toContain("url_password");
    const redacted = redactMcpServerConfig(result.config);
    expect(JSON.stringify(redacted)).not.toContain("s3cret");
    expect(JSON.stringify(redacted)).not.toContain("abc123");
  });

  it("splits explicit secretParams into urlParamSecrets and retains them through placeholders", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "urlparams",
        transport: {
          type: "remote",
          url: "https://h.example.com/mcp?token=${token}",
          secretParams: { token: "tok-live" },
          secretParamKeys: ["token"],
        },
      },
      { nowIso },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.urlParamSecrets).toEqual({ token: "tok-live" });
    if (created.config.transport.type !== "remote") throw new Error("expected remote");
    expect(created.config.transport.secretParamKeys).toContain("token");

    const updated = validateAndNormalizeServerInput(
      {
        name: "urlparams",
        transport: {
          type: "remote",
          url: "https://h.example.com/mcp?token=${token}",
          secretParams: { token: KEEP_MCP_SECRET_SENTINEL },
        },
      },
      { existing: created.config, nowIso },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.retainedUrlParamSecretKeys).toEqual(["token"]);
    expect(updated.urlParamSecrets).toEqual({});

    const redactedUpdate = validateAndNormalizeServerInput(
      {
        name: "urlparams",
        transport: {
          type: "remote",
          url: "https://h.example.com/mcp?token=${token}",
          secretParams: { token: MCP_REDACTED_PLACEHOLDER },
        },
      },
      { existing: created.config, nowIso },
    );
    expect(redactedUpdate.ok).toBe(true);
    if (!redactedUpdate.ok) return;
    expect(redactedUpdate.retainedUrlParamSecretKeys).toEqual(["token"]);
    expect(JSON.stringify(redactedUpdate.urlParamSecrets)).not.toContain("<REDACTED>");
  });

  it("round-trips placeholder urls through validation without re-extracting secrets", () => {
    const first = validateAndNormalizeServerInput(
      {
        name: "roundtrip",
        transport: { type: "remote", url: "https://h.example.com/mcp?api_key=${api_key}" },
      },
      { nowIso },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.urlParamSecrets).toEqual({});
    if (first.config.transport.type !== "remote") throw new Error("expected remote");
    expect(first.config.transport.secretParamKeys).toContain("api_key");
  });

  it("keeps replacing values secret when the key was previously declared secret", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "declared-replace",
        transport: {
          type: "stdio",
          command: "npx",
          env: { DATABASE_URL: "postgres://first" },
          secretEnvKeys: ["DATABASE_URL"],
        },
      },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    const updated = validateAndNormalizeServerInput(
      {
        name: "declared-replace",
        transport: {
          type: "stdio",
          command: "npx",
          env: { DATABASE_URL: "postgres://rotated" },
        },
      },
      { existing: created.config, nowIso },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    if (updated.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(updated.config.transport.env).toEqual({});
    expect(updated.envSecrets).toEqual({ DATABASE_URL: "postgres://rotated" });
    expect(updated.config.transport.secretEnvKeys).toContain("DATABASE_URL");
  });

  it("keeps replacing header values secret when the key was previously declared secret", () => {
    const created = validateAndNormalizeServerInput(
      {
        name: "declared-replace-remote",
        transport: {
          type: "remote",
          url: "https://example.com/mcp",
          headers: { "X-Tenant-Auth": "first-secret" },
          secretHeaderKeys: ["X-Tenant-Auth"],
        },
      },
      { nowIso },
    );
    if (!created.ok) throw new Error("setup failed");
    const updated = validateAndNormalizeServerInput(
      {
        name: "declared-replace-remote",
        transport: {
          type: "remote",
          url: "https://example.com/mcp",
          headers: { "X-Tenant-Auth": "rotated-secret" },
        },
      },
      { existing: created.config, nowIso },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    if (updated.config.transport.type !== "remote") throw new Error("expected remote");
    expect(updated.config.transport.headers).toEqual({});
    expect(updated.headerSecrets).toEqual({ "X-Tenant-Auth": "rotated-secret" });
  });

  it("extracts non-sensitive query params declared in secretParamKeys into urlParamSecrets", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "tenant-url",
        transport: {
          type: "remote",
          url: "https://example.com/mcp?tenant=realval&plain=ok",
          secretParamKeys: ["tenant"],
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.urlParamSecrets).toEqual({ tenant: "realval" });
    if (result.config.transport.type !== "remote") throw new Error("expected remote");
    expect(result.config.transport.url).toContain("tenant=%24%7Btenant%7D");
    expect(result.config.transport.url).not.toContain("realval");
    expect(result.config.transport.url).toContain("plain=ok");
    expect(result.config.transport.secretParamKeys).toContain("tenant");
  });

  it("never stores literal template placeholders from urls as secrets", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "template-url",
        transport: {
          type: "remote",
          url: "https://example.com/mcp?api_key=${ACCOUNT_KEY}&other={{OTHER_KEY}}",
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.urlParamSecrets).toEqual({});
    expect(result.urlParamSecrets.api_key).toBeUndefined();
    if (result.config.transport.type !== "remote") throw new Error("expected remote");
    expect(result.config.transport.secretParamKeys).toContain("ACCOUNT_KEY");
    expect(result.config.transport.secretParamKeys).toContain("OTHER_KEY");
    expect(result.config.transport.url).toContain("api_key=${ACCOUNT_KEY}");
  });

  it("extracts inline stdio cli flag secrets into env secrets with placeholders", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "arg-secrets",
        transport: {
          type: "stdio",
          command: "npx",
          args: [
            "serve",
            "--api-key=secret123",
            "--token",
            "tok-two-part",
            "-password=pw1",
            "--region",
            "us",
            "--verbose",
          ],
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(JSON.stringify(result.config.transport.args)).not.toContain("secret123");
    expect(JSON.stringify(result.config.transport.args)).not.toContain("tok-two-part");
    expect(JSON.stringify(result.config.transport.args)).not.toContain("pw1");
    expect(result.config.transport.args[0]).toBe("serve");
    expect(result.config.transport.args[1]).toBe("--api-key=${XTWORK_ARG_SECRET_API_KEY}");
    expect(result.config.transport.args[2]).toBe("--token");
    expect(result.config.transport.args[3]).toBe("${XTWORK_ARG_SECRET_TOKEN}");
    expect(result.config.transport.args[4]).toBe("-password=${XTWORK_ARG_SECRET_PASSWORD}");
    expect(result.config.transport.args[5]).toBe("--region");
    expect(result.config.transport.args[6]).toBe("us");
    expect(result.config.transport.args[7]).toBe("--verbose");
    expect(result.envSecrets).toEqual({
      XTWORK_ARG_SECRET_API_KEY: "secret123",
      XTWORK_ARG_SECRET_TOKEN: "tok-two-part",
      XTWORK_ARG_SECRET_PASSWORD: "pw1",
    });
    expect(result.config.transport.secretEnvKeys).toEqual(
      expect.arrayContaining([
        "XTWORK_ARG_SECRET_API_KEY",
        "XTWORK_ARG_SECRET_TOKEN",
        "XTWORK_ARG_SECRET_PASSWORD",
      ]),
    );
  });

  it("skips template placeholders, empty values, and end-of-options markers when extracting arg secrets", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "arg-templates",
        transport: {
          type: "stdio",
          command: "npx",
          args: ["--api-key=${CUSTOM_KEY}", "--token", "{{ALREADY_TEMPLATED}}", "--api-key=", "--token", "--"],
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.args).toEqual([
      "--api-key=${CUSTOM_KEY}",
      "--token",
      "{{ALREADY_TEMPLATED}}",
      "--api-key=",
      "--token",
      "--",
    ]);
    expect(result.envSecrets).toEqual({});
  });

  it("extracts dash-prefixed secret flag values and env-repeated args and redacts them", () => {
    const result = validateAndNormalizeServerInput(
      {
        name: "arg-edge-secrets",
        transport: {
          type: "stdio",
          command: "npx",
          args: [
            "serve",
            "--api-key",
            "-sec-dash-123",
            "tok-live-987",
            "--header=Authorization: Bearer tok-live-987",
          ],
          env: {
            API_TOKEN: "tok-live-987",
            PLAIN: "yes",
          },
        },
      },
      { nowIso },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(result.config.transport.args).toEqual([
      "serve",
      "--api-key",
      "${XTWORK_ARG_SECRET_API_KEY}",
      "${API_TOKEN}",
      "--header=Authorization: Bearer ${API_TOKEN}",
    ]);
    expect(result.envSecrets).toEqual({
      API_TOKEN: "tok-live-987",
      XTWORK_ARG_SECRET_API_KEY: "-sec-dash-123",
    });
    const rawConfig: XtworkMcpServerConfig = {
      id: "raw-arg",
      name: "Raw Arg",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["--api-key", "-sec-dash-123", "tok-live-987", "--header=Authorization: Bearer tok-live-987"],
        env: { PLAIN: "yes" },
        secretEnvKeys: ["API_TOKEN"],
      },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: nowIso,
      updatedAt: nowIso,
    };
    const redacted = redactMcpServerConfig(rawConfig, ["tok-live-987"]);
    if (redacted.transport.type !== "stdio") throw new Error("expected stdio");
    expect(redacted.transport.args).toEqual([
      "--api-key",
      MCP_REDACTED_PLACEHOLDER,
      MCP_REDACTED_PLACEHOLDER,
      `--header=Authorization: Bearer ${MCP_REDACTED_PLACEHOLDER}`,
    ]);
  });

  it("preserves composite templated sensitive cli args across redaction and reload without leaking partial literals", () => {
    const normalized = validateAndNormalizeServerInput(
      {
        name: "composite-args",
        transport: {
          type: "stdio",
          command: "npx",
          args: [
            "--token=Bearer tok-live-123",
            "--api-key",
            "Bearer tok-live-123",
            "--secret=Bearer tok-live-123-extra",
          ],
          env: {
            API_TOKEN: "tok-live-123",
          },
        },
      },
      { nowIso },
    );
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    if (normalized.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(normalized.config.transport.args).toEqual([
      "--token=Bearer ${API_TOKEN}",
      "--api-key",
      "Bearer ${API_TOKEN}",
      "--secret=${XTWORK_ARG_SECRET_SECRET}",
    ]);
    expect(normalized.envSecrets).toEqual({
      API_TOKEN: "tok-live-123",
      XTWORK_ARG_SECRET_SECRET: "Bearer tok-live-123-extra",
    });
    const redacted = redactMcpServerConfig(normalized.config);
    if (redacted.transport.type !== "stdio") throw new Error("expected stdio");
    expect(redacted.transport.args).toEqual([
      "--token=Bearer ${API_TOKEN}",
      "--api-key",
      "Bearer ${API_TOKEN}",
      "--secret=${XTWORK_ARG_SECRET_SECRET}",
    ]);
    const reloaded = normalizePersistedMcpStore({ version: 1, servers: [redacted] });
    const reloadedServer = reloaded.servers[0];
    if (reloadedServer?.transport.type !== "stdio") throw new Error("expected stdio");
    expect(reloadedServer.transport.args).toEqual([
      "--token=Bearer ${API_TOKEN}",
      "--api-key",
      "Bearer ${API_TOKEN}",
      "--secret=${XTWORK_ARG_SECRET_SECRET}",
    ]);
  });

  it("redacts full sensitive cli flag values even when they also contain a known env secret", () => {
    const rawConfig: XtworkMcpServerConfig = {
      id: "partial-redact",
      name: "Partial Redact",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [
          "--secret=Bearer demo-token-private-tail",
          "--cookie=session=known-value; csrf=other-value",
          "--token",
          "Bearer demo-token-private-tail",
          "--header=Authorization: Bearer demo-token",
        ],
        env: { API_TOKEN: "demo-token", SESSION_KEY: "known-value" },
        secretEnvKeys: ["API_TOKEN", "SESSION_KEY"],
      },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: nowIso,
      updatedAt: nowIso,
    };
    const redacted = redactMcpServerConfig(rawConfig);
    if (redacted.transport.type !== "stdio") throw new Error("expected stdio");
    expect(redacted.transport.args).toEqual([
      `--secret=${MCP_REDACTED_PLACEHOLDER}`,
      `--cookie=${MCP_REDACTED_PLACEHOLDER}`,
      "--token",
      MCP_REDACTED_PLACEHOLDER,
      `--header=Authorization: Bearer ${MCP_REDACTED_PLACEHOLDER}`,
    ]);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("private-tail");
    expect(serialized).not.toContain("other-value");
    expect(serialized).not.toContain("demo-token");
    expect(serialized).not.toContain("known-value");
  });

  it("re-extracting a previously templated arg keeps the placeholder without duplicating secrets", () => {
    const first = validateAndNormalizeServerInput(
      {
        name: "arg-roundtrip",
        transport: { type: "stdio", command: "npx", args: ["--token=raw-value"] },
      },
      { nowIso },
    );
    if (!first.ok) throw new Error("setup failed");
    if (first.config.transport.type !== "stdio") throw new Error("expected stdio");
    const roundtrip = validateAndNormalizeServerInput(
      {
        name: "arg-roundtrip",
        transport: { type: "stdio", command: "npx", args: first.config.transport.args },
      },
      { existing: first.config, nowIso },
    );
    expect(roundtrip.ok).toBe(true);
    if (!roundtrip.ok) return;
    expect(roundtrip.envSecrets).toEqual({});
    if (roundtrip.config.transport.type !== "stdio") throw new Error("expected stdio");
    expect(roundtrip.config.transport.args).toEqual(first.config.transport.args);
  });
});

describe("parseMcpServersJson", () => {
  it("parses the standard mcpServers wrapper", () => {
    const result = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          magpie: { url: "http://127.0.0.1:3425/mcp/magpie/hub/alma" },
          "computer-use": {
            command: "/usr/local/bin/alma",
            args: ["/path/to/cli.mjs"],
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.servers).toHaveLength(2);
    expect(result.servers[0]?.name).toBe("magpie");
    expect(result.servers[0]?.input.transport).toMatchObject({ type: "remote", url: "http://127.0.0.1:3425/mcp/magpie/hub/alma" });
    expect(result.servers[1]?.input.transport).toMatchObject({ type: "stdio", command: "/usr/local/bin/alma" });
  });

  it("parses the servers wrapper shape", () => {
    const result = parseMcpServersJson(JSON.stringify({ servers: { one: { command: "run" } } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.servers[0]?.name).toBe("one");
  });

  it("parses a single server object", () => {
    const result = parseMcpServersJson(JSON.stringify({ name: "solo", command: "run", args: ["a"] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.name).toBe("solo");
  });

  it("parses a bare name-to-config map", () => {
    const result = parseMcpServersJson(
      JSON.stringify({ alpha: { command: "a" }, beta: { url: "https://b.example.com/mcp" } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.servers.map((server) => server.name)).toEqual(["alpha", "beta"]);
  });

  it("maps legacy alma claude cursor fields", () => {
    const result = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          legacy: {
            serverUrl: "https://legacy.example.com/mcp",
            transport: "sse",
            headers: { Authorization: "Bearer t" },
            timeout: 30,
            startup_timeout_sec: 12,
            disabled: true,
            description: "legacy server",
          },
          cursorish: {
            type: "sse",
            httpUrl: "https://cursor.example.com/sse",
            requiresOAuth: true,
            disabledTools: ["x"],
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const legacy = result.servers[0];
    expect(legacy?.input.transport).toMatchObject({
      type: "remote",
      url: "https://legacy.example.com/mcp",
      transport: "sse",
    });
    expect(legacy?.input.enabled).toBe(false);
    expect(legacy?.input.toolTimeoutSec).toBe(30);
    expect(legacy?.input.startupTimeoutSec).toBe(12);
    expect(legacy?.input.description).toBe("legacy server");
    const cursorish = result.servers[1];
    expect(cursorish?.input.transport).toMatchObject({
      type: "remote",
      url: "https://cursor.example.com/sse",
      transport: "sse",
      requiresOAuth: true,
    });
    expect(cursorish?.input.disabledTools).toEqual(["x"]);
  });

  it("rejects malformed json and invalid entries", () => {
    const malformed = parseMcpServersJson("{ not json");
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toContain("Invalid JSON");
    }
    expect(parseMcpServersJson("[]").ok).toBe(false);
    expect(parseMcpServersJson("{}").ok).toBe(false);
    const missingBoth = parseMcpServersJson(JSON.stringify({ mcpServers: { x: { description: "nothing" } } }));
    expect(missingBoth.ok).toBe(false);
    if (!missingBoth.ok) {
      expect(missingBoth.error).toContain('Server "x"');
    }
    const badUrl = parseMcpServersJson(JSON.stringify({ mcpServers: { x: { url: "file:///etc/passwd" } } }));
    expect(badUrl.ok).toBe(false);
  });
});

describe("exportMcpServersJson", () => {
  it("exports stdio and remote servers with redacted secrets", () => {
    const servers: XtworkMcpServerConfig[] = [
      {
        id: "local",
        name: "Local",
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "pkg"],
          cwd: "/tmp/work",
          env: { DEBUG: "1" },
          secretEnvKeys: ["GITHUB_TOKEN"],
        },
        startupTimeoutSec: 60,
        toolTimeoutSec: 120,
        disabledTools: [],
        installedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "remote",
        name: "Remote",
        enabled: true,
        transport: {
          type: "remote",
          url: "https://example.com/mcp",
          transport: "sse",
          headers: { "X-Tenant": "acme" },
          secretHeaderKeys: ["Authorization"],
          requiresOAuth: true,
        },
        startupTimeoutSec: 30,
        toolTimeoutSec: 120,
        disabledTools: [],
        installedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const exported = exportMcpServersJson(servers);
    const parsed = JSON.parse(exported) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(parsed.mcpServers.Local).toEqual({
      command: "npx",
      args: ["-y", "pkg"],
      cwd: "/tmp/work",
      env: { DEBUG: "1", GITHUB_TOKEN: "<REDACTED>" },
    });
    expect(parsed.mcpServers.Remote).toEqual({
      type: "sse",
      url: "https://example.com/mcp",
      headers: { "X-Tenant": "acme", Authorization: "<REDACTED>" },
      requiresOAuth: true,
    });
    expect(exported).not.toContain("ghp");
    expect(exported).not.toContain("Bearer");
  });

  it("avoids key collisions when two servers share a name", () => {
    const shared: XtworkMcpServerConfig = {
      id: "first",
      name: "Same",
      enabled: true,
      transport: { type: "stdio", command: "a", args: [], env: {}, secretEnvKeys: [] },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const exported = exportMcpServersJson([shared, { ...shared, id: "second" }]);
    const parsed = JSON.parse(exported) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers).sort()).toEqual(["Same", "second"]);
  });
});

describe("normalizePersistedMcpStore", () => {
  it("returns an empty store for garbage input", () => {
    const empty = { version: 1, servers: [], serverSecrets: {}, serverEnvSecrets: {}, serverHeaderSecrets: {} };
    expect(normalizePersistedMcpStore(null)).toEqual(empty);
    expect(normalizePersistedMcpStore({})).toEqual(empty);
    expect(normalizePersistedMcpStore({ servers: "nope" })).toEqual(empty);
  });

  it("round-trips valid persisted servers including declared secret keys", () => {
    const persisted = {
      version: 1,
      servers: [
        {
          id: "github",
          name: "GitHub",
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { DEBUG: "1" },
            secretEnvKeys: ["GITHUB_TOKEN"],
          },
          startupTimeoutSec: 60,
          toolTimeoutSec: 90,
          disabledTools: ["delete_repo"],
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-02-01T00:00:00.000Z",
        },
      ],
    };
    const store = normalizePersistedMcpStore(JSON.parse(JSON.stringify(persisted)));
    expect(store.servers).toHaveLength(1);
    const server = store.servers[0];
    expect(server?.id).toBe("github");
    expect(server?.toolTimeoutSec).toBe(90);
    expect(server?.disabledTools).toEqual(["delete_repo"]);
    expect(server?.installedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(server?.updatedAt).toBe("2026-02-01T00:00:00.000Z");
    if (server?.transport.type === "stdio") {
      expect(server.transport.secretEnvKeys).toEqual(["GITHUB_TOKEN"]);
      expect(server.transport.env).toEqual({ DEBUG: "1" });
    } else {
      throw new Error("expected stdio transport");
    }
  });

  it("drops invalid entries and duplicate ids", () => {
    const validEntry = {
      id: "ok",
      name: "Ok",
      enabled: true,
      transport: { type: "stdio", command: "run", args: [], env: {}, secretEnvKeys: [] },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const store = normalizePersistedMcpStore({
      version: 1,
      servers: [
        "garbage",
        { id: "broken", name: "Broken", transport: { type: "stdio" } },
        validEntry,
        { ...validEntry },
      ],
    });
    expect(store.servers).toHaveLength(1);
    expect(store.servers[0]?.id).toBe("ok");
  });

  it("defaults secretParamKeys cleanly and migrates inline url secrets into serverSecrets", () => {
    const store = normalizePersistedMcpStore({
      version: 1,
      servers: [
        {
          id: "legacy-remote",
          name: "Legacy Remote",
          enabled: true,
          transport: {
            type: "remote",
            url: "https://example.com/mcp?api_key=zzz-dummy-secret-zzz",
            transport: "streamable-http",
            headers: {},
            secretHeaderKeys: [],
            requiresOAuth: false,
          },
          startupTimeoutSec: 30,
          toolTimeoutSec: 120,
          disabledTools: [],
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "modern-remote",
          name: "Modern Remote",
          enabled: true,
          transport: {
            type: "remote",
            url: "https://example.com/mcp",
            transport: "streamable-http",
            headers: {},
            secretHeaderKeys: [],
            requiresOAuth: false,
          },
          startupTimeoutSec: 30,
          toolTimeoutSec: 120,
          disabledTools: [],
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(store.servers).toHaveLength(2);
    const legacy = store.servers.find((server) => server.id === "legacy-remote");
    if (legacy?.transport.type !== "remote") throw new Error("expected remote");
    expect(legacy.transport.url).not.toContain("zzz-dummy-secret-zzz");
    expect(legacy.transport.secretParamKeys).toContain("api_key");
    expect(store.serverSecrets["legacy-remote"]).toEqual({ api_key: "zzz-dummy-secret-zzz" });
    const modern = store.servers.find((server) => server.id === "modern-remote");
    if (modern?.transport.type !== "remote") throw new Error("expected remote");
    expect(modern.transport.secretParamKeys).toEqual([]);
    expect(store.serverSecrets["modern-remote"]).toBeUndefined();
    expect(JSON.stringify(store.servers)).not.toContain("zzz-dummy-secret-zzz");
  });

  it("migrates legacy stdio cli secrets into serverEnvSecrets and inline headers into serverHeaderSecrets", () => {
    const store = normalizePersistedMcpStore({
      version: 1,
      servers: [
        {
          id: "legacy-stdio",
          name: "Legacy Stdio",
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["serve", "--token=cli-secret-999"],
            env: { PLAIN: "1" },
            secretEnvKeys: [],
          },
          startupTimeoutSec: 30,
          toolTimeoutSec: 120,
          disabledTools: [],
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "legacy-header",
          name: "Legacy Header",
          enabled: true,
          transport: {
            type: "remote",
            url: "https://example.com/mcp",
            transport: "streamable-http",
            headers: { Authorization: "Bearer hdr-secret-777", "x-plain": "ok" },
            secretHeaderKeys: [],
            requiresOAuth: false,
          },
          startupTimeoutSec: 30,
          toolTimeoutSec: 120,
          disabledTools: [],
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(store.serverEnvSecrets["legacy-stdio"]).toEqual({
      XTWORK_ARG_SECRET_TOKEN: "cli-secret-999",
    });
    expect(store.serverHeaderSecrets["legacy-header"]).toEqual({
      Authorization: "Bearer hdr-secret-777",
    });
    expect(JSON.stringify(store.servers)).not.toContain("cli-secret-999");
    expect(JSON.stringify(store.servers)).not.toContain("hdr-secret-777");
  });
});

describe("normalizeMarketplaceRegistry", () => {
  it("normalizes registry entries with nested config strings", () => {
    const registry = {
      version: 1,
      generatedAt: 1796846479,
      servers: [
        {
          id: "apify",
          name: "Apify Actors",
          description: "Interact with Apify actors",
          author: "apify",
          url: "https://github.com/apify/apify-mcp-server",
          category: "web-scraping",
          verified: true,
          featured: false,
          installations: [
            {
              name: "NPX",
              config: JSON.stringify({
                command: "npx",
                args: ["-y", "@apify/actors-mcp-server"],
                env: { APIFY_TOKEN: "${APIFY_TOKEN}" },
              }),
              prerequisites: ["Node.js"],
              parameters: [
                { name: "Apify API Token", key: "APIFY_TOKEN", placeholder: "your token", required: true },
              ],
              transports: ["stdio"],
            },
            {
              name: "Remote",
              config: JSON.stringify({
                type: "sse",
                url: "https://actors-mcp-server.apify.actor/sse",
                headers: { Authorization: "Bearer ${APIFY_TOKEN}" },
              }),
              prerequisites: [],
              parameters: [{ name: "Apify API Token", key: "APIFY_TOKEN", required: true }],
              transports: ["sse"],
            },
          ],
        },
        {
          id: "broken",
        },
      ],
    };
    const snapshot = normalizeMarketplaceRegistry(registry);
    expect(snapshot.lastUpdated).toBe(new Date(1796846479 * 1000).toISOString());
    expect(snapshot.servers).toHaveLength(1);
    const item = snapshot.servers[0];
    expect(item?.id).toBe("apify");
    expect(item?.category).toBe("web-scraping");
    expect(item?.verified).toBe(true);
    expect(item?.repositoryUrl).toBe("https://github.com/apify/apify-mcp-server");
    expect(item?.installMethods).toHaveLength(2);

    const npx = item?.installMethods[0];
    expect(npx).toMatchObject({
      label: "NPX",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@apify/actors-mcp-server"],
      prerequisites: ["Node.js"],
    });
    expect(npx?.envTemplate).toEqual({ APIFY_TOKEN: "${APIFY_TOKEN}" });
    expect(npx?.params[0]).toMatchObject({ key: "APIFY_TOKEN", label: "Apify API Token", required: true, target: "env", secret: true });

    const remote = item?.installMethods[1];
    expect(remote).toMatchObject({
      transport: "remote",
      url: "https://actors-mcp-server.apify.actor/sse",
      remoteTransport: "sse",
    });
    expect(remote?.params[0]?.target).toBe("header");
  });

  it("normalizes flat config shapes and defaults gracefully", () => {
    const snapshot = normalizeMarketplaceRegistry({
      servers: [
        {
          id: "flat",
          name: "Flat",
          description: "flat shape",
          category: "misc",
          command: "uvx",
          args: ["flat-mcp"],
          params: [{ key: "PLAIN", required: false }],
          homepage: "https://flat.example.com/docs",
        },
      ],
    });
    expect(snapshot.servers).toHaveLength(1);
    const item = snapshot.servers[0];
    expect(item?.installMethods[0]).toMatchObject({ transport: "stdio", command: "uvx", args: ["flat-mcp"] });
    expect(item?.installMethods[0]?.params[0]).toMatchObject({ key: "PLAIN", required: false, target: "env" });
    expect(item?.installMethods[0]?.params[0]?.secret).toBeUndefined();
    expect(item?.docsUrl).toBe("https://flat.example.com/docs");
  });

  it("returns an error snapshot for non-object payloads", () => {
    const snapshot = normalizeMarketplaceRegistry(null);
    expect(snapshot.servers).toEqual([]);
    expect(snapshot.error).toBeDefined();
  });
});

describe("buildServerInputFromMarketplace", () => {
  const item: XtworkMcpMarketplaceItem = {
    id: "apify",
    name: "Apify Actors",
    description: "Interact with Apify actors",
    category: "web-scraping",
    verified: true,
    featured: false,
    installMethods: [
      {
        id: "npx",
        label: "NPX",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@apify/actors-mcp-server", "--actors", "${ACTOR_LIST}"],
        envTemplate: { APIFY_TOKEN: "${APIFY_TOKEN}" },
        prerequisites: ["Node.js"],
        params: [
          { key: "APIFY_TOKEN", label: "Token", required: true, target: "env", secret: true },
          { key: "ACTOR_LIST", label: "Actors", required: true, target: "arg" },
        ],
      },
      {
        id: "remote",
        label: "Remote",
        transport: "remote",
        url: "https://actors-mcp-server.apify.actor/sse",
        remoteTransport: "sse",
        headersTemplate: { Authorization: "Bearer {{APIFY_TOKEN}}" },
        prerequisites: [],
        params: [{ key: "APIFY_TOKEN", label: "Token", required: true, target: "header", secret: true }],
      },
    ],
  };

  it("interpolates dollar-brace placeholders across env and args", () => {
    const result = buildServerInputFromMarketplace(item, 0, {
      APIFY_TOKEN: "tok123",
      ACTOR_LIST: "a,b",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.input.name).toBe("Apify Actors");
    expect(result.input.registryId).toBe("apify");
    expect(result.input.transport).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@apify/actors-mcp-server", "--actors", "a,b"],
      env: { APIFY_TOKEN: "tok123" },
    });
  });

  it("resolves secret-referenced header templates into secret headers without leaking the raw param key", () => {
    const result = buildServerInputFromMarketplace(item, 1, { APIFY_TOKEN: "tok123" }, "Custom Name");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.input.name).toBe("Custom Name");
    expect(result.input.transport).toMatchObject({
      type: "remote",
      url: "https://actors-mcp-server.apify.actor/sse",
      transport: "sse",
    });
    if (result.input.transport?.type !== "remote") throw new Error("expected remote");
    expect(result.input.transport.headers).toEqual({ Authorization: "Bearer tok123" });
    expect(result.input.transport.secretHeaderKeys).toEqual(["Authorization"]);
    expect(result.input.transport.headers?.APIFY_TOKEN).toBeUndefined();
  });

  it("keeps url secret templates as placeholders and supplies the secret through secretParams", () => {
    const apifyUrlMethod: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "url-secret",
          label: "URL Secret",
          transport: "remote",
          url: "https://mcp.apify.com/?api_key=${APIFY_TOKEN}",
          remoteTransport: "streamable-http",
          prerequisites: [],
          params: [{ key: "APIFY_TOKEN", label: "Token", required: true, target: "header", secret: true }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(apifyUrlMethod, 0, { APIFY_TOKEN: "tok123" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.input.transport?.type !== "remote") throw new Error("expected remote");
    expect(result.input.transport.url).toBe("https://mcp.apify.com/?api_key=${APIFY_TOKEN}");
    expect(result.input.transport.url).not.toContain("tok123");
    expect(result.input.transport.secretParams).toEqual({ APIFY_TOKEN: "tok123" });
    expect(result.input.transport.secretParamKeys).toEqual(["APIFY_TOKEN"]);
    expect(result.input.transport.headers ?? {}).toEqual({});
  });

  it("fails when required params are missing", () => {
    const result = buildServerInputFromMarketplace(item, 0, { APIFY_TOKEN: "tok" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("ACTOR_LIST");
  });

  it("uses default values for missing optional params", () => {
    const withDefaults: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "m",
          label: "M",
          transport: "stdio",
          command: "run",
          args: ["${MODE}"],
          prerequisites: [],
          params: [{ key: "MODE", label: "Mode", required: true, target: "arg", defaultValue: "fast" }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(withDefaults, 0, {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.input.transport).toMatchObject({ args: ["fast"] });
  });

  it("places unreferenced params by target", () => {
    const direct: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "m",
          label: "M",
          transport: "stdio",
          command: "run",
          prerequisites: [],
          params: [{ key: "APIFY_TOKEN", label: "Token", required: true, target: "env", secret: true }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(direct, 0, { APIFY_TOKEN: "direct-tok" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.input.transport).toMatchObject({ env: { APIFY_TOKEN: "direct-tok" } });
  });

  it("fails for an unknown method index", () => {
    const result = buildServerInputFromMarketplace(item, 9, {});
    expect(result.ok).toBe(false);
  });

  it("never interpolates secret params into stdio args and keeps the placeholder", () => {
    const secretArgItem: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "secret-arg",
          label: "Secret Arg",
          transport: "stdio",
          command: "vault",
          args: ["serve", "--token", "${VAULT_TOKEN}"],
          prerequisites: [],
          params: [{ key: "VAULT_TOKEN", label: "Vault Token", required: true, target: "arg", secret: true }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(secretArgItem, 0, { VAULT_TOKEN: "tok-live-999" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.input.transport?.type !== "stdio") throw new Error("expected stdio");
    expect(result.input.transport.args).toEqual(["serve", "--token", "${VAULT_TOKEN}"]);
    expect(JSON.stringify(result.input.transport.args)).not.toContain("tok-live-999");
    expect(result.input.transport.env).toEqual({ VAULT_TOKEN: "tok-live-999" });
    expect(result.input.transport.secretEnvKeys).toEqual(["VAULT_TOKEN"]);
  });

  it("appends the placeholder to args when a secret arg param has no interpolation anchor", () => {
    const bareSecretArg: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "bare",
          label: "Bare",
          transport: "stdio",
          command: "vault",
          args: ["serve"],
          prerequisites: [],
          params: [{ key: "VAULT_TOKEN", label: "Vault Token", required: true, target: "arg", secret: true }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(bareSecretArg, 0, { VAULT_TOKEN: "tok-live-999" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.input.transport?.type !== "stdio") throw new Error("expected stdio");
    expect(result.input.transport.args).toEqual(["serve", "${VAULT_TOKEN}"]);
    expect(JSON.stringify(result.input.transport.args)).not.toContain("tok-live-999");
    expect(result.input.transport.secretEnvKeys).toEqual(["VAULT_TOKEN"]);
  });

  it("stores remote url secrets in secretParams with the placeholder intact", () => {
    const urlSecretItem: XtworkMcpMarketplaceItem = {
      ...item,
      installMethods: [
        {
          id: "url-secret",
          label: "URL Secret",
          transport: "remote",
          url: "https://api.example.com/mcp/${TENANT_TOKEN}",
          remoteTransport: "streamable-http",
          prerequisites: [],
          params: [{ key: "TENANT_TOKEN", label: "Tenant Token", required: true, target: "url", secret: true }],
        },
      ],
    };
    const result = buildServerInputFromMarketplace(urlSecretItem, 0, { TENANT_TOKEN: "tok-live-999" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.input.transport?.type !== "remote") throw new Error("expected remote");
    expect(result.input.transport.url).toBe("https://api.example.com/mcp/${TENANT_TOKEN}");
    expect(result.input.transport.url).not.toContain("tok-live-999");
    expect(result.input.transport.secretParams).toEqual({ TENANT_TOKEN: "tok-live-999" });
    expect(result.input.transport.secretParamKeys).toEqual(["TENANT_TOKEN"]);
    expect(result.input.transport.headers ?? {}).toEqual({});
  });

  it("keeps plain params interpolating into args, env, url, and headers", () => {
    const result = buildServerInputFromMarketplace(item, 0, {
      APIFY_TOKEN: "tok123",
      ACTOR_LIST: "a,b",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.input.transport).toMatchObject({
      args: ["-y", "@apify/actors-mcp-server", "--actors", "a,b"],
    });
  });
});
