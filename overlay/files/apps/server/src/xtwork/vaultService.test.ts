// @effect-diagnostics nodeBuiltinImport:off
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  detectElectronSources,
  importElectronCalendar,
  importElectronVault,
  inspectElectronSourceDir,
  isPlanningDbReadError,
  withReadOnlyPlanningDb,
} from "./electronImporter.ts";
import { createPlanningStore } from "./planningStore.ts";
import {
  getVaultFileKind,
  isValidImageBytes,
  matchesVaultImageSignature,
  shouldNotifyForVaultChange,
} from "./vaultFileKind.ts";
import {
  createVaultFileSystem,
  createVaultService,
  MAX_VAULT_FILE_BYTES,
} from "./vaultService.ts";

const tempDirs: string[] = [];

function createTempDir(prefix = "xtwork-vault-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
const VALID_GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b,
]);
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("vaultFileKind & image signatures", () => {
  it("classifies markdown, images, hidden entries, and watch events accurately", () => {
    expect(getVaultFileKind("note.md")).toBe("markdown");
    expect(getVaultFileKind("NOTE.MD")).toBe("markdown");
    expect(getVaultFileKind("cover.png")).toBe("image");
    expect(getVaultFileKind("photo.AVIF")).toBe("image");
    expect(getVaultFileKind(".gitignore")).toBeNull();
    expect(getVaultFileKind("archive.zip")).toBeNull();

    expect(shouldNotifyForVaultChange("notes/hello.md")).toBe(true);
    expect(shouldNotifyForVaultChange("2026.05")).toBe(true);
    expect(shouldNotifyForVaultChange(".obsidian/workspace.json")).toBe(false);
    expect(shouldNotifyForVaultChange("folder/.DS_Store")).toBe(false);
    expect(shouldNotifyForVaultChange(null)).toBe(false);

    expect(matchesVaultImageSignature("a.png", VALID_1X1_PNG)).toBe(true);
    expect(matchesVaultImageSignature("a.jpg", VALID_JPEG)).toBe(true);
    expect(matchesVaultImageSignature("a.gif", VALID_GIF)).toBe(true);
    expect(matchesVaultImageSignature("a.svg", VALID_SVG)).toBe(true);
    expect(matchesVaultImageSignature("fake.png", Buffer.from("not-a-png"))).toBe(false);
    expect(isValidImageBytes("image/png", VALID_1X1_PNG)).toBe(true);
    expect(isValidImageBytes("image/png", VALID_JPEG)).toBe(false);
  });
});

describe("vaultFileSystem", () => {
  it("lists notes, images, and folders while ignoring hidden entries and symlinks", () => {
    const root = createTempDir();
    const outside = createTempDir("xtwork-outside-");
    mkdirSync(join(root, ".obsidian"), { recursive: true });
    mkdirSync(join(root, "projects", "alpha"), { recursive: true });
    writeFileSync(join(root, ".obsidian", "config.md"), "hidden");
    writeFileSync(join(root, "root.md"), "# Root");
    writeFileSync(join(root, "projects", "alpha", "spec.md"), "# Spec");
    writeFileSync(join(root, "projects", "diagram.png"), VALID_1X1_PNG);
    writeFileSync(join(root, "projects", "ignored.txt"), "skip");
    writeFileSync(join(outside, "secret.md"), "secret");
    symlinkSync(join(outside, "secret.md"), join(root, "linked.md"));

    const fs = createVaultFileSystem(root);
    const entries = fs.listFiles();
    const paths = entries.map((entry) => entry.relativePath);
    expect(paths).toEqual([
      "projects",
      "projects/alpha",
      "projects/alpha/spec.md",
      "projects/diagram.png",
      "root.md",
    ]);
    expect(
      entries.find((entry) => entry.relativePath === "projects/diagram.png"),
    ).toMatchObject({ kind: "file", fileKind: "image" });
    expect(() => fs.readFile("linked.md")).toThrow(/软链接/);
    expect(() => fs.readFile("../secret.md")).toThrow(/上级目录/);
    expect(() => fs.readFile("/etc/passwd")).toThrow(/绝对路径/);
    expect(() => fs.readFile(".obsidian/config.md")).toThrow(/隐藏目录/);
  });

  it("enforces SHA-256 optimistic concurrency, atomic writes, create/rename/delete, and size caps", () => {
    const root = createTempDir();
    const fs = createVaultFileSystem(root);

    const created = fs.writeFile({
      relativePath: "notes/plan.md",
      content: "# Plan v1",
      createOnly: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");

    expect(() =>
      fs.writeFile({ relativePath: "notes/plan.md", content: "dup", createOnly: true }),
    ).toThrow(/已存在/);

    const updated = fs.writeFile({
      relativePath: "notes/plan.md",
      content: "# Plan v2",
      expectedSha256: created.sha256,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error("expected update ok");

    const conflict = fs.writeFile({
      relativePath: "notes/plan.md",
      content: "# Stale",
      expectedSha256: created.sha256,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.reason).toBe("conflict");
      expect(conflict.currentSha256).toBe(updated.sha256);
    }

    expect(() =>
      fs.writeFile({
        relativePath: "notes/too-big.md",
        content: "a".repeat(MAX_VAULT_FILE_BYTES + 1),
      }),
    ).toThrow(/2 MB/);

    expect(() =>
      fs.renameFile({
        relativePath: "notes/plan.md",
        name: "renamed",
        expectedSha256: created.sha256,
      }),
    ).toThrow(/刷新后再重命名/);

    const renamed = fs.renameFile({
      relativePath: "notes/plan.md",
      name: "roadmap",
      expectedSha256: updated.sha256,
    });
    expect(renamed.relativePath).toBe("notes/roadmap.md");
    expect(existsSync(join(root, "notes/plan.md"))).toBe(false);

    const hits = fs.searchNotes("Plan v2");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.relativePath).toBe("notes/roadmap.md");

    const untitled1 = fs.createUntitledNote("Inbox", "# Draft", new Date(2026, 4, 10));
    const untitled2 = fs.createUntitledNote("Inbox", "# Draft 2", new Date(2026, 4, 10));
    expect(untitled1.ok && untitled1.relativePath).toBe("Inbox/Untitled 2026-05-10.md");
    expect(untitled2.ok && untitled2.relativePath).toBe("Inbox/Untitled 2026-05-10 2.md");

    fs.createFolder("Inbox/Sub");
    const inFolder = fs.createUntitledNoteInFolder("Inbox/Sub", "", new Date(2026, 4, 10));
    expect(inFolder.ok && inFolder.relativePath).toBe("Inbox/Sub/Untitled 2026-05-10.md");

    fs.deleteFile({ relativePath: "notes/roadmap.md", expectedSha256: renamed.sha256 });
    expect(existsSync(join(root, "notes/roadmap.md"))).toBe(false);
  });

  it("handles pasted images, image imports with dedup and magic-byte validation, and media resolution", () => {
    const root = createTempDir();
    const externalDir = createTempDir("xtwork-img-src-");
    const fs = createVaultFileSystem(root);
    fs.writeFile({ relativePath: "docs/guide.md", content: "# Guide" });

    const pasted = fs.savePastedImage({
      noteRelativePath: "docs/guide.md",
      mimeType: "image/png",
      base64: VALID_1X1_PNG.toString("base64"),
    });
    expect(pasted).not.toBeNull();
    expect(pasted?.src.startsWith("assets/pasted-image-")).toBe(true);
    expect(fs.resolveMedia("docs/guide.md", pasted!.src)).not.toBeNull();
    expect(fs.resolveMedia("docs/guide.md", "../../etc/passwd")).toBeNull();

    expect(
      fs.savePastedImage({
        noteRelativePath: "docs/guide.md",
        mimeType: "image/png",
        base64: Buffer.from("invalid").toString("base64"),
      }),
    ).toBeNull();

    const sourcePng = join(externalDir, "cover.png");
    writeFileSync(sourcePng, VALID_1X1_PNG);
    const firstImport = fs.importImage({ folderPath: "docs", sourcePath: sourcePng });
    const secondImport = fs.importImage({ folderPath: "docs", sourcePath: sourcePng });
    expect(firstImport).toEqual({ relativePath: "docs/cover.png", name: "cover.png" });
    expect(secondImport).toEqual({ relativePath: "docs/cover-1.png", name: "cover-1.png" });
    expect(fs.resolveImage("docs/cover.png")).not.toBeNull();
    expect(fs.resolveImage("docs/guide.md")).toBeNull();

    expect(() =>
      fs.importImageBytes({
        folderPath: "docs",
        fileName: "spoofed.png",
        bytes: Buffer.from("plain text"),
      }),
    ).toThrow(/扩展名不匹配/);

    fs.deleteFile({ relativePath: "docs/cover-1.png" });
    expect(existsSync(join(root, "docs/cover-1.png"))).toBe(false);
  });
});

describe("vaultService & electronImporter", () => {
  it("manages vault config, allowAgentWrites toggle, candidate discovery, and monotonic focus", () => {
    const stateDir = createTempDir("xtwork-state-");
    const obsidianVault = createTempDir("xtwork-obs-vault-");
    mkdirSync(join(obsidianVault, ".obsidian"), { recursive: true });
    writeFileSync(join(obsidianVault, "index.md"), "# Home");
    const obsidianConfig = join(stateDir, "obsidian.json");
    writeFileSync(
      obsidianConfig,
      JSON.stringify({ vaults: { v1: { path: obsidianVault } } }),
      "utf-8",
    );

    const service = createVaultService({
      stateDir,
      obsidianConfigPaths: [obsidianConfig],
    });

    expect(service.getSummary()).toBeNull();
    const defaultSummary = service.selectDefaultVault();
    expect(defaultSummary.displayName).toBe("小瞳 Work Vault");
    expect(defaultSummary.allowAgentWrites).toBe(false);

    const toggled = service.updateConfig({ allowAgentWrites: true });
    expect(toggled.allowAgentWrites).toBe(true);
    expect(service.getConfig()?.allowAgentWrites).toBe(true);

    const candidates = service.discoverVaultCandidates();
    expect(candidates.some((item) => item.isPromaManaged)).toBe(true);
    const foundObsidian = candidates.find((item) => item.isObsidianVault);
    expect(foundObsidian).toBeDefined();

    const authorized = service.authorizeDiscoveredVault(foundObsidian!.path);
    expect(authorized.allowAgentWrites).toBe(false);

    service.setUserContext("s1", { kind: "file", relativePath: "index.md", sequence: 2 });
    service.setUserContext("s1", { kind: "folder", relativePath: "", sequence: 1 });
    expect(service.getUserContext("s1")?.focus).toEqual({
      kind: "file",
      relativePath: "index.md",
      sequence: 2,
    });

    service.selectDefaultVault();
    expect(service.getUserContext("s1")).toBeNull();
  });

  it("detects and idempotently imports Electron planning.db and vault.json without mutating source", () => {
    const fakeHome = createTempDir("xtwork-fake-home-");
    const electronDir = join(fakeHome, ".xiaotong-work");
    const electronVault = createTempDir("xtwork-electron-vault-");
    mkdirSync(electronDir, { recursive: true });
    writeFileSync(join(electronVault, "welcome.md"), "# From Electron");
    writeFileSync(
      join(electronDir, "vault.json"),
      JSON.stringify({
        rootPath: electronVault,
        displayName: "My Notes",
        inboxPath: "Inbox",
        allowAgentWrites: true,
        configuredAt: Date.now(),
      }),
    );

    const sourceDbPath = join(electronDir, "planning.db");
    const sourceStore = createPlanningStore(sourceDbPath);
    const group = sourceStore.createPlanningGroup({ scope: "calendar", name: "产品", color: "#3b82f6" });
    const tag = sourceStore.createPlanningTag({ name: "发布" });
    const now = Date.now();
    const evt = sourceStore.createCalendarEvent({
      title: "Electron 日程",
      notes: "从 Electron 导入",
      startAt: now,
      endAt: now + 3_600_000,
      groupId: group.id,
      tagIds: [tag.id],
      reminders: [{ triggerAt: now - 600_000 }],
    });
    sourceStore.close();

    const ignoredDir = join(fakeHome, ".proma");
    mkdirSync(ignoredDir, { recursive: true });
    writeFileSync(
      join(ignoredDir, "vault.json"),
      JSON.stringify({ vaultPath: electronVault, inboxPath: "Inbox" }),
      "utf8",
    );

    const beforeDbStat = statSync(sourceDbPath, { bigint: true });
    expect(readdirSync(electronDir).sort()).toEqual(["planning.db", "vault.json"]);

    const detected = detectElectronSources({ homeDir: fakeHome });
    expect(detected).toHaveLength(1);
    expect(detected[0]?.sourceDir).toBe(realpathSync(electronDir));
    expect(detected[0]?.planningDbError).toBeUndefined();
    expect(detected[0]?.calendarEventCount).toBe(1);
    expect(detected[0]?.calendarGroupCount).toBe(1);
    expect(detected[0]?.calendarReminderCount).toBe(1);
    expect(detected[0]?.vaultRootPath).toBe(realpathSync(electronVault));
    expect(detected[0]?.vaultAllowAgentWrites).toBe(false);
    expect(readdirSync(electronDir).sort()).toEqual(["planning.db", "vault.json"]);
    expect(statSync(sourceDbPath, { bigint: true }).mtimeNs).toBe(beforeDbStat.mtimeNs);

    const targetStateDir = createTempDir("xtwork-target-state-");
    const targetStore = createPlanningStore(join(targetStateDir, "planning.db"));
    const targetVaultService = createVaultService({ stateDir: targetStateDir });
    try {
      const firstImport = importElectronCalendar({
        store: targetStore,
        sourceDir: electronDir,
      });
      expect(firstImport.groupsImported).toBe(1);
      expect(firstImport.tagsImported).toBe(1);
      expect(firstImport.eventsImported).toBe(1);
      expect(firstImport.remindersImported).toBe(1);
      expect(readdirSync(electronDir).sort()).toEqual(["planning.db", "vault.json"]);
      expect(statSync(sourceDbPath, { bigint: true }).mtimeNs).toBe(beforeDbStat.mtimeNs);

      const importedEvent = targetStore.getCalendarEvent(evt.id);
      expect(importedEvent?.title).toBe("Electron 日程");
      expect(importedEvent?.group?.name).toBe("产品");
      expect(importedEvent?.tags.map((item) => item.name)).toEqual(["发布"]);
      expect(importedEvent?.reminders).toHaveLength(1);

      const secondImport = importElectronCalendar({
        store: targetStore,
        sourceDir: electronDir,
      });
      expect(secondImport.eventsImported).toBe(0);
      expect(secondImport.skippedExisting).toBeGreaterThanOrEqual(4);
      expect(readdirSync(electronDir).sort()).toEqual(["planning.db", "vault.json"]);

      const vaultImport = importElectronVault({
        vaultService: targetVaultService,
        sourceDir: electronDir,
        expectedRootPath: detected[0]!.vaultRootPath!,
        homeDir: fakeHome,
      });
      expect(vaultImport.alreadyConfigured).toBe(false);
      expect(vaultImport.summary.inboxPath).toBe("Inbox");
      expect(vaultImport.summary.allowAgentWrites).toBe(false);
      expect(readFileSync(join(electronVault, "welcome.md"), "utf-8")).toBe("# From Electron");

      const upgraded = targetVaultService.updateConfig({
        allowAgentWrites: true,
        inboxPath: "CustomInbox",
      });
      const configStatBeforeRepeat = statSync(targetVaultService.configPath, { bigint: true });
      const repeatedVaultImport = importElectronVault({
        vaultService: targetVaultService,
        sourceDir: electronDir,
        expectedRootPath: detected[0]!.vaultRootPath!,
        homeDir: fakeHome,
      });
      expect(repeatedVaultImport.alreadyConfigured).toBe(true);
      expect(repeatedVaultImport.summary.allowAgentWrites).toBe(true);
      expect(repeatedVaultImport.summary.inboxPath).toBe("CustomInbox");
      expect(repeatedVaultImport.summary.configuredAt).toBe(upgraded.configuredAt);
      expect(statSync(targetVaultService.configPath, { bigint: true }).mtimeNs).toBe(
        configStatBeforeRepeat.mtimeNs,
      );

      const otherVault = createTempDir("xtwork-other-vault-");
      expect(() =>
        importElectronVault({
          vaultService: targetVaultService,
          sourceDir: electronDir,
          expectedRootPath: otherVault,
          homeDir: fakeHome,
        }),
      ).toThrow(/目标文件夹已发生变化/);

      expect(() =>
        importElectronVault({
          vaultService: targetVaultService,
          sourceDir: electronDir,
          expectedRootPath: "",
          homeDir: fakeHome,
        }),
      ).toThrow(/确认要连接的本机笔记库文件夹路径/);

      const customBackupDir = createTempDir("xtwork-custom-backup-");
      writeFileSync(
        join(customBackupDir, "vault.json"),
        JSON.stringify({ rootPath: otherVault, allowAgentWrites: true }),
      );
      const customInspected = inspectElectronSourceDir(customBackupDir, "外部备份", {
        homeDir: fakeHome,
      });
      expect(customInspected?.vaultRequiresManualSelection).toBe(true);
      expect(() =>
        importElectronVault({
          vaultService: targetVaultService,
          sourceDir: customBackupDir,
          expectedRootPath: otherVault,
          homeDir: fakeHome,
        }),
      ).toThrow(/备份指向另一个文件夹/);

      targetVaultService.disconnectVault();
      expect(targetVaultService.getSummary()).toBeNull();
    } finally {
      targetStore.close();
    }
  });

  it("reads WAL-committed legacy calendar rows without sidecar mutations, skips system events, handles older schemas, and surfaces corruption or instability", () => {
    const legacyDir = createTempDir("xtwork-legacy-wal-");
    const dbPath = join(legacyDir, "planning.db");
    const baseStore = createPlanningStore(dbPath);
    const now = Date.now();
    const localMain = baseStore.createCalendarEvent({
      title: "主库本地日程",
      startAt: now,
      reminders: [{ triggerAt: now - 60_000 }],
    });
    const sysConn = baseStore.connectPlanningNativeConnection({
      entity: "calendar",
      target: {
        id: "sys-cal-1",
        title: "iCloud",
        sourceTitle: "iCloud",
        sourceType: "caldav",
        canWrite: true,
        isCloudBacked: true,
      },
    });
    baseStore.applyPlanningNativeConnectionItems(sysConn.id, [
      {
        calendarItemIdentifier: "ek-1",
        title: "系统日历条目",
        startAt: now + 3_600_000,
        lastModifiedAt: now,
      },
    ]);
    baseStore.close();

    chmodSync(legacyDir, 0o555);
    try {
      const roInfo = inspectElectronSourceDir(legacyDir, "只读目录测试");
      expect(roInfo?.planningDbError).toBeUndefined();
      expect(roInfo?.calendarEventCount).toBe(1);
      expect(roInfo?.calendarReminderCount).toBe(1);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
    } finally {
      chmodSync(legacyDir, 0o755);
    }

    const walWriter = new DatabaseSync(dbPath);
    try {
      walWriter.exec("PRAGMA wal_autocheckpoint = 0;");
      walWriter
        .prepare(
          "INSERT INTO calendar_events (id, title, start_at, all_day, created_at, updated_at) VALUES (:id, :title, :startAt, 0, :now, :now)",
        )
        .run({ id: "wal-local-1", title: "WAL 已提交日程", startAt: now + 7_200_000, now });
      walWriter
        .prepare(
          "INSERT INTO planning_reminders (id, target_type, target_id, trigger_at, status, origin, created_at, updated_at) VALUES (:id, 'calendar_event', :targetId, :triggerAt, 'pending', 'manual', :now, :now)",
        )
        .run({
          id: "wal-rem-1",
          targetId: "wal-local-1",
          triggerAt: now + 6_600_000,
          now,
        });
      walWriter
        .prepare(
          "INSERT INTO calendar_events (id, title, start_at, all_day, native_connection_id, created_at, updated_at) VALUES (:id, :title, :startAt, 0, :connId, :now, :now)",
        )
        .run({
          id: "wal-sys-1",
          title: "WAL 系统日程",
          startAt: now + 9_000_000,
          connId: sysConn.id,
          now,
        });

      const walBefore = statSync(`${dbPath}-wal`, { bigint: true });
      const dbBefore = statSync(dbPath, { bigint: true });
      const entriesBefore = readdirSync(legacyDir).sort();
      const stageBefore = readdirSync(tmpdir()).filter((name) =>
        name.startsWith("xtwork-legacy-planning-"),
      );

      const inspected = inspectElectronSourceDir(legacyDir, "WAL 样例");
      expect(inspected?.planningDbError).toBeUndefined();
      expect(inspected?.calendarEventCount).toBe(2);
      expect(inspected?.calendarReminderCount).toBe(2);

      const targetStore = createPlanningStore(join(createTempDir("xtwork-wal-target-"), "planning.db"));
      try {
        const imported = importElectronCalendar({ store: targetStore, sourceDir: legacyDir });
        expect(imported.eventsImported).toBe(2);
        expect(imported.remindersImported).toBe(2);
        expect(targetStore.getCalendarEvent(localMain.id)?.title).toBe("主库本地日程");
        expect(targetStore.getCalendarEvent("wal-local-1")?.title).toBe("WAL 已提交日程");
        expect(targetStore.getCalendarEvent("wal-sys-1")).toBeUndefined();

        const reimported = importElectronCalendar({ store: targetStore, sourceDir: legacyDir });
        expect(reimported.eventsImported).toBe(0);
      } finally {
        targetStore.close();
      }

      expect(readdirSync(legacyDir).sort()).toEqual(entriesBefore);
      expect(statSync(dbPath, { bigint: true }).mtimeNs).toBe(dbBefore.mtimeNs);
      expect(statSync(`${dbPath}-wal`, { bigint: true }).mtimeNs).toBe(walBefore.mtimeNs);
      expect(statSync(`${dbPath}-wal`, { bigint: true }).size).toBe(walBefore.size);
      const stageAfter = readdirSync(tmpdir()).filter((name) =>
        name.startsWith("xtwork-legacy-planning-"),
      );
      expect(stageAfter).toEqual(stageBefore);

      let stagedInstabilityError: unknown;
      try {
        withReadOnlyPlanningDb(dbPath, (db) => {
          walWriter
            .prepare(
              "INSERT INTO calendar_events (id, title, start_at, all_day, created_at, updated_at) VALUES ('wal-drift-1', '并发写入', :startAt, 0, :now, :now)",
            )
            .run({ startAt: now + 10_000_000, now });
          return db.prepare("SELECT COUNT(*) AS count FROM calendar_events").get();
        });
      } catch (error) {
        stagedInstabilityError = error;
      }
      expect(isPlanningDbReadError(stagedInstabilityError)).toBe(true);
      if (isPlanningDbReadError(stagedInstabilityError)) {
        expect(stagedInstabilityError.code).toBe("source_unstable");
        expect(stagedInstabilityError.message).toContain("关闭旧版");
      }
    } finally {
      walWriter.close();
    }

    let directInstabilityError: unknown;
    try {
      withReadOnlyPlanningDb(dbPath, (db) => {
        writeFileSync(`${dbPath}-wal`, Buffer.from("x"));
        return db.prepare("SELECT COUNT(*) AS count FROM calendar_events").get();
      });
    } catch (error) {
      directInstabilityError = error;
    } finally {
      rmSync(`${dbPath}-wal`, { force: true });
    }
    expect(isPlanningDbReadError(directInstabilityError)).toBe(true);
    if (isPlanningDbReadError(directInstabilityError)) {
      expect(directInstabilityError.code).toBe("source_unstable");
    }

    const minimalDir = createTempDir("xtwork-legacy-minimal-");
    const minimalDb = new DatabaseSync(join(minimalDir, "planning.db"));
    minimalDb.exec("CREATE TABLE calendar_events (id TEXT PRIMARY KEY, title TEXT NOT NULL, start_at INTEGER NOT NULL);");
    minimalDb
      .prepare("INSERT INTO calendar_events (id, title, start_at) VALUES ('old-1', '老库日程', ?)")
      .run(now);
    minimalDb.close();
    const minimalInspected = inspectElectronSourceDir(minimalDir, "旧精简库");
    expect(minimalInspected?.planningDbError).toBeUndefined();
    expect(minimalInspected?.calendarEventCount).toBe(1);
    const minimalTarget = createPlanningStore(join(createTempDir("xtwork-min-target-"), "planning.db"));
    try {
      const res = importElectronCalendar({ store: minimalTarget, sourceDir: minimalDir });
      expect(res.eventsImported).toBe(1);
      expect(minimalTarget.getCalendarEvent("old-1")?.title).toBe("老库日程");
    } finally {
      minimalTarget.close();
    }

    const corruptDir = createTempDir("xtwork-legacy-corrupt-");
    writeFileSync(join(corruptDir, "planning.db"), "corrupted-not-sqlite");
    const corruptInspected = inspectElectronSourceDir(corruptDir, "损坏库");
    expect(corruptInspected?.planningDbErrorCode).toBe("corrupted");
    expect(corruptInspected?.planningDbError).toBeTruthy();
    const corruptTarget = createPlanningStore(join(createTempDir("xtwork-corrupt-target-"), "planning.db"));
    try {
      let corruptErr: unknown;
      try {
        importElectronCalendar({ store: corruptTarget, sourceDir: corruptDir });
      } catch (error) {
        corruptErr = error;
      }
      expect(isPlanningDbReadError(corruptErr)).toBe(true);
      if (isPlanningDbReadError(corruptErr)) {
        expect(corruptErr.code).toBe("corrupted");
      }
    } finally {
      corruptTarget.close();
    }

    const badWalDir = createTempDir("xtwork-legacy-badwal-");
    const badWalStore = createPlanningStore(join(badWalDir, "planning.db"));
    badWalStore.createCalendarEvent({ title: "正常主库", startAt: now });
    badWalStore.close();
    writeFileSync(join(badWalDir, "planning.db-wal"), Buffer.alloc(64, 0xaa));
    const badWalInspected = inspectElectronSourceDir(badWalDir, "损坏WAL");
    expect(badWalInspected?.planningDbErrorCode).toBe("corrupted");

    const missingTableDir = createTempDir("xtwork-legacy-notable-");
    const missingTableDb = new DatabaseSync(join(missingTableDir, "planning.db"));
    missingTableDb.exec("CREATE TABLE unrelated (id TEXT);");
    missingTableDb.close();
    expect(inspectElectronSourceDir(missingTableDir)?.planningDbErrorCode).toBe(
      "schema_incompatible",
    );

    const symlinkDir = createTempDir("xtwork-legacy-symlink-");
    symlinkSync(dbPath, join(symlinkDir, "planning.db"));
    expect(inspectElectronSourceDir(symlinkDir)?.planningDbErrorCode).toBe("symlink_blocked");
  });

  it("blocks hidden and non-image files in resolveMedia, rejects dangling symlinks, and normalizes dot inboxPath", () => {
    const root = createTempDir("xtwork-vault-media-sec-");
    const stateDir = createTempDir("xtwork-vault-media-state-");
    mkdirSync(join(root, ".obsidian"), { recursive: true });
    writeFileSync(join(root, ".obsidian", "app.json"), "{}");
    writeFileSync(join(root, ".env"), "SECRET=1");
    writeFileSync(join(root, "note.md"), "# Note");
    writeFileSync(join(root, "pic.png"), VALID_1X1_PNG);
    symlinkSync(join(root, "nonexistent-target.md"), join(root, "dangling.md"));

    const service = createVaultService({ stateDir });
    const summary = service.configureVault(root, { inboxPath: "." });
    expect(summary.inboxPath).toBe("");

    const fs = service.getFileSystem();
    expect(fs.resolveMedia("note.md", ".env")).toBeNull();
    expect(fs.resolveMedia("note.md", ".obsidian/app.json")).toBeNull();
    expect(fs.resolveMedia("note.md", "note.md")).toBeNull();
    expect(fs.resolveMedia("note.md", "pic.png")).toBe(join(fs.rootPath, "pic.png"));

    expect(() =>
      fs.writeFile({ relativePath: "dangling.md", content: "overwrite" }),
    ).toThrow(/软链接/);

    const created = fs.createUntitledNote(summary.inboxPath, "# Root untitled");
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.relativePath.includes("/")).toBe(false);
    }
  });
});
