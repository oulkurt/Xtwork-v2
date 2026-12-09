import {
  ChevronDownIcon,
  ChevronUpIcon,
  Code2Icon,
  EyeIcon,
  MessageSquareQuoteIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  Compartment,
  EditorSelection,
  EditorState,
  EditorView,
  GFM,
  Prec,
  bracketMatching,
  defaultKeymap,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  history,
  historyKeymap,
  indentOnInput,
  indentWithTab,
  keymap,
  markdown,
  markdownKeymap,
  markdownLanguage,
  placeholder,
  type Extension,
} from "./vendor/cm6.mjs";
import { savePastedVaultImageBlob } from "./vaultClient";
import {
  VaultMediaCache,
  createVaultEditorTheme,
  createVaultHighlightExtension,
  createVaultInteractionExtension,
  createVaultLivePreviewExtension,
  createVaultSourceModeExtension,
  setVaultFindEffect,
  setVaultFocusedEffect,
  vaultFindField,
  type VaultEditorMode,
  type VaultPreviewRuntime,
} from "./vaultCm6Preview";
import {
  createVaultImageMarkup,
  hasVaultImageDragPayload,
  readVaultImageDragPayload,
} from "./vaultImageDrag";
import { findVaultDocumentMatches } from "./vaultLiveLifecycle";

export interface VaultLiveMarkdownEditorHandle {
  readonly focusBody: () => void;
}

export interface VaultLiveMarkdownEditorProps {
  readonly noteRelativePath: string;
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onOpenWikiLink: (target: string) => void;
  readonly onQuoteSelection: (selectedText: string) => void;
  readonly onSave?: () => void;
}

const PASTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const EMPTY_CONTINUATION_LINE_RE = /^[ \t]*(?:[-*+][ \t]+\[[ xX]\][ \t]*|[-*+][ \t]+|[0-9]+\.[ \t]+|>[ \t]*)$/;

function detectLineSeparator(docValue: string): "\r\n" | "\n" {
  return docValue.includes("\r\n") ? "\r\n" : "\n";
}

function serializeEditorState(state: EditorState, lineSep: "\r\n" | "\n"): string {
  return state.doc.sliceString(0, state.doc.length, lineSep);
}

export const VaultLiveMarkdownEditor = forwardRef<
  VaultLiveMarkdownEditorHandle,
  VaultLiveMarkdownEditorProps
>(function VaultLiveMarkdownEditor(
  { noteRelativePath, value, onChange, onOpenWikiLink, onQuoteSelection, onSave },
  ref,
) {
  const [editMode, setEditMode] = useState<VaultEditorMode>("live");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [selectionQuote, setSelectionQuote] = useState("");

  const containerRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const modeCompartmentRef = useRef<Compartment>(new Compartment());
  const mediaCacheRef = useRef<VaultMediaCache | null>(null);
  const mountedPathRef = useRef<string>(noteRelativePath);
  const lineSepRef = useRef<"\r\n" | "\n">(detectLineSeparator(value));
  const syncingFromPropsRef = useRef(false);

  const notePathRef = useRef(noteRelativePath);
  notePathRef.current = noteRelativePath;
  const valueRef = useRef(value);
  valueRef.current = value;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const openWikiLinkRef = useRef(onOpenWikiLink);
  openWikiLinkRef.current = onOpenWikiLink;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  if (!mediaCacheRef.current) {
    mediaCacheRef.current = new VaultMediaCache();
  }

  const runtime = useMemo<VaultPreviewRuntime>(
    () => ({
      getNotePath: () => notePathRef.current,
      onOpenWikiLink: (target: string) => openWikiLinkRef.current(target),
      mediaCache: mediaCacheRef.current!,
    }),
    [],
  );

  const focusFindBar = useCallback(() => {
    setFindOpen(true);
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const buildModeExtension = useCallback(
    (mode: VaultEditorMode): Extension =>
      mode === "live"
        ? createVaultLivePreviewExtension(runtime)
        : createVaultSourceModeExtension(),
    [runtime],
  );

  const buildEditorState = useCallback(
    (docValue: string, mode: VaultEditorMode): EditorState => {
      lineSepRef.current = detectLineSeparator(docValue);
      return EditorState.create({
        doc: docValue,
        extensions: [
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            "data-testid": "vault-live-editor-content",
            "aria-label": "Markdown 笔记正文",
            spellcheck: "false",
          }),
          drawSelection(),
          dropCursor(),
          highlightActiveLine(),
          bracketMatching(),
          indentOnInput(),
          history(),
          placeholder("开始编写 Markdown 笔记…"),
          markdown({ base: markdownLanguage, extensions: GFM, addKeymap: false }),
          createVaultHighlightExtension(),
          createVaultEditorTheme(),
          createVaultInteractionExtension(),
          vaultFindField,
          modeCompartmentRef.current.of(buildModeExtension(mode)),
          Prec.high(
            keymap.of([
              {
                key: "Enter",
                run: (view) => {
                  const sel = view.state.selection.main;
                  if (!sel.empty) return false;
                  const line = view.state.doc.lineAt(sel.head);
                  if (sel.head !== line.to || !EMPTY_CONTINUATION_LINE_RE.test(line.text)) {
                    return false;
                  }
                  view.dispatch({
                    changes: { from: line.from, to: line.to, insert: "\n" },
                    selection: EditorSelection.cursor(line.from + 1),
                    userEvent: "delete",
                  });
                  return true;
                },
              },
              {
                key: "Mod-f",
                run: () => {
                  focusFindBar();
                  return true;
                },
              },
              {
                key: "Mod-e",
                run: () => {
                  setEditMode((current) => (current === "live" ? "source" : "live"));
                  return true;
                },
              },
              {
                key: "Mod-s",
                run: () => {
                  onSaveRef.current?.();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([indentWithTab, ...markdownKeymap, ...historyKeymap, ...defaultKeymap]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !syncingFromPropsRef.current && !update.view.composing) {
              const serialized = serializeEditorState(update.state, lineSepRef.current);
              if (serialized !== valueRef.current) {
                valueRef.current = serialized;
                onChangeRef.current(serialized);
              }
            }
            if (update.selectionSet || update.docChanged) {
              const main = update.state.selection.main;
              if (!main.empty) {
                const selected = update.state.doc.sliceString(main.from, main.to).trim();
                setSelectionQuote(selected);
              } else {
                setSelectionQuote("");
              }
            }
          }),
          EditorView.domEventHandlers({
            compositionend(_event, view) {
              window.queueMicrotask(() => {
                if (syncingFromPropsRef.current || viewRef.current !== view) return;
                const serialized = serializeEditorState(view.state, lineSepRef.current);
                if (serialized !== valueRef.current) {
                  valueRef.current = serialized;
                  onChangeRef.current(serialized);
                }
              });
            },
            paste(event, view) {
              const items = event.clipboardData?.items;
              if (!items) return false;
              for (const item of Array.from(items)) {
                if (!PASTED_IMAGE_MIMES.has(item.type)) continue;
                const blob = item.getAsFile();
                if (!blob) continue;
                event.preventDefault();
                const currentPath = notePathRef.current;
                void savePastedVaultImageBlob(currentPath, blob, item.type)
                  .then((saved) => {
                    if (notePathRef.current !== currentPath || viewRef.current !== view) return;
                    const markup = `![pasted-image](<${saved.src}>)`;
                    const pos = view.state.selection.main.head;
                    view.dispatch({
                      changes: { from: pos, to: pos, insert: markup },
                      selection: EditorSelection.cursor(pos + markup.length),
                      userEvent: "input.paste",
                    });
                    toastManager.add({ type: "success", title: "已粘贴图片并保存到 Vault" });
                  })
                  .catch((error) => {
                    toastManager.add({
                      type: "error",
                      title: formatXtworkError(error, {
                        fallback: "粘贴图片失败",
                        draftPreserved: true,
                      }),
                    });
                  });
                return true;
              }
              return false;
            },
            dragover(event) {
              if (!hasVaultImageDragPayload(event.dataTransfer)) return false;
              event.preventDefault();
              if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
              return true;
            },
            drop(event, view) {
              const imageRelativePath = readVaultImageDragPayload(event.dataTransfer);
              if (!imageRelativePath) return false;
              const markup = createVaultImageMarkup(notePathRef.current, imageRelativePath);
              if (!markup) return false;
              event.preventDefault();
              const dropPos =
                view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
                view.state.selection.main.head;
              view.dispatch({
                changes: { from: dropPos, to: dropPos, insert: markup },
                selection: EditorSelection.cursor(dropPos + markup.length),
                userEvent: "input.drop",
              });
              view.focus();
              return true;
            },
          }),
        ],
      });
    },
    [buildModeExtension, focusFindBar],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    mountedPathRef.current = notePathRef.current;
    const view = new EditorView({
      state: buildEditorState(valueRef.current, editModeRef.current),
      parent: host,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
      mediaCacheRef.current?.clear();
    };
  }, [buildEditorState]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || mountedPathRef.current === noteRelativePath) return;
    mountedPathRef.current = noteRelativePath;
    mediaCacheRef.current?.clear();
    syncingFromPropsRef.current = true;
    view.setState(buildEditorState(value, editModeRef.current));
    syncingFromPropsRef.current = false;
    setSelectionQuote("");
    setFindIndex(0);
  }, [buildEditorState, noteRelativePath, value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentSerialized = serializeEditorState(view.state, lineSepRef.current);
    if (currentSerialized === value) return;
    syncingFromPropsRef.current = true;
    lineSepRef.current = detectLineSeparator(value);
    const prevHead = view.state.selection.main.head;
    const nextDocLen = value.replace(/\r\n?/g, "\n").length;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: EditorSelection.cursor(Math.min(prevHead, nextDocLen)),
    });
    syncingFromPropsRef.current = false;
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: modeCompartmentRef.current.reconfigure(buildModeExtension(editMode)),
    });
  }, [buildModeExtension, editMode]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        focusFindBar();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "e") {
        event.preventDefault();
        setEditMode((current) => (current === "live" ? "source" : "live"));
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        onSaveRef.current?.();
      } else if (event.key === "Escape" && findOpen) {
        event.preventDefault();
        event.stopPropagation();
        setFindOpen(false);
        viewRef.current?.focus();
      }
    };
    container.addEventListener("keydown", onKeyDown);
    return () => container.removeEventListener("keydown", onKeyDown);
  }, [findOpen, focusFindBar]);

  useImperativeHandle(
    ref,
    () => ({
      focusBody: () => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({ effects: setVaultFocusedEffect.of(true) });
        view.focus();
      },
    }),
    [],
  );

  const normalizedDocForFind = useMemo(() => value.replace(/\r\n?/g, "\n"), [value]);

  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery) return [];
    return findVaultDocumentMatches(normalizedDocForFind, findQuery, {
      caseSensitive: findCaseSensitive,
      wholeWord: false,
      regex: findRegex,
    });
  }, [findCaseSensitive, findOpen, findQuery, findRegex, normalizedDocForFind]);

  const matchCount = findMatches.length;
  const clampedFindIndex = matchCount > 0 ? Math.min(findIndex, matchCount - 1) : 0;

  useEffect(() => {
    setFindIndex(0);
  }, [findCaseSensitive, findQuery, findRegex, noteRelativePath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setVaultFindEffect.of({
        matches: findOpen ? findMatches : [],
        activeIndex: clampedFindIndex,
      }),
    });
  }, [clampedFindIndex, findMatches, findOpen, noteRelativePath]);

  const jumpToMatch = useCallback(
    (delta: number) => {
      if (findMatches.length === 0) return;
      const nextIdx = (clampedFindIndex + delta + findMatches.length) % findMatches.length;
      setFindIndex(nextIdx);
      const range = findMatches[nextIdx]!;
      const view = viewRef.current;
      if (!view) return;
      const maxLen = view.state.doc.length;
      const from = Math.max(0, Math.min(range.from, maxLen));
      const to = Math.max(from, Math.min(range.to, maxLen));
      view.dispatch({
        selection: EditorSelection.range(from, to),
        effects: [
          setVaultFindEffect.of({ matches: findMatches, activeIndex: nextIdx }),
          EditorView.scrollIntoView(from, { y: "center" }),
        ],
      });
    },
    [clampedFindIndex, findMatches],
  );

  return (
    <div
      ref={containerRef}
      data-vault-mode={editMode}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-xs">
        <div role="tablist" aria-label="编辑模式" className="flex items-center gap-1">
          <Button
            type="button"
            role="tab"
            aria-selected={editMode === "live"}
            tabIndex={editMode === "live" ? 0 : -1}
            variant={editMode === "live" ? "secondary" : "ghost"}
            size="xs"
            data-testid="vault-mode-live-btn"
            onClick={() => setEditMode("live")}
            onKeyDown={(event) =>
              handleRovingKeyDown(
                event,
                editMode === "live" ? 0 : 1,
                2,
                (index) => setEditMode(index === 0 ? "live" : "source"),
                "horizontal",
              )
            }
          >
            <EyeIcon className="mr-1 size-3" />
            实时预览
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={editMode === "source"}
            tabIndex={editMode === "source" ? 0 : -1}
            variant={editMode === "source" ? "secondary" : "ghost"}
            size="xs"
            data-testid="vault-mode-source-btn"
            onClick={() => setEditMode("source")}
            onKeyDown={(event) =>
              handleRovingKeyDown(
                event,
                editMode === "live" ? 0 : 1,
                2,
                (index) => setEditMode(index === 0 ? "live" : "source"),
                "horizontal",
              )
            }
          >
            <Code2Icon className="mr-1 size-3" />
            源码模式
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          {selectionQuote ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              data-testid="vault-quote-selection-btn"
              onClick={() => {
                onQuoteSelection(selectionQuote);
                setSelectionQuote("");
              }}
            >
              <MessageSquareQuoteIcon className="mr-1 size-3" />
              引用到对话
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="vault-find-toggle-btn"
            aria-expanded={findOpen}
            onClick={() => {
              if (findOpen) {
                setFindOpen(false);
                viewRef.current?.focus();
              } else {
                focusFindBar();
              }
            }}
            aria-label="页内查找"
          >
            <SearchIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {findOpen ? (
          <div
            data-testid="vault-find-bar"
            className="xtwork-panel-enter-top absolute top-2 right-4 z-20 flex max-w-[calc(100%-2rem)] flex-wrap items-center gap-1.5 rounded-lg border border-border bg-popover/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-sm"
          >
            <Input
              ref={findInputRef}
              autoFocus
              value={findQuery}
              onChange={(event) => setFindQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  jumpToMatch(event.shiftKey ? -1 : 1);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setFindOpen(false);
                  viewRef.current?.focus();
                }
              }}
              placeholder="在当前笔记中查找…"
              className="h-7 max-w-48 text-xs"
            />
            <Button
              type="button"
              variant={findCaseSensitive ? "secondary" : "ghost"}
              size="xs"
              aria-label="区分大小写"
              aria-pressed={findCaseSensitive}
              onClick={() => setFindCaseSensitive((flag) => !flag)}
            >
              Aa
            </Button>
            <Button
              type="button"
              variant={findRegex ? "secondary" : "ghost"}
              size="xs"
              aria-label="正则表达式"
              aria-pressed={findRegex}
              onClick={() => setFindRegex((flag) => !flag)}
            >
              .*
            </Button>
            <span className="xtwork-tabular min-w-14 text-center text-muted-foreground">
              {findQuery
                ? matchCount > 0
                  ? `${clampedFindIndex + 1} / ${matchCount}`
                  : "0 处匹配"
                : ""}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(-1)}
              aria-label="上一处匹配"
            >
              <ChevronUpIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(1)}
              aria-label="下一处匹配"
            >
              <ChevronDownIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                setFindOpen(false);
                setFindQuery("");
                viewRef.current?.focus();
              }}
              aria-label="关闭查找"
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        ) : null}

        <div
          className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              const view = viewRef.current;
              if (view) {
                event.preventDefault();
                view.dispatch({
                  selection: EditorSelection.cursor(view.state.doc.length),
                  effects: setVaultFocusedEffect.of(true),
                });
                view.focus();
              }
            }
          }}
        >
          <div
            ref={hostRef}
            data-testid="vault-cm6-host"
            className={cn("mx-auto w-full max-w-3xl")}
          />
        </div>
      </div>
    </div>
  );
});
