import {
  ChevronDownIcon,
  ChevronRightIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  ImageIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent as ReactDragEvent,
} from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  authorizeVaultCandidate,
  createUntitledVaultFile,
  createVaultFolder,
  deleteVaultFile,
  dispatchVaultQuoteToChat,
  getVaultConfig,
  importVaultImageFile,
  listVaultCandidates,
  listVaultFiles,
  readVaultFile,
  renameVaultFile,
  searchVaultNotes,
  selectDefaultVault,
  selectVaultFolder,
  setVaultFocus,
  updateVaultConfig,
  vaultChangedEvent,
  writeVaultFile,
  type VaultCandidate,
  type VaultFileEntry,
  type VaultSearchHit,
  type VaultSummary,
  type VaultTreeEntry,
} from "./vaultClient";
import { VaultDocumentController } from "./vaultDocumentController";
import {
  encodeVaultImageDragPayload,
  VAULT_IMAGE_DRAG_MIME,
} from "./vaultImageDrag";
import { VaultImagePane } from "./VaultImagePane";
import {
  VaultLiveMarkdownEditor,
  type VaultLiveMarkdownEditorHandle,
} from "./VaultLiveMarkdownEditor";
import {
  buildVaultTree,
  displayVaultFileLabel,
  getVaultFileKind,
  getVaultFolderAncestors,
  hasSameVaultTreeEntries,
  type VaultFolderNode,
} from "./vaultTreeModel";
import { resolveVaultWikiLink } from "./vaultWikilinks";

const VAULT_SESSION_ID = "vault-panel";

export function VaultView() {
  const [summary, setSummary] = useState<VaultSummary | null>(null);
  const [candidates, setCandidates] = useState<VaultCandidate[]>([]);
  const [entries, setEntries] = useState<VaultTreeEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [selectedEntry, setSelectedEntry] = useState<VaultFileEntry | null>(null);
  const [controller, setController] = useState<VaultDocumentController | null>(null);
  const [titleInput, setTitleInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<VaultSearchHit[] | null>(null);
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [pendingDeletePath, setPendingDeletePath] = useState<string | null>(null);
  const [dropFolderPath, setDropFolderPath] = useState<string | null>(null);

  const editorRef = useRef<VaultLiveMarkdownEditorHandle>(null);
  const focusSeqRef = useRef(0);
  const openSeqRef = useRef(0);
  const renamingRef = useRef(false);
  const controllerRef = useRef<VaultDocumentController | null>(null);
  controllerRef.current = controller;

  const subscribeController = useCallback(
    (onStoreChange: () => void) => (controller ? controller.subscribe(onStoreChange) : () => {}),
    [controller],
  );
  const getControllerSnapshot = useCallback(
    () => controller?.getSnapshot() ?? null,
    [controller],
  );
  const docSnapshot = useSyncExternalStore(
    subscribeController,
    getControllerSnapshot,
    getControllerSnapshot,
  );

  const activeNote = docSnapshot?.base ?? null;
  const draftContent = docSnapshot?.draft ?? "";
  const saveState: "saved" | "saving" | "conflict" | "error" = docSnapshot?.conflict
    ? "conflict"
    : docSnapshot?.saving
      ? "saving"
      : docSnapshot?.error
        ? "error"
        : "saved";

  const flushController = useCallback(async (target: VaultDocumentController | null) => {
    if (!target || !target.isDirty()) return;
    try {
      await target.flush((request) => writeVaultFile(request));
    } catch {}
  }, []);

  const pushFocus = useCallback((kind: "file" | "folder", relativePath: string) => {
    focusSeqRef.current += 1;
    void setVaultFocus(VAULT_SESSION_ID, {
      kind,
      relativePath,
      sequence: focusSeqRef.current,
    });
  }, []);

  const refreshTree = useCallback(async () => {
    try {
      const nextEntries = await listVaultFiles();
      setEntries((current) => (hasSameVaultTreeEntries(current, nextEntries) ? current : nextEntries));
    } catch {}
  }, []);

  const refreshBootstrap = useCallback(async () => {
    setLoading(true);
    try {
      const [configRes, nextCandidates] = await Promise.all([
        getVaultConfig(),
        listVaultCandidates().catch(() => [] as VaultCandidate[]),
      ]);
      setSummary(configRes.summary);
      setCandidates(nextCandidates);
      if (configRes.configured) {
        const nextEntries = await listVaultFiles();
        setEntries(nextEntries);
      } else {
        setEntries([]);
        setSelectedEntry(null);
        controllerRef.current = null;
        setController(null);
      }
    } catch {
      toastManager.add({ type: "error", title: "加载 Vault 配置失败" });
    } finally {
      setLoading(false);
    }
  }, []);

  const openFileEntry = useCallback(
    async (entry: VaultFileEntry, options?: { readonly focusEditor?: boolean }) => {
      const seq = openSeqRef.current + 1;
      openSeqRef.current = seq;
      const currentController = controllerRef.current;
      if (
        currentController &&
        currentController.getSnapshot().base.relativePath !== entry.relativePath
      ) {
        await flushController(currentController);
        if (openSeqRef.current !== seq) return;
      }
      setExpandedFolders((current) => {
        const next = new Set(current);
        for (const ancestor of getVaultFolderAncestors(entry.relativePath)) next.add(ancestor);
        return next;
      });
      pushFocus("file", entry.relativePath);
      if (entry.fileKind === "image") {
        setSelectedEntry(entry);
        controllerRef.current = null;
        setController(null);
        return;
      }
      try {
        const note = await readVaultFile(entry.relativePath);
        if (openSeqRef.current !== seq) return;
        const nextController = new VaultDocumentController(note);
        setSelectedEntry(entry);
        controllerRef.current = nextController;
        setController(nextController);
        setTitleInput(displayVaultFileLabel(entry.name, "markdown"));
        if (options?.focusEditor) {
          window.requestAnimationFrame(() => {
            editorRef.current?.focusBody();
          });
        }
      } catch (error) {
        if (openSeqRef.current !== seq) return;
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : "读取笔记失败",
        });
      }
    },
    [flushController, pushFocus],
  );

  useEffect(() => {
    void refreshBootstrap();
    return () => {
      if (controllerRef.current?.isDirty()) {
        void flushController(controllerRef.current);
      }
      void setVaultFocus(VAULT_SESSION_ID, null);
    };
  }, [flushController, refreshBootstrap]);

  useEffect(() => {
    const onVaultChanged = () => {
      void refreshTree();
      const currentController = controllerRef.current;
      if (!currentController) return;
      const snap = currentController.getSnapshot();
      if (snap.saving) return;
      const path = snap.base.relativePath;
      void readVaultFile(path)
        .then((latest) => {
          if (controllerRef.current !== currentController) return;
          if (currentController.getSnapshot().saving) return;
          currentController.observeRemote(latest);
        })
        .catch(() => {});
    };
    window.addEventListener(vaultChangedEvent, onVaultChanged);
    return () => {
      window.removeEventListener(vaultChangedEvent, onVaultChanged);
    };
  }, [refreshTree]);

  useEffect(() => {
    if (
      !controller ||
      !docSnapshot ||
      docSnapshot.draft === docSnapshot.base.content ||
      docSnapshot.conflict ||
      docSnapshot.saving ||
      docSnapshot.error
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void flushController(controller);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [controller, docSnapshot, flushController]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void searchVaultNotes(trimmed, 30)
        .then(setSearchHits)
        .catch(() => setSearchHits([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const handleSelectDefault = async () => {
    try {
      await flushController(controllerRef.current);
      const next = await selectDefaultVault();
      setSummary(next);
      setSwitcherOpen(false);
      await refreshTree();
      toastManager.add({ type: "success", title: "已启用小瞳 Work Vault" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "初始化默认 Vault 失败",
      });
    }
  };

  const handleAuthorizeCandidate = async (candidate: VaultCandidate) => {
    try {
      await flushController(controllerRef.current);
      const next = await authorizeVaultCandidate({ rootPath: candidate.path });
      setSummary(next);
      setSwitcherOpen(false);
      setSelectedEntry(null);
      controllerRef.current = null;
      setController(null);
      await refreshTree();
      toastManager.add({ type: "success", title: `已切换到「${next.displayName}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "切换 Vault 失败",
      });
    }
  };

  const handlePickLocalFolder = async () => {
    const bridge = (
      window as unknown as { desktopBridge?: { pickFolder?: () => Promise<string | null> } }
    ).desktopBridge;
    if (!bridge?.pickFolder) {
      toastManager.add({ type: "error", title: "当前环境不支持本机文件夹选择器" });
      return;
    }
    const picked = await bridge.pickFolder();
    if (!picked) return;
    try {
      await flushController(controllerRef.current);
      const next = await selectVaultFolder({ rootPath: picked });
      setSummary(next);
      setSwitcherOpen(false);
      setSelectedEntry(null);
      controllerRef.current = null;
      setController(null);
      await refreshTree();
      toastManager.add({ type: "success", title: `已授权文件夹「${next.displayName}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "授权 Vault 失败",
      });
    }
  };

  const handleToggleAgentWrites = async (checked: boolean) => {
    try {
      const next = await updateVaultConfig({ allowAgentWrites: checked });
      setSummary(next);
      toastManager.add({
        type: "info",
        title: checked ? "已允许 Agent 写入当前 Vault" : "已将当前 Vault 设为 Agent 只读",
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "更新写入权限失败",
      });
    }
  };

  const handleCreateNote = async (folderPath?: string) => {
    try {
      const result = await createUntitledVaultFile(folderPath);
      if (!result.ok) return;
      const nextEntries = await listVaultFiles();
      setEntries(nextEntries);
      const created = nextEntries.find(
        (entry): entry is VaultFileEntry =>
          entry.kind === "file" && entry.relativePath === result.relativePath,
      );
      if (created) await openFileEntry(created, { focusEditor: true });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "新建笔记失败",
      });
    }
  };

  const handleCreateFolderSubmit = async () => {
    const name = newFolderName.trim();
    if (!name || creatingFolderParent === null) return;
    const relativePath = creatingFolderParent ? `${creatingFolderParent}/${name}` : name;
    try {
      await createVaultFolder(relativePath);
      setCreatingFolderParent(null);
      setNewFolderName("");
      setExpandedFolders((current) => {
        const next = new Set(current);
        if (creatingFolderParent) next.add(creatingFolderParent);
        next.add(relativePath);
        return next;
      });
      await refreshTree();
      toastManager.add({ type: "success", title: `已创建文件夹「${name}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "创建文件夹失败",
      });
    }
  };

  const handleRenameCommit = async () => {
    const currentController = controllerRef.current;
    if (!currentController || !selectedEntry || renamingRef.current) return;
    const currentLabel = displayVaultFileLabel(selectedEntry.name, "markdown");
    const nextName = titleInput.trim();
    if (!nextName || nextName === currentLabel) {
      setTitleInput(currentLabel);
      return;
    }
    renamingRef.current = true;
    try {
      await flushController(currentController);
      if (controllerRef.current !== currentController) return;
      const latestBase = currentController.getSnapshot().base;
      const renamed = await renameVaultFile({
        relativePath: latestBase.relativePath,
        name: nextName,
        expectedSha256: latestBase.sha256,
      });
      if (controllerRef.current !== currentController) {
        await refreshTree();
        return;
      }
      const inFlightDraft = currentController.getSnapshot().draft;
      const nextController = new VaultDocumentController(renamed);
      if (inFlightDraft !== latestBase.content) {
        nextController.setDraft(inFlightDraft);
      }
      controllerRef.current = nextController;
      setController(nextController);
      const nextEntries = await listVaultFiles();
      setEntries(nextEntries);
      const nextSelected = nextEntries.find(
        (entry): entry is VaultFileEntry =>
          entry.kind === "file" && entry.relativePath === renamed.relativePath,
      );
      if (nextSelected && controllerRef.current === nextController) {
        setSelectedEntry(nextSelected);
        setTitleInput(displayVaultFileLabel(nextSelected.name, "markdown"));
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "重命名失败",
      });
      if (controllerRef.current === currentController) {
        setTitleInput(currentLabel);
      }
    } finally {
      renamingRef.current = false;
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeletePath) return;
    const targetPath = pendingDeletePath;
    const activeBase = controllerRef.current?.getSnapshot().base;
    try {
      await deleteVaultFile({
        relativePath: targetPath,
        expectedSha256: targetPath === activeBase?.relativePath ? activeBase.sha256 : undefined,
      });
      if (selectedEntry?.relativePath === targetPath) {
        setSelectedEntry(null);
        controllerRef.current = null;
        setController(null);
      }
      setPendingDeletePath(null);
      await refreshTree();
      toastManager.add({ type: "success", title: "已删除文件" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "删除失败",
      });
    }
  };

  const handleOpenWikiLink = useCallback(
    (target: string) => {
      if (!activeNote) return;
      const allPaths = entries
        .filter((entry): entry is VaultFileEntry => entry.kind === "file")
        .map((entry) => entry.relativePath);
      const resolved = resolveVaultWikiLink(target, activeNote.relativePath, allPaths);
      if (!resolved) {
        toastManager.add({ type: "info", title: `未找到双链目标：${target}` });
        return;
      }
      const found = entries.find(
        (entry): entry is VaultFileEntry => entry.kind === "file" && entry.relativePath === resolved,
      );
      if (found) void openFileEntry(found);
    },
    [activeNote, entries, openFileEntry],
  );

  const handleDropExternalImages = async (
    event: ReactDragEvent<HTMLElement>,
    folderPath: string,
  ) => {
    const files = Array.from(event.dataTransfer.files ?? []).filter(
      (file) => getVaultFileKind(file.name) === "image",
    );
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setDropFolderPath(null);
    let importedCount = 0;
    for (const file of files) {
      try {
        await importVaultImageFile(folderPath, file);
        importedCount += 1;
      } catch (error) {
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : `导入 ${file.name} 失败`,
        });
      }
    }
    if (importedCount > 0) {
      await refreshTree();
      toastManager.add({ type: "success", title: `已导入 ${importedCount} 张图片` });
    }
  };

  const treeRoot = useMemo(() => buildVaultTree(entries), [entries]);

  const toggleFolder = (path: string) => {
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    pushFocus("folder", path);
  };

  const renderFolderNode = (node: VaultFolderNode, depth: number) => {
    const sortedFolders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));

    return (
      <>
        {sortedFolders.map((folder) => {
          const isExpanded = expandedFolders.has(folder.relativePath);
          const isDropTarget = dropFolderPath === folder.relativePath;
          return (
            <div key={folder.relativePath}>
              <div
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes("Files")) {
                    event.preventDefault();
                    setDropFolderPath(folder.relativePath);
                  }
                }}
                onDragLeave={() => setDropFolderPath(null)}
                onDrop={(event) => void handleDropExternalImages(event, folder.relativePath)}
                className={cn(
                  "group flex items-center gap-1 rounded-md px-1.5 py-1 text-xs hover:bg-muted/60",
                  isDropTarget && "bg-primary/15 ring-1 ring-primary",
                )}
                style={{ paddingLeft: `${depth * 14 + 6}px` }}
              >
                <button
                  type="button"
                  onClick={() => toggleFolder(folder.relativePath)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  {isExpanded ? (
                    <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  {isExpanded ? (
                    <FolderOpenIcon className="size-3.5 shrink-0 text-amber-500" />
                  ) : (
                    <FolderIcon className="size-3.5 shrink-0 text-amber-500" />
                  )}
                  <span className="truncate font-medium">{folder.name}</span>
                </button>
                <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                  <button
                    type="button"
                    aria-label={`在 ${folder.name} 中新建笔记`}
                    onClick={() => void handleCreateNote(folder.relativePath)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <FilePlus2Icon className="size-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`在 ${folder.name} 中新建子文件夹`}
                    onClick={() => {
                      setCreatingFolderParent(folder.relativePath);
                      setNewFolderName("");
                    }}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <FolderPlusIcon className="size-3" />
                  </button>
                </div>
              </div>
              {isExpanded ? renderFolderNode(folder, depth + 1) : null}
            </div>
          );
        })}

        {sortedFiles.map((file) => {
          const isSelected = selectedEntry?.relativePath === file.relativePath;
          const label = displayVaultFileLabel(file.name, file.fileKind);
          return (
            <div
              key={file.relativePath}
              draggable={file.fileKind === "image"}
              onDragStart={(event) => {
                if (file.fileKind !== "image") return;
                event.dataTransfer.setData(
                  VAULT_IMAGE_DRAG_MIME,
                  encodeVaultImageDragPayload(file.relativePath),
                );
                event.dataTransfer.effectAllowed = "copy";
              }}
              className={cn(
                "group flex items-center gap-1 rounded-md px-1.5 py-1 text-xs transition-colors",
                isSelected ? "bg-primary/12 text-foreground font-medium" : "hover:bg-muted/60",
              )}
              style={{ paddingLeft: `${depth * 14 + 20}px` }}
            >
              <button
                type="button"
                onClick={() => void openFileEntry(file)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {file.fileKind === "image" ? (
                  <ImageIcon className="size-3.5 shrink-0 text-sky-500" />
                ) : (
                  <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{label}</span>
              </button>
              <button
                type="button"
                aria-label={`删除 ${label}`}
                onClick={() => setPendingDeletePath(file.relativePath)}
                className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
              >
                <Trash2Icon className="size-3" />
              </button>
            </div>
          );
        })}
      </>
    );
  };

  if (loading) {
    return (
      <div className="flex h-full min-h-[480px] items-center justify-center text-sm text-muted-foreground">
        正在加载 Obsidian 笔记库…
      </div>
    );
  }

  if (!summary) {
    return (
      <section
        data-testid="vault-setup-view"
        className="flex h-full min-h-[480px] flex-col items-center justify-center bg-background p-6 text-foreground"
      >
        <div className="w-full max-w-md space-y-5 rounded-xl border border-border bg-card p-6 shadow-sm">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">连接 Obsidian 笔记库</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              选择一个已有 Obsidian Vault，或启用小瞳 Work 自建本地笔记库。默认仅允许 Agent 读取，写入权限可随时开关。
            </p>
          </div>

          {candidates.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">检测到的本地笔记库</p>
              {candidates.map((candidate) => (
                <button
                  key={candidate.path}
                  type="button"
                  onClick={() => void handleAuthorizeCandidate(candidate)}
                  className="flex w-full items-center justify-between rounded-lg border border-border bg-background px-3 py-2.5 text-left text-xs transition-colors hover:bg-muted/50"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">{candidate.displayName}</p>
                    <p className="truncate text-[11px] text-muted-foreground">{candidate.path}</p>
                  </div>
                  <span className="ml-2 shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                    {candidate.isPromaManaged ? "自建" : candidate.isObsidianVault ? "Obsidian" : "文件夹"}
                  </span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="flex flex-col gap-2 pt-1">
            <Button
              type="button"
              onClick={() => void handleSelectDefault()}
              data-testid="vault-select-default-btn"
            >
              使用小瞳 Work 默认 Vault
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handlePickLocalFolder()}
              data-testid="vault-pick-folder-btn"
            >
              <FolderOpenIcon className="mr-1.5 size-4" />
              选择本机文件夹
            </Button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      data-testid="vault-workspace"
      className="relative flex h-full min-h-[520px] flex-col overflow-hidden bg-background text-foreground"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => setSidebarOpen((open) => !open)}
            aria-label={sidebarOpen ? "收起文件树" : "展开文件树"}
          >
            {sidebarOpen ? (
              <PanelLeftCloseIcon className="size-4" />
            ) : (
              <PanelLeftOpenIcon className="size-4" />
            )}
          </Button>

          <div className="relative">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setSwitcherOpen((open) => !open)}
              data-testid="vault-switcher-btn"
            >
              <FolderOpenIcon className="mr-1.5 size-3.5" />
              {summary.displayName}
              <ChevronDownIcon className="ml-1.5 size-3.5 opacity-60" />
            </Button>

            {switcherOpen ? (
              <div
                data-testid="vault-switcher-popover"
                className="absolute top-full left-0 z-50 mt-1.5 w-72 space-y-2 rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
              >
                <p className="font-medium">切换笔记库</p>
                {candidates.map((candidate) => (
                  <button
                    key={candidate.path}
                    type="button"
                    onClick={() => void handleAuthorizeCandidate(candidate)}
                    className="flex w-full flex-col rounded-md px-2 py-1.5 text-left hover:bg-muted/60"
                  >
                    <span className="truncate font-medium">{candidate.displayName}</span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {candidate.path}
                    </span>
                  </button>
                ))}
                <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleSelectDefault()}
                  >
                    使用小瞳 Work 默认 Vault
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void handlePickLocalFolder()}
                  >
                    选择其他本机文件夹
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            {summary.allowAgentWrites ? (
              <ShieldCheckIcon className="size-3.5 text-emerald-500" />
            ) : (
              <ShieldAlertIcon className="size-3.5 text-amber-500" />
            )}
            <span>Agent 写入</span>
            <Switch
              aria-label="允许 Agent 写入 Vault"
              checked={summary.allowAgentWrites}
              onCheckedChange={(checked) => void handleToggleAgentWrites(checked)}
            />
          </label>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => void refreshTree()}
            aria-label="刷新文件树"
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen ? (
          <aside
            data-testid="vault-sidebar"
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                setDropFolderPath("");
              }
            }}
            onDragLeave={() => setDropFolderPath(null)}
            onDrop={(event) => void handleDropExternalImages(event, "")}
            className={cn(
              "flex w-64 shrink-0 flex-col border-r border-border bg-muted/15",
              dropFolderPath === "" && "ring-2 ring-inset ring-primary/50",
            )}
          >
            <div className="space-y-2 border-b border-border/60 p-2.5">
              <div className="relative flex items-center">
                <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="搜索笔记内容或文件名"
                  className="h-8 pl-7 text-xs"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="清空搜索"
                    className="absolute right-2 text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  className="flex-1"
                  onClick={() => void handleCreateNote()}
                  data-testid="vault-new-note-btn"
                >
                  <FilePlus2Icon className="mr-1 size-3.5" />
                  新建笔记
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setCreatingFolderParent("");
                    setNewFolderName("");
                  }}
                  data-testid="vault-new-folder-btn"
                >
                  <FolderPlusIcon className="mr-1 size-3.5" />
                  新建文件夹
                </Button>
              </div>
              {creatingFolderParent !== null ? (
                <div className="flex items-center gap-1 pt-1">
                  <Input
                    autoFocus
                    value={newFolderName}
                    onChange={(event) => setNewFolderName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleCreateFolderSubmit();
                      if (event.key === "Escape") setCreatingFolderParent(null);
                    }}
                    placeholder={
                      creatingFolderParent
                        ? `在 ${creatingFolderParent} 下新建`
                        : "文件夹名称"
                    }
                    className="h-7 flex-1 text-xs"
                  />
                  <Button
                    type="button"
                    size="xs"
                    disabled={!newFolderName.trim()}
                    onClick={() => void handleCreateFolderSubmit()}
                  >
                    创建
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {searchHits !== null ? (
                <div className="space-y-1">
                  {searchHits.length === 0 ? (
                    <p className="py-6 text-center text-xs text-muted-foreground">未找到匹配笔记</p>
                  ) : (
                    searchHits.map((hit) => (
                      <button
                        key={hit.relativePath}
                        type="button"
                        onClick={() => {
                          const found = entries.find(
                            (entry): entry is VaultFileEntry =>
                              entry.kind === "file" && entry.relativePath === hit.relativePath,
                          );
                          if (found) void openFileEntry(found);
                        }}
                        className="flex w-full flex-col rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                      >
                        <span className="truncate font-medium">
                          {displayVaultFileLabel(hit.name, "markdown")}
                        </span>
                        <span className="truncate text-[11px] text-muted-foreground">
                          L{hit.lineNumber}: {hit.snippet}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              ) : entries.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  笔记库为空，点击上方新建笔记
                </p>
              ) : (
                renderFolderNode(treeRoot, 0)
              )}
            </div>
          </aside>
        ) : null}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {selectedEntry?.fileKind === "image" ? (
            <VaultImagePane
              relativePath={selectedEntry.relativePath}
              onRequestDelete={() => setPendingDeletePath(selectedEntry.relativePath)}
            />
          ) : activeNote && selectedEntry ? (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-6 py-3">
                <input
                  aria-label="笔记标题"
                  value={titleInput}
                  onChange={(event) => setTitleInput(event.target.value)}
                  onBlur={() => void handleRenameCommit()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleRenameCommit().then(() => editorRef.current?.focusBody());
                    }
                  }}
                  className="min-w-0 flex-1 bg-transparent text-lg font-semibold text-foreground outline-none placeholder:text-muted-foreground"
                />
                <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  {saveState === "conflict" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => void openFileEntry(selectedEntry)}
                    >
                      外部已变更 · 重新加载
                    </Button>
                  ) : saveState === "error" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => void flushController(controller)}
                    >
                      保存失败 · 重试
                    </Button>
                  ) : (
                    <span>{saveState === "saving" ? "保存中…" : "已保存"}</span>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="删除当前笔记"
                    onClick={() => setPendingDeletePath(activeNote.relativePath)}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </div>

              <VaultLiveMarkdownEditor
                ref={editorRef}
                noteRelativePath={activeNote.relativePath}
                value={draftContent}
                onChange={(nextValue) => controller?.setDraft(nextValue)}
                onSave={() => void flushController(controller)}
                onOpenWikiLink={handleOpenWikiLink}
                onQuoteSelection={(text) => {
                  dispatchVaultQuoteToChat({
                    noteRelativePath: activeNote.relativePath,
                    text,
                  });
                  toastManager.add({ type: "success", title: "已将选中内容引用到对话输入框" });
                }}
              />
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-sm text-muted-foreground">
              <FileTextIcon className="size-8 opacity-40" />
              <p>从左侧选择一篇笔记或图片，或新建空白笔记</p>
              <Button type="button" size="sm" onClick={() => void handleCreateNote()}>
                <FilePlus2Icon className="mr-1.5 size-4" />
                新建笔记
              </Button>
            </div>
          )}
        </main>
      </div>

      {pendingDeletePath ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setPendingDeletePath(null)}
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-background p-4 shadow-2xl"
          >
            <h3 className="text-sm font-semibold">确认删除文件</h3>
            <p className="break-all text-xs text-muted-foreground">
              将永久删除 Vault 中的「{pendingDeletePath}」，此操作无法撤销。
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setPendingDeletePath(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => void handleConfirmDelete()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
