import { Node, mergeAttributes } from "@tiptap/core";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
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
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { fetchVaultMediaBlobUrl, savePastedVaultImageBlob } from "./vaultClient";
import {
  joinFrontmatterAndBody,
  serializeFlatLeadingFrontmatter,
  splitFrontmatterAndBody,
  type VaultPropertyEntry,
} from "./vaultFrontmatter";
import {
  createVaultImageMarkup,
  hasVaultImageDragPayload,
  readVaultImageDragPayload,
} from "./vaultImageDrag";
import { markdownBodyToTiptapHtml, tiptapJsonToMarkdown } from "./vaultMarkdownCodec";

export interface VaultLiveMarkdownEditorHandle {
  readonly focusBody: () => void;
}

export interface VaultLiveMarkdownEditorProps {
  readonly noteRelativePath: string;
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onOpenWikiLink: (target: string) => void;
  readonly onQuoteSelection: (selectedText: string) => void;
}

const PASTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function createVaultWikiLinkExtension(onOpenRef: { current: (target: string) => void }) {
  function WikiLinkComponent({ node }: NodeViewProps) {
    const target = String(node.attrs.target ?? "");
    const label = String(node.attrs.label ?? target);
    return (
      <NodeViewWrapper as="span" className="inline">
        <button
          type="button"
          data-vault-wikilink={target}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault();
            onOpenRef.current(target);
          }}
          className="cursor-pointer rounded px-0.5 text-violet-600 underline decoration-violet-400/70 underline-offset-2 hover:bg-violet-500/10 dark:text-violet-400"
        >
          [{label}]
        </button>
      </NodeViewWrapper>
    );
  }

  return Node.create({
    name: "vaultWikiLink",
    group: "inline",
    inline: true,
    atom: true,
    addAttributes() {
      return {
        target: {
          default: "",
          parseHTML: (el) => el.getAttribute("data-vault-wikilink") ?? "",
        },
        label: {
          default: "",
          parseHTML: (el) => el.getAttribute("data-vault-label") ?? "",
        },
      };
    },
    parseHTML() {
      return [{ tag: "span[data-vault-wikilink]" }];
    },
    renderHTML({ HTMLAttributes }) {
      const target = String(HTMLAttributes.target ?? "");
      const label = String(HTMLAttributes.label ?? target);
      return [
        "span",
        mergeAttributes({
          "data-vault-wikilink": target,
          "data-vault-label": label,
        }),
        `[${label}]`,
      ];
    },
    addNodeView() {
      return ReactNodeViewRenderer(WikiLinkComponent);
    },
  });
}

function createVaultImageExtension(notePathRef: { current: string }) {
  function VaultImageComponent({ node }: NodeViewProps) {
    const rawSrc = String(node.attrs.src ?? "");
    const alt = String(node.attrs.alt ?? "");
    const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
      /^https?:\/\//i.test(rawSrc) ? rawSrc : null,
    );

    const currentNotePath = notePathRef.current;

    useEffect(() => {
      if (!rawSrc) {
        setResolvedUrl(null);
        return;
      }
      if (/^https?:\/\//i.test(rawSrc) || rawSrc.startsWith("data:")) {
        setResolvedUrl(rawSrc);
        return;
      }
      const controller = new AbortController();
      let blobUrl: string | null = null;
      void fetchVaultMediaBlobUrl(currentNotePath, rawSrc, controller.signal).then((url) => {
        if (controller.signal.aborted) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        blobUrl = url;
        setResolvedUrl(url);
      });
      return () => {
        controller.abort();
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      };
    }, [rawSrc, currentNotePath]);

    return (
      <NodeViewWrapper className="my-2">
        {resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt={alt}
            className="max-h-96 max-w-full rounded-lg border border-border/60 object-contain"
          />
        ) : (
          <div className="inline-flex items-center rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
            图片：{alt || rawSrc}
          </div>
        )}
      </NodeViewWrapper>
    );
  }

  return Node.create({
    name: "vaultImage",
    group: "block",
    atom: true,
    draggable: true,
    addAttributes() {
      return {
        src: {
          default: "",
          parseHTML: (el) => el.getAttribute("data-vault-src") ?? el.getAttribute("src") ?? "",
        },
        alt: {
          default: "",
          parseHTML: (el) => el.getAttribute("alt") ?? "",
        },
      };
    },
    parseHTML() {
      return [{ tag: "img[data-vault-image]" }, { tag: "img[src]" }];
    },
    renderHTML({ HTMLAttributes }) {
      return [
        "img",
        mergeAttributes({
          "data-vault-image": "true",
          "data-vault-src": String(HTMLAttributes.src ?? ""),
          alt: String(HTMLAttributes.alt ?? ""),
        }),
      ];
    },
    addNodeView() {
      return ReactNodeViewRenderer(VaultImageComponent);
    },
  });
}

export const VaultLiveMarkdownEditor = forwardRef<
  VaultLiveMarkdownEditorHandle,
  VaultLiveMarkdownEditorProps
>(function VaultLiveMarkdownEditor(
  { noteRelativePath, value, onChange, onOpenWikiLink, onQuoteSelection },
  ref,
) {
  const [editMode, setEditMode] = useState<"live" | "source">("live");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [selectionQuote, setSelectionQuote] = useState<string>("");

  const notePathRef = useRef(noteRelativePath);
  notePathRef.current = noteRelativePath;
  const openWikiLinkRef = useRef(onOpenWikiLink);
  openWikiLinkRef.current = onOpenWikiLink;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const syncingFromPropsRef = useRef(false);
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);

  const split = useMemo(() => splitFrontmatterAndBody(value), [value]);
  const splitRef = useRef(split);
  splitRef.current = split;

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      createVaultWikiLinkExtension(openWikiLinkRef),
      createVaultImageExtension(notePathRef),
    ],
    [],
  );

  const editor = useEditor({
    extensions,
    content: markdownBodyToTiptapHtml(split.body),
    editorProps: {
      attributes: {
        class:
          "prose prose-sm dark:prose-invert max-w-none min-h-[360px] px-1 py-2 outline-none focus:outline-none [&_ul[data-type='taskList']]:list-none [&_ul[data-type='taskList']]:pl-0 [&_li[data-type='taskItem']]:flex [&_li[data-type='taskItem']]:items-start [&_li[data-type='taskItem']]:gap-2",
        "data-testid": "vault-live-editor-content",
      },
    },
    onUpdate: ({ editor: instance }) => {
      if (syncingFromPropsRef.current) return;
      const bodyMd = tiptapJsonToMarkdown(instance.getJSON());
      const nextDoc = joinFrontmatterAndBody(
        splitRef.current.frontmatterBlock,
        bodyMd,
        splitRef.current.newline,
      );
      if (nextDoc !== latestValueRef.current) {
        latestValueRef.current = nextDoc;
        onChangeRef.current(nextDoc);
      }
    },
    onSelectionUpdate: ({ editor: instance }) => {
      const { from, to } = instance.state.selection;
      if (to > from) {
        const text = instance.state.doc.textBetween(from, to, "\n").trim();
        setSelectionQuote(text);
      } else {
        setSelectionQuote("");
      }
    },
  });

  useEffect(() => {
    if (!editor || editMode !== "live") return;
    const currentMd = tiptapJsonToMarkdown(editor.getJSON());
    if (currentMd === split.body) return;
    syncingFromPropsRef.current = true;
    editor.commands.setContent(markdownBodyToTiptapHtml(split.body), { emitUpdate: false });
    syncingFromPropsRef.current = false;
  }, [editor, editMode, noteRelativePath, split.body]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
      }
      if (event.key === "Escape" && findOpen) {
        setFindOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [findOpen]);

  useImperativeHandle(
    ref,
    () => ({
      focusBody: () => {
        if (editMode === "source") {
          sourceTextareaRef.current?.focus();
        } else {
          editor?.commands.focus("start");
        }
      },
    }),
    [editMode, editor],
  );

  const insertImageAtCursor = useCallback(
    (src: string, alt: string) => {
      if (editMode === "source") {
        const textarea = sourceTextareaRef.current;
        const markup = `![${alt}](<${src}>)`;
        if (textarea) {
          const start = textarea.selectionStart ?? value.length;
          const end = textarea.selectionEnd ?? value.length;
          const next = `${value.slice(0, start)}${markup}${value.slice(end)}`;
          onChange(next);
          return;
        }
        onChange(`${value}\n${markup}\n`);
        return;
      }
      if (editor) {
        editor.chain().focus().insertContent({ type: "vaultImage", attrs: { src, alt } }).run();
      }
    },
    [editMode, editor, onChange, value],
  );

  const handlePaste = async (event: ReactClipboardEvent<HTMLDivElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (!PASTED_IMAGE_MIMES.has(item.type)) continue;
      const blob = item.getAsFile();
      if (!blob) continue;
      event.preventDefault();
      try {
        const saved = await savePastedVaultImageBlob(noteRelativePath, blob, item.type);
        insertImageAtCursor(saved.src, "pasted-image");
        toastManager.add({ type: "success", title: "已粘贴图片并保存到 Vault" });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : "粘贴图片失败",
        });
      }
      return;
    }
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasVaultImageDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const imageRelativePath = readVaultImageDragPayload(event.dataTransfer);
    if (!imageRelativePath) return;
    const markup = createVaultImageMarkup(noteRelativePath, imageRelativePath);
    if (!markup) return;
    event.preventDefault();
    const match = markup.match(/^!\[([^\]]*)\]\(<([^>]+)>\)$/);
    const alt = match?.[1] ?? "image";
    const src = match?.[2] ?? imageRelativePath;
    insertImageAtCursor(src, alt);
  };

  const handlePropertyChange = (index: number, nextValue: string) => {
    if (!split.properties) return;
    const nextEntries: VaultPropertyEntry[] = split.properties.map((entry, idx) =>
      idx === index ? { ...entry, value: nextValue } : entry,
    );
    const updated = serializeFlatLeadingFrontmatter(value, nextEntries);
    if (updated !== value) onChange(updated);
  };

  const findMatches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [] as Array<{ from: number; to: number }>;
    if (editMode === "source" || !editor) {
      const ranges: Array<{ from: number; to: number }> = [];
      const haystack = value.toLowerCase();
      let idx = haystack.indexOf(q);
      while (idx >= 0) {
        ranges.push({ from: idx, to: idx + q.length });
        idx = haystack.indexOf(q, idx + q.length);
      }
      return ranges;
    }
    const ranges: Array<{ from: number; to: number }> = [];
    editor.state.doc.descendants((node, pos) => {
      if (!node.isText || !node.text) return;
      const lower = node.text.toLowerCase();
      let idx = lower.indexOf(q);
      while (idx >= 0) {
        ranges.push({ from: pos + idx, to: pos + idx + q.length });
        idx = lower.indexOf(q, idx + q.length);
      }
    });
    return ranges;
  }, [editMode, editor, findQuery, value]);

  const matchCount = findMatches.length;

  useEffect(() => {
    setFindIndex(0);
  }, [findQuery, editMode, noteRelativePath]);

  const jumpToMatch = useCallback(
    (delta: number) => {
      if (findMatches.length === 0) return;
      const nextIdx = (findIndex + delta + findMatches.length) % findMatches.length;
      setFindIndex(nextIdx);
      const range = findMatches[nextIdx]!;
      if (editMode === "source") {
        const textarea = sourceTextareaRef.current;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(range.from, range.to);
        }
        return;
      }
      if (editor) {
        editor.chain().focus().setTextSelection({ from: range.from, to: range.to }).scrollIntoView().run();
      }
    },
    [editMode, editor, findIndex, findMatches],
  );

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      onPaste={(event) => void handlePaste(event)}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-xs">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant={editMode === "live" ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setEditMode("live")}
          >
            <EyeIcon className="mr-1 size-3" />
            实时编辑
          </Button>
          <Button
            type="button"
            variant={editMode === "source" ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setEditMode("source")}
          >
            <Code2Icon className="mr-1 size-3" />
            Markdown 源码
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
            onClick={() => setFindOpen((open) => !open)}
            aria-label="页内查找"
          >
            <SearchIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {findOpen ? (
        <div
          data-testid="vault-find-bar"
          className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/30 px-4 py-1.5 text-xs"
        >
          <Input
            autoFocus
            value={findQuery}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                jumpToMatch(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder="在当前笔记中查找…"
            className="h-7 max-w-xs text-xs"
          />
          <span className="tabular-nums text-muted-foreground">
            {findQuery.trim()
              ? matchCount > 0
                ? `${Math.min(findIndex + 1, matchCount)} / ${matchCount}`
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
            }}
            aria-label="关闭查找"
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto w-full max-w-3xl space-y-4">
          {split.properties && split.properties.length > 0 ? (
            <div
              data-testid="vault-properties-bar"
              className="rounded-lg border border-border/70 bg-muted/25 p-3 text-xs"
            >
              <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                属性
              </p>
              <div className="space-y-1.5">
                {split.properties.map((entry, index) => (
                  <div key={entry.key} className="grid grid-cols-[120px_1fr] items-center gap-2">
                    <span className="truncate font-medium text-muted-foreground">{entry.key}</span>
                    <input
                      value={entry.value}
                      onChange={(event) => handlePropertyChange(index, event.target.value)}
                      aria-label={`属性 ${entry.key}`}
                      className="h-7 rounded border border-transparent bg-transparent px-2 text-xs text-foreground hover:border-border focus:border-ring focus:bg-background focus:outline-none"
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {editMode === "source" ? (
            <textarea
              ref={sourceTextareaRef}
              data-testid="vault-source-editor"
              value={value}
              onChange={(event) => onChange(event.target.value)}
              onSelect={(event) => {
                const el = event.currentTarget;
                const selected = el.value.slice(el.selectionStart, el.selectionEnd).trim();
                setSelectionQuote(selected);
              }}
              placeholder="开始编写 Markdown 笔记…"
              className={cn(
                "min-h-[420px] w-full resize-none rounded-lg border border-border/60 bg-background p-3 font-mono text-sm leading-relaxed text-foreground outline-none focus:border-ring",
              )}
            />
          ) : (
            <EditorContent editor={editor} />
          )}
        </div>
      </div>
    </div>
  );
});
