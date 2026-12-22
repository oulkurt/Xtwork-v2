import DOMPurify from "dompurify";
import katex from "katex";
import "katex/dist/katex.min.css";
import {
  Decoration,
  EditorSelection,
  EditorView,
  HighlightStyle,
  RangeSetBuilder,
  StateEffect,
  StateField,
  WidgetType,
  syntaxHighlighting,
  syntaxTree,
  tags,
  type DecorationSet,
  type EditorState,
  type Extension,
  type SyntaxNode,
} from "./vendor/cm6";
import { fetchVaultMediaBlobUrl } from "./vaultClient";
import {
  getLeadingFrontmatter,
  getLeadingFrontmatterRange,
  isSafeFlatFrontmatterEntry,
  serializeFlatLeadingFrontmatter,
  type VaultPropertyEntry,
} from "./vaultFrontmatter";
import {
  findInlineVaultPreviews,
  getDisplayMathClosingDelimiter,
  shouldRebuildSyntaxDecorations,
  type VaultFindMatch,
} from "./vaultLiveLifecycle";
import {
  addVaultTableColumn,
  addVaultTableRow,
  isVaultTableSeparator,
  parseVaultGfmTable,
  removeVaultTableColumn,
  removeVaultTableRow,
  serializeVaultGfmTable,
  updateVaultTableCell,
  type VaultGfmTable,
} from "./vaultTableModel";

export type VaultEditorMode = "live" | "source";

const HTTP_URL_RE = new RegExp("^https?:\\/\\/", "i");
const FORBIDDEN_PROTOCOL_RE = new RegExp("^[a-z][a-z0-9+.-]*:", "i");
const WIKILINK_RE = new RegExp("\\[\\[([^\\[\\]\\n|]+)(?:\\|([^\\[\\]\\n]+))?\\]\\]", "g");
const SINGLE_LINE_DISPLAY_MATH_RE = /^\$\$([^$\n]+)\$\$$/;
const SINGLE_LINE_BRACKET_MATH_RE = /^\\\[([^\n]+)\\\]$/;
const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/;
const HR_LINE_RE = /^([ \t]{0,3})([-*_])(?:[ \t]*\2){2,}[ \t]*$/;

const SKIP_INLINE_ANCESTORS = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "HTMLBlock",
  "HTMLTag",
  "Image",
  "URL",
]);

function isSafeExternalHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!HTTP_URL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isAllowedVaultImageSrc(raw: string): "http" | "vault" | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//")) return null;
  if (isSafeExternalHttpUrl(trimmed)) return "http";
  if (FORBIDDEN_PROTOCOL_RE.test(trimmed)) return null;
  return "vault";
}

function renderSafeKatexHtml(tex: string, displayMode: boolean): string {
  const rendered = katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    strict: false,
    trust: false,
  });
  return DOMPurify.sanitize(rendered);
}

interface VaultMediaEntry {
  references: number;
  pending: Promise<string | null> | null;
  resolved: string | null | undefined;
  controller: AbortController | null;
}

export class VaultMediaCache {
  private readonly entries = new Map<string, VaultMediaEntry>();

  retain(noteRelativePath: string, rawSrc: string): () => void {
    if (isAllowedVaultImageSrc(rawSrc) !== "vault") return () => {};
    const key = `${noteRelativePath}\0${rawSrc}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { references: 0, pending: null, resolved: undefined, controller: null };
      this.entries.set(key, entry);
    }
    const retained = entry;
    retained.references += 1;
    return () => {
      retained.references -= 1;
      queueMicrotask(() => {
        if (retained.references !== 0 || this.entries.get(key) !== retained) return;
        this.entries.delete(key);
        retained.controller?.abort();
        if (retained.resolved) URL.revokeObjectURL(retained.resolved);
      });
    };
  }

  resolve(noteRelativePath: string, rawSrc: string): Promise<string | null> {
    const kind = isAllowedVaultImageSrc(rawSrc);
    if (!kind) return Promise.resolve(null);
    if (kind === "http") return Promise.resolve(rawSrc.trim());
    const key = `${noteRelativePath}\0${rawSrc}`;
    const entry = this.entries.get(key);
    if (!entry) return Promise.resolve(null);
    if (entry.resolved !== undefined) return Promise.resolve(entry.resolved);
    if (entry.pending) return entry.pending;

    const controller = new AbortController();
    entry.controller = controller;
    const request = fetchVaultMediaBlobUrl(noteRelativePath, rawSrc, controller.signal)
      .then((blobUrl) => {
        entry.controller = null;
        entry.pending = null;
        if (this.entries.get(key) !== entry) {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
          return null;
        }
        entry.resolved = blobUrl;
        return blobUrl;
      })
      .catch(() => {
        entry.controller = null;
        entry.pending = null;
        return null;
      });
    entry.pending = request;
    return request;
  }

  getCached(noteRelativePath: string, rawSrc: string): string | null | undefined {
    const kind = isAllowedVaultImageSrc(rawSrc);
    if (!kind) return null;
    if (kind === "http") return rawSrc.trim();
    const key = `${noteRelativePath}\0${rawSrc}`;
    return this.entries.get(key)?.resolved;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.controller?.abort();
      if (entry.resolved) URL.revokeObjectURL(entry.resolved);
    }
    this.entries.clear();
  }
}

export interface VaultPreviewRuntime {
  readonly getNotePath: () => string;
  readonly onOpenWikiLink: (target: string) => void;
  readonly mediaCache: VaultMediaCache;
}

export const setVaultFocusedEffect = StateEffect.define<boolean>();
export const setVaultComposingEffect = StateEffect.define<boolean>();
export const setVaultFindEffect = StateEffect.define<{
  readonly matches: ReadonlyArray<VaultFindMatch>;
  readonly activeIndex: number;
}>();

function focusEditorAt(view: EditorView, pos: number): void {
  const safePos = Math.max(0, Math.min(pos, view.state.doc.length));
  view.dispatch({
    selection: EditorSelection.cursor(safePos),
    effects: setVaultFocusedEffect.of(true),
    scrollIntoView: true,
  });
  view.focus();
}

class VaultBulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-vault-bullet";
    span.textContent = "•";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

class VaultTaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultTaskCheckboxWidget &&
      other.checked === this.checked &&
      other.markerFrom === this.markerFrom &&
      other.markerTo === this.markerTo
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "cm-vault-task-checkbox";
    input.setAttribute("aria-label", this.checked ? "标记为未完成" : "标记为已完成");
    input.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    input.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const docLen = view.state.doc.length;
      if (this.markerFrom < 0 || this.markerTo > docLen) return;
      const current = view.state.doc.sliceString(this.markerFrom, this.markerTo);
      if (current.length !== 3 || current[0] !== "[" || current[2] !== "]") return;
      view.dispatch({
        changes: {
          from: this.markerFrom,
          to: this.markerTo,
          insert: this.checked ? "[ ]" : "[x]",
        },
        userEvent: "input",
      });
    });
    return input;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultWikiLinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly label: string,
    readonly from: number,
    readonly runtime: VaultPreviewRuntime,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultWikiLinkWidget &&
      other.target === this.target &&
      other.label === this.label &&
      other.from === this.from
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-vault-wikilink";
    button.dataset.vaultWikilink = this.target;
    button.textContent = this.label;
    button.title = `打开「${this.target}」（Option/Alt+点击编辑）`;
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.altKey) {
        focusEditorAt(view, this.from + 2);
        return;
      }
      this.runtime.onOpenWikiLink(this.target);
    });
    return button;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultAutolinkWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly from: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultAutolinkWidget &&
      other.url === this.url &&
      other.from === this.from
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const anchor = document.createElement("a");
    anchor.className = "cm-vault-link";
    anchor.textContent = this.url;
    anchor.href = isSafeExternalHttpUrl(this.url) ? this.url : "#";
    anchor.rel = "noopener noreferrer";
    anchor.target = "_blank";
    anchor.addEventListener("mousedown", (event) => {
      event.stopPropagation();
    });
    anchor.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.altKey) {
        focusEditorAt(view, this.from + 1);
        return;
      }
      if (isSafeExternalHttpUrl(this.url)) {
        window.open(this.url, "_blank", "noopener,noreferrer");
      }
    });
    return anchor;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultInlineMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly from: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultInlineMathWidget &&
      other.tex === this.tex &&
      other.from === this.from
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-vault-inline-math";
    span.dataset.vaultMath = "inline";
    span.innerHTML = renderSafeKatexHtml(this.tex, false);
    span.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, this.from + 1);
    });
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultDisplayMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly from: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultDisplayMathWidget &&
      other.tex === this.tex &&
      other.from === this.from
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-vault-display-math";
    wrapper.dataset.vaultMath = "display";
    wrapper.innerHTML = renderSafeKatexHtml(this.tex, true);
    wrapper.title = "点击编辑公式源码";
    wrapper.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, this.from);
    });
    return wrapper;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultHorizontalRuleWidget extends WidgetType {
  constructor(readonly from: number) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return other instanceof VaultHorizontalRuleWidget && other.from === this.from;
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-vault-hr-wrap";
    const hr = document.createElement("hr");
    hr.className = "cm-vault-hr";
    wrapper.appendChild(hr);
    wrapper.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, this.from);
    });
    return wrapper;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class VaultCodeBlockWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly code: string,
    readonly from: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultCodeBlockWidget &&
      other.language === this.language &&
      other.code === this.code &&
      other.from === this.from
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-vault-codeblock";
    container.dataset.vaultCodeblock = this.language || "plain";

    const header = document.createElement("div");
    header.className = "cm-vault-codeblock-header";

    const langBadge = document.createElement("span");
    langBadge.className = "cm-vault-codeblock-lang";
    langBadge.textContent = this.language || "text";
    header.appendChild(langBadge);

    const actions = document.createElement("div");
    actions.className = "cm-vault-codeblock-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "cm-vault-widget-btn";
    editBtn.textContent = "源码";
    editBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    editBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, this.from);
    });
    actions.appendChild(editBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "cm-vault-widget-btn cm-vault-widget-btn-copy min-w-[3.75rem]";
    copyBtn.textContent = "复制";
    copyBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    copyBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(this.code)
          .then(() => {
            copyBtn.textContent = "已复制";
            window.setTimeout(() => {
              copyBtn.textContent = "复制";
            }, 1200);
          })
          .catch(() => {});
      }
    });
    actions.appendChild(copyBtn);

    header.appendChild(actions);
    container.appendChild(header);

    const pre = document.createElement("pre");
    pre.className = "cm-vault-codeblock-pre";
    const codeEl = document.createElement("code");
    codeEl.textContent = this.code;
    pre.appendChild(codeEl);
    pre.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, this.from);
    });
    container.appendChild(pre);

    return container;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const imageMediaReleases = new WeakMap<HTMLElement, () => void>();

class VaultImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly title: string,
    readonly from: number,
    readonly block: boolean,
    readonly runtime: VaultPreviewRuntime,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof VaultImageWidget &&
      other.src === this.src &&
      other.alt === this.alt &&
      other.title === this.title &&
      other.from === this.from &&
      other.block === this.block
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = document.createElement(this.block ? "div" : "span");
    container.className = this.block ? "cm-vault-image-block" : "cm-vault-image-inline";
    container.dataset.vaultImage = this.src;

    const notePath = this.runtime.getNotePath();
    imageMediaReleases.set(container, this.runtime.mediaCache.retain(notePath, this.src));
    const cached = this.runtime.mediaCache.getCached(notePath, this.src);

    const renderFallback = () => {
      container.replaceChildren();
      const badge = document.createElement("span");
      badge.className = "cm-vault-image-fallback";
      badge.textContent = `图片：${this.alt || this.src}`;
      badge.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        focusEditorAt(view, this.from);
      });
      container.appendChild(badge);
    };

    const renderLoadingSkeleton = () => {
      container.replaceChildren();
      if (!this.block) {
        renderFallback();
        return;
      }
      const skeleton = document.createElement("div");
      skeleton.className = "cm-vault-image-skeleton min-h-[160px]";
      skeleton.dataset.testid = "vault-image-skeleton";
      const label = document.createElement("span");
      label.textContent = `正在加载图片：${this.alt || this.src}`;
      skeleton.appendChild(label);
      skeleton.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        focusEditorAt(view, this.from);
      });
      container.appendChild(skeleton);
    };

    const renderImage = (resolvedUrl: string) => {
      container.replaceChildren();
      const frame = document.createElement(this.block ? "figure" : "span");
      frame.className = "cm-vault-image-frame";

      const img = document.createElement("img");
      img.src = resolvedUrl;
      img.alt = this.alt;
      if (this.title) img.title = this.title;
      img.className = "cm-vault-image-el";
      img.addEventListener("error", () => {
        renderFallback();
      });
      img.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        focusEditorAt(view, this.from);
      });
      frame.appendChild(img);

      if (this.block && (this.alt || this.title)) {
        const caption = document.createElement("figcaption");
        caption.className = "cm-vault-image-caption";
        caption.textContent = this.title || this.alt;
        frame.appendChild(caption);
      }

      container.appendChild(frame);
    };

    if (cached) {
      renderImage(cached);
    } else if (cached === null) {
      renderFallback();
    } else {
      renderLoadingSkeleton();
      void this.runtime.mediaCache.resolve(notePath, this.src).then((resolved) => {
        if (!container.isConnected) return;
        if (resolved) {
          renderImage(resolved);
          view.requestMeasure();
        } else if (this.block) {
          renderFallback();
          view.requestMeasure();
        }
      });
    }

    return container;
  }

  override destroy(dom: HTMLElement): void {
    imageMediaReleases.get(dom)?.();
    imageMediaReleases.delete(dom);
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

interface FrontmatterDomState {
  from: number;
  to: number;
  entries: VaultPropertyEntry[];
  inputs: Map<string, HTMLInputElement>;
}

const frontmatterStates = new WeakMap<HTMLElement, FrontmatterDomState>();

class VaultFrontmatterWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly entries: ReadonlyArray<VaultPropertyEntry>,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    if (!(other instanceof VaultFrontmatterWidget)) return false;
    if (other.from !== this.from || other.to !== this.to) return false;
    if (other.entries.length !== this.entries.length) return false;
    return other.entries.every(
      (entry, index) =>
        entry.key === this.entries[index]?.key && entry.value === this.entries[index]?.value,
    );
  }

  private renderRows(container: HTMLElement, view: EditorView, state: FrontmatterDomState): void {
    container.replaceChildren();
    state.inputs.clear();

    const header = document.createElement("div");
    header.className = "cm-vault-props-header";

    const title = document.createElement("span");
    title.className = "cm-vault-props-title";
    title.textContent = "属性";
    header.appendChild(title);

    const sourceBtn = document.createElement("button");
    sourceBtn.type = "button";
    sourceBtn.className = "cm-vault-widget-btn";
    sourceBtn.textContent = "源码";
    sourceBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    sourceBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, state.from);
    });
    header.appendChild(sourceBtn);
    container.appendChild(header);

    const list = document.createElement("div");
    list.className = "cm-vault-props-list";

    state.entries.forEach((entry, index) => {
      const row = document.createElement("div");
      row.className = "cm-vault-props-row";

      const keyEl = document.createElement("span");
      keyEl.className = "cm-vault-props-key";
      keyEl.textContent = entry.key;
      row.appendChild(keyEl);

      const input = document.createElement("input");
      input.type = "text";
      input.value = entry.value;
      input.className = "cm-vault-props-input";
      input.setAttribute("aria-label", `属性 ${entry.key}`);
      const commitProperty = () => {
        const nextValue = input.value;
        if (!isSafeFlatFrontmatterEntry(entry.key, nextValue)) return;
        const nextEntries = state.entries.map((item, idx) =>
          idx === index ? { ...item, value: nextValue } : item,
        );
        const fullDoc = view.state.doc.toString();
        const updated = serializeFlatLeadingFrontmatter(fullDoc, nextEntries);
        if (updated === fullDoc) return;
        const nextLines = updated.split("\n");
        const nextRange = getLeadingFrontmatterRange(nextLines);
        if (!nextRange) return;
        const replacement = nextLines.slice(0, nextRange.endLine).join("\n");
        const clampedTo = Math.min(state.to, view.state.doc.length);
        state.entries = nextEntries;
        state.to = state.from + replacement.length;
        view.dispatch({
          changes: { from: state.from, to: clampedTo, insert: replacement },
          userEvent: "input",
        });
      };
      input.addEventListener("input", (event) => {
        if ((event as InputEvent).isComposing) return;
        commitProperty();
      });
      input.addEventListener("compositionend", () => {
        commitProperty();
      });
      state.inputs.set(entry.key, input);
      row.appendChild(input);
      list.appendChild(row);
    });

    container.appendChild(list);
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-vault-props-card";
    container.dataset.testid = "vault-properties-bar";
    const state: FrontmatterDomState = {
      from: this.from,
      to: this.to,
      entries: [...this.entries],
      inputs: new Map(),
    };
    frontmatterStates.set(container, state);
    this.renderRows(container, view, state);
    return container;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = frontmatterStates.get(dom);
    if (!state) return false;
    const sameKeys =
      state.entries.length === this.entries.length &&
      state.entries.every((item, idx) => item.key === this.entries[idx]?.key);
    state.from = this.from;
    state.to = this.to;
    state.entries = [...this.entries];
    if (!sameKeys) {
      this.renderRows(dom, view, state);
      return true;
    }
    for (const entry of this.entries) {
      const input = state.inputs.get(entry.key);
      if (input && document.activeElement !== input && input.value !== entry.value) {
        input.value = entry.value;
      }
    }
    return true;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

interface TableDomState {
  from: number;
  to: number;
  table: VaultGfmTable;
  inputs: Map<string, HTMLInputElement>;
}

const tableStates = new WeakMap<HTMLElement, TableDomState>();

class VaultTableWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly table: VaultGfmTable,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    if (!(other instanceof VaultTableWidget)) return false;
    if (other.from !== this.from || other.to !== this.to) return false;
    return serializeVaultGfmTable(other.table) === serializeVaultGfmTable(this.table);
  }

  private commitTable(view: EditorView, state: TableDomState, nextTable: VaultGfmTable): void {
    const serialized = serializeVaultGfmTable(nextTable, "\n");
    const clampedTo = Math.min(state.to, view.state.doc.length);
    if (state.from < 0 || state.from > clampedTo) return;
    state.table = nextTable;
    state.to = state.from + serialized.length;
    view.dispatch({
      changes: { from: state.from, to: clampedTo, insert: serialized },
      userEvent: "input",
    });
  }

  private renderTable(container: HTMLElement, view: EditorView, state: TableDomState): void {
    container.replaceChildren();
    state.inputs.clear();

    const toolbar = document.createElement("div");
    toolbar.className = "cm-vault-table-toolbar";

    const label = document.createElement("span");
    label.className = "cm-vault-table-label xtwork-tabular";
    label.textContent = `表格 · ${state.table.rows.length} 行 × ${state.table.headers.length} 列`;
    toolbar.appendChild(label);

    const actions = document.createElement("div");
    actions.className = "cm-vault-table-actions";

    const addRowBtn = document.createElement("button");
    addRowBtn.type = "button";
    addRowBtn.className = "cm-vault-widget-btn";
    addRowBtn.textContent = "+ 行";
    addRowBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.commitTable(view, state, addVaultTableRow(state.table));
    });
    actions.appendChild(addRowBtn);

    const addColBtn = document.createElement("button");
    addColBtn.type = "button";
    addColBtn.className = "cm-vault-widget-btn";
    addColBtn.textContent = "+ 列";
    addColBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.commitTable(view, state, addVaultTableColumn(state.table));
    });
    actions.appendChild(addColBtn);

    const sourceBtn = document.createElement("button");
    sourceBtn.type = "button";
    sourceBtn.className = "cm-vault-widget-btn";
    sourceBtn.textContent = "源码";
    sourceBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusEditorAt(view, state.from);
    });
    actions.appendChild(sourceBtn);

    toolbar.appendChild(actions);
    container.appendChild(toolbar);

    const scroller = document.createElement("div");
    scroller.className = "cm-vault-table-scroll";

    const tableEl = document.createElement("table");
    tableEl.className = "cm-vault-table";

    const thead = document.createElement("thead");
    const headerRow = document.createElement("tr");
    state.table.headers.forEach((headerText, colIndex) => {
      const th = document.createElement("th");
      const alignment = state.table.alignments[colIndex];
      if (alignment) th.style.textAlign = alignment;

      const cellWrap = document.createElement("div");
      cellWrap.className = "cm-vault-table-head-cell";

      const input = document.createElement("input");
      input.type = "text";
      input.value = headerText;
      input.className = "cm-vault-table-input cm-vault-table-input-header";
      input.setAttribute("aria-label", `表头 第 ${colIndex + 1} 列`);
      if (alignment) input.style.textAlign = alignment;
      input.addEventListener("input", (event) => {
        if ((event as InputEvent).isComposing) return;
        this.commitTable(view, state, updateVaultTableCell(state.table, -1, colIndex, input.value));
      });
      input.addEventListener("compositionend", () => {
        this.commitTable(view, state, updateVaultTableCell(state.table, -1, colIndex, input.value));
      });
      state.inputs.set(`h:${colIndex}`, input);
      cellWrap.appendChild(input);

      if (state.table.headers.length > 1) {
        const delColBtn = document.createElement("button");
        delColBtn.type = "button";
        delColBtn.className = "cm-vault-table-del-btn";
        delColBtn.textContent = "×";
        delColBtn.title = "删除该列";
        delColBtn.setAttribute("aria-label", `删除第 ${colIndex + 1} 列`);
        delColBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.commitTable(view, state, removeVaultTableColumn(state.table, colIndex));
        });
        cellWrap.appendChild(delColBtn);
      }

      th.appendChild(cellWrap);
      headerRow.appendChild(th);
    });

    if (state.table.rows.length > 1) {
      const actionTh = document.createElement("th");
      actionTh.className = "cm-vault-table-row-action-col";
      headerRow.appendChild(actionTh);
    }

    thead.appendChild(headerRow);
    tableEl.appendChild(thead);

    const tbody = document.createElement("tbody");
    state.table.rows.forEach((row, rowIndex) => {
      const tr = document.createElement("tr");
      state.table.headers.forEach((_, colIndex) => {
        const td = document.createElement("td");
        const alignment = state.table.alignments[colIndex];
        if (alignment) td.style.textAlign = alignment;

        const input = document.createElement("input");
        input.type = "text";
        input.value = row[colIndex] ?? "";
        input.className = "cm-vault-table-input";
        input.setAttribute("aria-label", `表格 第 ${rowIndex + 1} 行 第 ${colIndex + 1} 列`);
        if (alignment) input.style.textAlign = alignment;
        input.addEventListener("input", (event) => {
          if ((event as InputEvent).isComposing) return;
          this.commitTable(
            view,
            state,
            updateVaultTableCell(state.table, rowIndex, colIndex, input.value),
          );
        });
        input.addEventListener("compositionend", () => {
          this.commitTable(
            view,
            state,
            updateVaultTableCell(state.table, rowIndex, colIndex, input.value),
          );
        });
        state.inputs.set(`${rowIndex}:${colIndex}`, input);
        td.appendChild(input);
        tr.appendChild(td);
      });

      if (state.table.rows.length > 1) {
        const actionTd = document.createElement("td");
        actionTd.className = "cm-vault-table-row-action-col";
        const delRowBtn = document.createElement("button");
        delRowBtn.type = "button";
        delRowBtn.className = "cm-vault-table-del-btn";
        delRowBtn.textContent = "×";
        delRowBtn.title = "删除该行";
        delRowBtn.setAttribute("aria-label", `删除第 ${rowIndex + 1} 行`);
        delRowBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.commitTable(view, state, removeVaultTableRow(state.table, rowIndex));
        });
        actionTd.appendChild(delRowBtn);
        tr.appendChild(actionTd);
      }

      tbody.appendChild(tr);
    });

    tableEl.appendChild(tbody);
    scroller.appendChild(tableEl);
    container.appendChild(scroller);
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-vault-table-card";
    container.dataset.testid = "vault-table-widget";
    const state: TableDomState = {
      from: this.from,
      to: this.to,
      table: this.table,
      inputs: new Map(),
    };
    tableStates.set(container, state);
    this.renderTable(container, view, state);
    return container;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = tableStates.get(dom);
    if (!state) return false;
    const sameShape =
      state.table.headers.length === this.table.headers.length &&
      state.table.rows.length === this.table.rows.length;
    state.from = this.from;
    state.to = this.to;
    state.table = this.table;
    if (!sameShape) {
      this.renderTable(dom, view, state);
      return true;
    }
    this.table.headers.forEach((value, colIdx) => {
      const input = state.inputs.get(`h:${colIdx}`);
      if (input && document.activeElement !== input && input.value !== value) {
        input.value = value;
      }
    });
    this.table.rows.forEach((row, rowIdx) => {
      row.forEach((value, colIdx) => {
        const input = state.inputs.get(`${rowIdx}:${colIdx}`);
        if (input && document.activeElement !== input && input.value !== value) {
          input.value = value;
        }
      });
    });
    return true;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

interface DecoEntry {
  readonly from: number;
  readonly to: number;
  readonly deco: Decoration;
}

interface CharRange {
  readonly from: number;
  readonly to: number;
}

interface VaultLiveFieldValue {
  readonly focused: boolean;
  readonly composing: boolean;
  readonly decorations: DecorationSet;
  readonly atomicRanges: DecorationSet;
}

function getActiveLineNumbers(state: EditorState, focused: boolean): Set<number> {
  const active = new Set<number>();
  if (!focused) return active;
  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from).number;
    const endLine = state.doc.lineAt(range.to).number;
    for (let line = startLine; line <= endLine; line += 1) {
      active.add(line);
    }
  }
  return active;
}

function rangeIntersectsActiveLines(
  activeLines: ReadonlySet<number>,
  startLine: number,
  endLine: number,
): boolean {
  for (let line = startLine; line <= endLine; line += 1) {
    if (activeLines.has(line)) return true;
  }
  return false;
}

function overlapsCharRanges(ranges: ReadonlyArray<CharRange>, from: number, to: number): boolean {
  return ranges.some((range) => from < range.to && to > range.from);
}

function isInsideSkippedInlineNode(node: SyntaxNode | null, skipImages: boolean): boolean {
  let cursor = node;
  while (cursor) {
    if (cursor.name === "Image") {
      if (skipImages) return true;
    } else if (SKIP_INLINE_ANCESTORS.has(cursor.name)) {
      return true;
    }
    if (cursor.name === "Link" && cursor.getChild("URL") !== null) return true;
    cursor = cursor.parent;
  }
  return false;
}

function rangeIntersectsLineSet(
  lines: ReadonlySet<number>,
  startLine: number,
  endLine: number,
): boolean {
  for (let line = startLine; line <= endLine; line += 1) {
    if (lines.has(line)) return true;
  }
  return false;
}

function buildLiveDecorations(
  state: EditorState,
  focused: boolean,
  runtime: VaultPreviewRuntime,
): { readonly decorations: DecorationSet; readonly atomicRanges: DecorationSet } {
  const doc = state.doc;
  const activeLines = getActiveLineNumbers(state, focused);
  const entries: DecoEntry[] = [];
  const atomicEntries: DecoEntry[] = [];
  const blockedLines = new Set<number>();
  const rawBlockLines = new Set<number>();
  const inlineReplaceRanges: CharRange[] = [];

  const addDeco = (from: number, to: number, deco: Decoration) => {
    if (from < 0 || to < from || to > doc.length) return;
    entries.push({ from, to, deco });
  };

  const addInlineReplace = (from: number, to: number, deco: Decoration) => {
    if (from < 0 || to <= from || to > doc.length) return;
    if (overlapsCharRanges(inlineReplaceRanges, from, to)) return;
    inlineReplaceRanges.push({ from, to });
    entries.push({ from, to, deco });
    atomicEntries.push({ from, to, deco });
  };

  const markBlockedLines = (startLine: number, endLine: number) => {
    for (let line = startLine; line <= endLine; line += 1) {
      blockedLines.add(line);
    }
  };

  const markRawBlockLines = (startLine: number, endLine: number) => {
    for (let line = startLine; line <= endLine; line += 1) {
      rawBlockLines.add(line);
    }
  };

  const tree = syntaxTree(state);

  const allLines: string[] = [];
  for (let lineNo = 1; lineNo <= doc.lines; lineNo += 1) {
    allLines.push(doc.line(lineNo).text);
  }

  let frontmatterEndLine = 0;
  const frontmatterRange = getLeadingFrontmatterRange(allLines);
  if (frontmatterRange) {
    frontmatterEndLine = frontmatterRange.endLine;
    const flatFrontmatter = getLeadingFrontmatter(allLines);
    const activeInFm = rangeIntersectsActiveLines(activeLines, 1, frontmatterEndLine);
    if (flatFrontmatter && !activeInFm) {
      const from = doc.line(1).from;
      const to = doc.line(frontmatterEndLine).to;
      addDeco(
        from,
        to,
        Decoration.replace({
          widget: new VaultFrontmatterWidget(from, to, flatFrontmatter.entries),
          block: true,
        }),
      );
      markBlockedLines(1, frontmatterEndLine);
    } else {
      markRawBlockLines(1, frontmatterEndLine);
      for (let lineNo = 1; lineNo <= frontmatterEndLine; lineNo += 1) {
        const line = doc.line(lineNo);
        addDeco(line.from, line.from, Decoration.line({ class: "cm-vault-frontmatter-raw" }));
      }
    }
  }

  for (let lineNo = frontmatterEndLine + 1; lineNo <= doc.lines; lineNo += 1) {
    if (blockedLines.has(lineNo) || rawBlockLines.has(lineNo)) continue;
    const lineText = allLines[lineNo - 1] ?? "";

    const fenceMatch = lineText.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const fenceChar = marker[0]!;
      const infoRaw = fenceMatch[3] ?? "";
      if (fenceChar === "`" && infoRaw.includes("`")) {
        continue;
      }
      const fenceLen = marker.length;
      const language = infoRaw.trim().split(/\s+/)[0] ?? "";
      let closeLineNo = -1;
      for (let scan = lineNo + 1; scan <= doc.lines; scan += 1) {
        const scanText = (allLines[scan - 1] ?? "").trim();
        if (scanText.length >= fenceLen && [...scanText].every((ch) => ch === fenceChar)) {
          closeLineNo = scan;
          break;
        }
      }
      const endLineNo = closeLineNo > 0 ? closeLineNo : doc.lines;
      const isActive = rangeIntersectsActiveLines(activeLines, lineNo, endLineNo);
      if (closeLineNo > 0 && !isActive) {
        const from = doc.line(lineNo).from;
        const to = doc.line(endLineNo).to;
        const codeText = allLines.slice(lineNo, closeLineNo - 1).join("\n");
        addDeco(
          from,
          to,
          Decoration.replace({
            widget: new VaultCodeBlockWidget(language, codeText, from),
            block: true,
          }),
        );
        markBlockedLines(lineNo, endLineNo);
      } else {
        markRawBlockLines(lineNo, endLineNo);
        for (let scan = lineNo; scan <= endLineNo; scan += 1) {
          const codeLine = doc.line(scan);
          addDeco(codeLine.from, codeLine.from, Decoration.line({ class: "cm-vault-codeblock-line" }));
        }
      }
      lineNo = endLineNo;
      continue;
    }

    const closingMath = getDisplayMathClosingDelimiter(lineText);
    if (closingMath) {
      let closeLineNo = -1;
      for (let scan = lineNo + 1; scan <= doc.lines; scan += 1) {
        if ((allLines[scan - 1] ?? "").trim() === closingMath) {
          closeLineNo = scan;
          break;
        }
      }
      if (closeLineNo > 0) {
        const isActive = rangeIntersectsActiveLines(activeLines, lineNo, closeLineNo);
        if (!isActive) {
          const from = doc.line(lineNo).from;
          const to = doc.line(closeLineNo).to;
          const tex = allLines.slice(lineNo, closeLineNo - 1).join("\n").trim();
          if (tex) {
            addDeco(
              from,
              to,
              Decoration.replace({
                widget: new VaultDisplayMathWidget(tex, from),
                block: true,
              }),
            );
            markBlockedLines(lineNo, closeLineNo);
          }
        } else {
          markRawBlockLines(lineNo, closeLineNo);
        }
        lineNo = closeLineNo;
        continue;
      }
    }

    const trimmedLine = lineText.trim();
    const singleDollar = trimmedLine.match(SINGLE_LINE_DISPLAY_MATH_RE);
    const singleBracket = singleDollar ? null : trimmedLine.match(SINGLE_LINE_BRACKET_MATH_RE);
    const singleMathTex = (singleDollar?.[1] ?? singleBracket?.[1] ?? "").trim();
    if (singleMathTex) {
      if (!activeLines.has(lineNo)) {
        const line = doc.line(lineNo);
        addDeco(
          line.from,
          line.to,
          Decoration.replace({
            widget: new VaultDisplayMathWidget(singleMathTex, line.from),
            block: true,
          }),
        );
        markBlockedLines(lineNo, lineNo);
      } else {
        markRawBlockLines(lineNo, lineNo);
      }
      continue;
    }

    if (lineNo + 1 <= doc.lines && lineText.includes("|") && isVaultTableSeparator(allLines[lineNo] ?? "")) {
      let endLineNo = lineNo + 1;
      while (endLineNo + 1 <= doc.lines) {
        const nextText = (allLines[endLineNo] ?? "").trim();
        if (!nextText || !nextText.includes("|")) break;
        endLineNo += 1;
      }
      const tableSource = allLines.slice(lineNo - 1, endLineNo).join("\n");
      const parsedTable = parseVaultGfmTable(tableSource);
      if (parsedTable) {
        const isActive = rangeIntersectsActiveLines(activeLines, lineNo, endLineNo);
        if (!isActive) {
          const from = doc.line(lineNo).from;
          const to = doc.line(endLineNo).to;
          addDeco(
            from,
            to,
            Decoration.replace({
              widget: new VaultTableWidget(from, to, parsedTable),
              block: true,
            }),
          );
          markBlockedLines(lineNo, endLineNo);
        } else {
          markRawBlockLines(lineNo, endLineNo);
          for (let scan = lineNo; scan <= endLineNo; scan += 1) {
            const tableLine = doc.line(scan);
            addDeco(tableLine.from, tableLine.from, Decoration.line({ class: "cm-vault-table-raw" }));
          }
        }
        lineNo = endLineNo;
        continue;
      }
    }

    if (HR_LINE_RE.test(lineText) && !activeLines.has(lineNo)) {
      const line = doc.line(lineNo);
      if (tree.resolveInner(line.from, 1).name === "HorizontalRule") {
        addDeco(
          line.from,
          line.to,
          Decoration.replace({
            widget: new VaultHorizontalRuleWidget(line.from),
            block: true,
          }),
        );
        markBlockedLines(lineNo, lineNo);
        continue;
      }
    }

    if (!activeLines.has(lineNo) && trimmedLine.startsWith("![")) {
      const previews = findInlineVaultPreviews(lineText);
      const onlyPreview = previews.length === 1 ? previews[0] : null;
      if (
        onlyPreview &&
        onlyPreview.kind === "image" &&
        lineText.slice(0, onlyPreview.from).trim().length === 0 &&
        lineText.slice(onlyPreview.to).trim().length === 0
      ) {
        const line = doc.line(lineNo);
        addDeco(
          line.from,
          line.to,
          Decoration.replace({
            widget: new VaultImageWidget(
              onlyPreview.src,
              onlyPreview.alt,
              onlyPreview.title,
              line.from,
              true,
              runtime,
            ),
            block: true,
          }),
        );
        markBlockedLines(lineNo, lineNo);
        continue;
      }
    }
  }

  for (let lineNo = frontmatterEndLine + 1; lineNo <= doc.lines; lineNo += 1) {
    if (blockedLines.has(lineNo) || rawBlockLines.has(lineNo)) continue;
    const line = doc.line(lineNo);
    const lineActive = activeLines.has(lineNo);

    WIKILINK_RE.lastIndex = 0;
    let wikiMatch: RegExpExecArray | null;
    while ((wikiMatch = WIKILINK_RE.exec(line.text)) !== null) {
      const from = line.from + wikiMatch.index;
      const to = from + wikiMatch[0]!.length;
      const target = (wikiMatch[1] ?? "").trim();
      const label = (wikiMatch[2] ?? "").trim() || target;
      if (!target) continue;
      if (isInsideSkippedInlineNode(tree.resolveInner(from, 1), true)) continue;
      if (!lineActive) {
        addInlineReplace(
          from,
          to,
          Decoration.replace({
            widget: new VaultWikiLinkWidget(target, label, from, runtime),
          }),
        );
      } else {
        addDeco(from, to, Decoration.mark({ class: "cm-vault-wikilink-source" }));
      }
    }

    if (lineActive) continue;

    const inlinePreviews = findInlineVaultPreviews(line.text);
    for (const preview of inlinePreviews) {
      const from = line.from + preview.from;
      const to = line.from + preview.to;
      if (isInsideSkippedInlineNode(tree.resolveInner(from, 1), preview.kind !== "image")) {
        continue;
      }
      if (preview.kind === "math") {
        addInlineReplace(
          from,
          to,
          Decoration.replace({
            widget: new VaultInlineMathWidget(preview.content, from),
          }),
        );
      } else if (preview.kind === "autolink" && isSafeExternalHttpUrl(preview.content)) {
        addInlineReplace(
          from,
          to,
          Decoration.replace({
            widget: new VaultAutolinkWidget(preview.content, from),
          }),
        );
      } else if (preview.kind === "image") {
        addInlineReplace(
          from,
          to,
          Decoration.replace({
            widget: new VaultImageWidget(
              preview.src,
              preview.alt,
              preview.title,
              from,
              false,
              runtime,
            ),
          }),
        );
      }
    }
  }

  const headingLineNumbers = new Set<number>();
  const quoteLineNumbers = new Set<number>();

  tree.iterate({
    enter(nodeRef) {
      const { name, from, to, node } = nodeRef;
      if (name === "Document") return;
      if (name === "FencedCode" || name === "CodeBlock" || name === "Table" || name === "Image") {
        return false;
      }
      if (from >= doc.length) return;
      const startLine = doc.lineAt(from);
      const endLine = doc.lineAt(Math.max(from, to - 1));
      if (
        startLine.number <= frontmatterEndLine ||
        rangeIntersectsLineSet(blockedLines, startLine.number, endLine.number) ||
        rangeIntersectsLineSet(rawBlockLines, startLine.number, endLine.number)
      ) {
        return;
      }

      const lineActive = rangeIntersectsActiveLines(activeLines, startLine.number, endLine.number);

      if (name.startsWith("ATXHeading")) {
        const level = Number(name.slice("ATXHeading".length));
        if (level >= 1 && level <= 6 && !headingLineNumbers.has(startLine.number)) {
          headingLineNumbers.add(startLine.number);
          addDeco(
            startLine.from,
            startLine.from,
            Decoration.line({ class: `cm-vault-h${level}` }),
          );
        }
        return;
      }

      if (name === "HeaderMark") {
        if (!lineActive) {
          const hideEnd =
            to < startLine.to && doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          addInlineReplace(from, hideEnd, Decoration.replace({}));
        } else {
          addDeco(from, to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
        }
        return;
      }

      if (name === "Blockquote") {
        for (let lineNo = startLine.number; lineNo <= endLine.number; lineNo += 1) {
          if (blockedLines.has(lineNo) || rawBlockLines.has(lineNo) || quoteLineNumbers.has(lineNo)) {
            continue;
          }
          quoteLineNumbers.add(lineNo);
          const qLine = doc.line(lineNo);
          addDeco(qLine.from, qLine.from, Decoration.line({ class: "cm-vault-blockquote" }));
        }
        return;
      }

      if (name === "QuoteMark") {
        if (!lineActive) {
          const hideEnd =
            to < startLine.to && doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          addInlineReplace(from, hideEnd, Decoration.replace({}));
        } else {
          addDeco(from, to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
        }
        return;
      }

      if (name === "ListItem") {
        const listMark = node.getChild("ListMark");
        const taskNode = node.getChild("Task");
        const taskMarker = taskNode?.getChild("TaskMarker") ?? null;
        if (listMark && taskMarker) {
          const markerText = doc.sliceString(taskMarker.from, taskMarker.to);
          const checked = markerText.toLowerCase() === "[x]";
          addDeco(startLine.from, startLine.from, Decoration.line({ class: "cm-vault-task-line" }));
          if (!lineActive) {
            addInlineReplace(
              listMark.from,
              taskMarker.to,
              Decoration.replace({
                widget: new VaultTaskCheckboxWidget(checked, taskMarker.from, taskMarker.to),
              }),
            );
          } else {
            addDeco(listMark.from, taskMarker.to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
          }
          if (checked && taskMarker.to + 1 < startLine.to) {
            addDeco(
              taskMarker.to + 1,
              startLine.to,
              Decoration.mark({ class: "cm-vault-task-done" }),
            );
          }
          return;
        }
        if (listMark && node.parent?.name === "BulletList") {
          addDeco(startLine.from, startLine.from, Decoration.line({ class: "cm-vault-list-line" }));
          if (!lineActive) {
            addInlineReplace(
              listMark.from,
              listMark.to,
              Decoration.replace({ widget: new VaultBulletWidget() }),
            );
          } else {
            addDeco(listMark.from, listMark.to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
          }
        }
        return;
      }

      if (overlapsCharRanges(inlineReplaceRanges, from, to)) {
        return;
      }

      if (name === "StrongEmphasis") {
        addDeco(from, to, Decoration.mark({ class: "cm-vault-strong" }));
        return;
      }

      if (name === "Emphasis") {
        addDeco(from, to, Decoration.mark({ class: "cm-vault-em" }));
        return;
      }

      if (name === "Strikethrough") {
        addDeco(from, to, Decoration.mark({ class: "cm-vault-strike" }));
        return;
      }

      if (name === "InlineCode") {
        addDeco(from, to, Decoration.mark({ class: "cm-vault-inline-code" }));
        return;
      }

      if (name === "EmphasisMark" || name === "StrikethroughMark" || name === "CodeMark") {
        if (!lineActive) {
          addInlineReplace(from, to, Decoration.replace({}));
        } else {
          addDeco(from, to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
        }
        return;
      }

      if (name === "Link") {
        const urlNode = node.getChild("URL");
        if (!urlNode) return;
        const rawUrl = doc.sliceString(urlNode.from, urlNode.to).replace(/^<|>$/g, "");
        const safeHref = isSafeExternalHttpUrl(rawUrl) ? rawUrl : "";
        let openBracketEnd = from + 1;
        let closeBracketStart = urlNode.from - 2;
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "LinkMark") {
            const text = doc.sliceString(child.from, child.to);
            if (text === "[") openBracketEnd = child.to;
            if (text === "]") {
              closeBracketStart = child.from;
              break;
            }
          }
        }
        if (closeBracketStart > openBracketEnd) {
          addDeco(
            openBracketEnd,
            closeBracketStart,
            Decoration.mark({
              class: "cm-vault-link",
              ...(safeHref ? { attributes: { "data-vault-href": safeHref } } : {}),
            }),
          );
          if (!lineActive) {
            addInlineReplace(from, openBracketEnd, Decoration.replace({}));
            addInlineReplace(closeBracketStart, to, Decoration.replace({}));
          } else {
            addDeco(from, openBracketEnd, Decoration.mark({ class: "cm-vault-syntax-mark" }));
            addDeco(closeBracketStart, to, Decoration.mark({ class: "cm-vault-syntax-mark" }));
          }
        }
      }
    },
  });

  entries.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const decoBuilder = new RangeSetBuilder<Decoration>();
  for (const item of entries) {
    decoBuilder.add(item.from, item.to, item.deco);
  }

  atomicEntries.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const atomicBuilder = new RangeSetBuilder<Decoration>();
  for (const item of atomicEntries) {
    atomicBuilder.add(item.from, item.to, item.deco);
  }

  return {
    decorations: decoBuilder.finish(),
    atomicRanges: atomicBuilder.finish(),
  };
}

interface VaultInteractionState {
  readonly focused: boolean;
  readonly composing: boolean;
}

export const vaultInteractionField = StateField.define<VaultInteractionState>({
  create() {
    return { focused: false, composing: false };
  },
  update(value, tr) {
    let focused = value.focused;
    let composing = value.composing;
    for (const effect of tr.effects) {
      if (effect.is(setVaultFocusedEffect)) focused = effect.value;
      if (effect.is(setVaultComposingEffect)) composing = effect.value;
    }
    if (focused === value.focused && composing === value.composing) return value;
    return { focused, composing };
  },
});

export function createVaultInteractionExtension(): Extension {
  return [
    vaultInteractionField,
    EditorView.domEventHandlers({
      focus(_event, view) {
        view.dispatch({ effects: setVaultFocusedEffect.of(true) });
      },
      blur(_event, view) {
        view.dispatch({
          effects: [setVaultFocusedEffect.of(false), setVaultComposingEffect.of(false)],
        });
      },
      compositionstart(_event, view) {
        view.dispatch({ effects: setVaultComposingEffect.of(true) });
      },
      compositionend(_event, view) {
        view.dispatch({ effects: setVaultComposingEffect.of(false) });
      },
    }),
  ];
}

export function createVaultSourceModeExtension(): Extension {
  return EditorView.theme({
    ".cm-content": {
      fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, monospace)",
      fontSize: "13.5px",
      lineHeight: "1.7",
    },
  });
}

export function createVaultLivePreviewExtension(runtime: VaultPreviewRuntime): Extension {
  const liveField = StateField.define<VaultLiveFieldValue>({
    create(state) {
      const interaction = state.field(vaultInteractionField);
      const built = buildLiveDecorations(state, interaction.focused, runtime);
      return {
        focused: interaction.focused,
        composing: interaction.composing,
        decorations: built.decorations,
        atomicRanges: built.atomicRanges,
      };
    },
    update(value, tr) {
      const interaction = tr.state.field(vaultInteractionField);
      const focusChanged = interaction.focused !== value.focused;
      const composingChanged = interaction.composing !== value.composing;

      if (interaction.composing && !focusChanged) {
        return {
          focused: interaction.focused,
          composing: true,
          decorations: tr.docChanged ? value.decorations.map(tr.changes) : value.decorations,
          atomicRanges: tr.docChanged ? value.atomicRanges.map(tr.changes) : value.atomicRanges,
        };
      }

      const syntaxTreeChanged = syntaxTree(tr.startState) !== syntaxTree(tr.state);
      const shouldRebuild = shouldRebuildSyntaxDecorations({
        documentChanged: tr.docChanged,
        selectionChanged: Boolean(tr.selection),
        focusChanged,
        syntaxTreeChanged,
        modeChanged: false,
        composingChanged,
      });

      if (!shouldRebuild) return value;
      const built = buildLiveDecorations(tr.state, interaction.focused, runtime);
      return {
        focused: interaction.focused,
        composing: interaction.composing,
        decorations: built.decorations,
        atomicRanges: built.atomicRanges,
      };
    },
    provide(field) {
      return [
        EditorView.decorations.from(field, (value) => value.decorations),
        EditorView.atomicRanges.of((view) => view.state.field(field).atomicRanges),
      ];
    },
  });

  const linkHandler = EditorView.domEventHandlers({
    click(event) {
      if (!(event.metaKey || event.ctrlKey)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const linkEl = target?.closest<HTMLElement>("[data-vault-href]");
      const href = linkEl?.dataset.vaultHref ?? "";
      if (href && isSafeExternalHttpUrl(href)) {
        event.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
      }
    },
  });

  return [liveField, linkHandler];
}

export const vaultFindField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = tr.docChanged ? decorations.map(tr.changes) : decorations;
    for (const effect of tr.effects) {
      if (effect.is(setVaultFindEffect)) {
        const { matches, activeIndex } = effect.value;
        const builder = new RangeSetBuilder<Decoration>();
        const docLen = tr.state.doc.length;
        matches.forEach((match, index) => {
          if (match.from < 0 || match.to <= match.from || match.to > docLen) return;
          builder.add(
            match.from,
            match.to,
            Decoration.mark({
              class: index === activeIndex ? "cm-vault-find-active" : "cm-vault-find-match",
            }),
          );
        });
        next = builder.finish();
      }
    }
    return next;
  },
  provide(field) {
    return EditorView.decorations.from(field);
  },
});

const vaultHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "700", color: "var(--foreground)" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through", opacity: "0.7" },
  { tag: tags.link, color: "var(--primary)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--muted-foreground)" },
  { tag: tags.monospace, fontFamily: "var(--font-mono, ui-monospace, monospace)" },
  { tag: tags.quote, color: "var(--muted-foreground)" },
  { tag: tags.processingInstruction, color: "var(--muted-foreground)", opacity: "0.65" },
  { tag: tags.meta, color: "var(--muted-foreground)" },
  { tag: tags.keyword, color: "var(--primary)" },
  { tag: tags.string, color: "var(--foreground)" },
]);

export function createVaultHighlightExtension(): Extension {
  return syntaxHighlighting(vaultHighlightStyle);
}

export function createVaultEditorTheme(): Extension {
  return EditorView.theme({
    "&": {
      backgroundColor: "transparent",
      color: "var(--foreground)",
      fontSize: "15px",
      lineHeight: "1.75",
      fontFamily: "var(--font-sans, system-ui, -apple-system, sans-serif)",
      height: "100%",
    },
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-scroller": {
      overflow: "visible",
      fontFamily: "inherit",
    },
    ".cm-content": {
      minHeight: "440px",
      paddingTop: "4px",
      paddingBottom: "140px",
      paddingLeft: "0",
      paddingRight: "0",
      caretColor: "var(--primary)",
    },
    ".cm-line": {
      padding: "1px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--primary)",
      borderLeftWidth: "2px",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "color-mix(in srgb, var(--primary) 24%, transparent)",
    },
    ".cm-activeLine": {
      backgroundColor: "color-mix(in srgb, var(--foreground) 3%, transparent)",
      borderRadius: "4px",
    },
    ".cm-placeholder": {
      color: "var(--muted-foreground)",
      opacity: "0.65",
    },
    ".cm-vault-h1": {
      fontSize: "1.875rem",
      fontWeight: "700",
      lineHeight: "1.3",
      letterSpacing: "-0.02em",
      paddingTop: "0.5em",
      paddingBottom: "0.2em",
    },
    ".cm-vault-h2": {
      fontSize: "1.5rem",
      fontWeight: "700",
      lineHeight: "1.35",
      letterSpacing: "-0.015em",
      paddingTop: "0.45em",
      paddingBottom: "0.15em",
    },
    ".cm-vault-h3": {
      fontSize: "1.25rem",
      fontWeight: "600",
      lineHeight: "1.4",
      paddingTop: "0.35em",
      paddingBottom: "0.1em",
    },
    ".cm-vault-h4": {
      fontSize: "1.1rem",
      fontWeight: "600",
      lineHeight: "1.45",
      paddingTop: "0.25em",
    },
    ".cm-vault-h5": {
      fontSize: "1rem",
      fontWeight: "600",
      lineHeight: "1.5",
    },
    ".cm-vault-h6": {
      fontSize: "0.9rem",
      fontWeight: "600",
      color: "var(--muted-foreground)",
      lineHeight: "1.5",
    },
    ".cm-vault-blockquote": {
      borderLeft: "3px solid color-mix(in srgb, var(--primary) 55%, var(--border))",
      paddingLeft: "0.9rem",
      marginLeft: "0.15rem",
      color: "var(--muted-foreground)",
      backgroundColor: "color-mix(in srgb, var(--muted) 45%, transparent)",
      borderRadius: "0 4px 4px 0",
    },
    ".cm-vault-list-line, .cm-vault-task-line": {
      paddingLeft: "0.25rem",
    },
    ".cm-vault-bullet": {
      display: "inline-block",
      width: "1.15em",
      textAlign: "center",
      color: "var(--muted-foreground)",
      fontWeight: "700",
      userSelect: "none",
    },
    ".cm-vault-task-checkbox": {
      width: "14px",
      height: "14px",
      marginRight: "0.45em",
      verticalAlign: "middle",
      accentColor: "var(--primary)",
      cursor: "pointer",
    },
    ".cm-vault-task-done": {
      textDecoration: "line-through",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-strong": {
      fontWeight: "700",
    },
    ".cm-vault-em": {
      fontStyle: "italic",
    },
    ".cm-vault-strike": {
      textDecoration: "line-through",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-inline-code": {
      fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, monospace)",
      fontSize: "0.875em",
      backgroundColor: "color-mix(in srgb, var(--foreground) 7%, transparent)",
      border: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      borderRadius: "4px",
      padding: "0.08em 0.35em",
    },
    ".cm-vault-syntax-mark": {
      color: "var(--muted-foreground)",
      opacity: "0.55",
    },
    ".cm-vault-link": {
      color: "var(--primary)",
      textDecoration: "underline",
      textUnderlineOffset: "3px",
      cursor: "pointer",
    },
    ".cm-vault-wikilink": {
      display: "inline",
      padding: "0 3px",
      margin: "0 1px",
      borderRadius: "4px",
      border: "none",
      backgroundColor: "color-mix(in srgb, var(--primary) 10%, transparent)",
      color: "var(--primary)",
      textDecoration: "underline",
      textDecorationColor: "color-mix(in srgb, var(--primary) 55%, transparent)",
      textUnderlineOffset: "3px",
      font: "inherit",
      cursor: "pointer",
    },
    ".cm-vault-wikilink:hover": {
      backgroundColor: "color-mix(in srgb, var(--primary) 18%, transparent)",
    },
    ".cm-vault-wikilink-source": {
      color: "var(--primary)",
    },
    ".cm-vault-inline-math": {
      display: "inline-block",
      padding: "0 2px",
      cursor: "pointer",
    },
    ".cm-vault-display-math": {
      margin: "0.75rem 0",
      padding: "0.75rem 1rem",
      borderRadius: "8px",
      backgroundColor: "color-mix(in srgb, var(--muted) 55%, transparent)",
      border: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      overflowX: "auto",
      textAlign: "center",
      cursor: "pointer",
    },
    ".cm-vault-hr-wrap": {
      padding: "0.75rem 0",
      cursor: "pointer",
    },
    ".cm-vault-hr": {
      border: "none",
      borderTop: "1px solid color-mix(in srgb, var(--foreground) 16%, transparent)",
      margin: "0",
    },
    ".cm-vault-codeblock": {
      margin: "0.75rem 0",
      borderRadius: "8px",
      border: "1px solid color-mix(in srgb, var(--foreground) 12%, transparent)",
      backgroundColor: "color-mix(in srgb, var(--muted) 65%, var(--card))",
      overflow: "hidden",
    },
    ".cm-vault-codeblock-header": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "6px 10px",
      borderBottom: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      fontSize: "11px",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-codeblock-lang": {
      fontFamily: "var(--font-mono, ui-monospace, monospace)",
      textTransform: "lowercase",
      fontWeight: "600",
    },
    ".cm-vault-codeblock-actions": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
    },
    ".cm-vault-codeblock-pre": {
      margin: "0",
      padding: "12px 14px",
      overflowX: "auto",
      fontFamily: "var(--font-mono, ui-monospace, monospace)",
      fontSize: "13px",
      lineHeight: "1.6",
      color: "var(--foreground)",
      cursor: "text",
    },
    ".cm-vault-codeblock-line": {
      fontFamily: "var(--font-mono, ui-monospace, monospace)",
      fontSize: "13px",
      backgroundColor: "color-mix(in srgb, var(--muted) 65%, transparent)",
      paddingLeft: "10px",
      paddingRight: "10px",
    },
    ".cm-vault-frontmatter-raw": {
      fontFamily: "var(--font-mono, ui-monospace, monospace)",
      fontSize: "12.5px",
      color: "var(--muted-foreground)",
      backgroundColor: "color-mix(in srgb, var(--muted) 45%, transparent)",
      paddingLeft: "10px",
      paddingRight: "10px",
    },
    ".cm-vault-props-card": {
      margin: "0 0 1rem 0",
      padding: "10px 12px",
      borderRadius: "8px",
      border: "1px solid color-mix(in srgb, var(--foreground) 12%, transparent)",
      backgroundColor: "color-mix(in srgb, var(--muted) 45%, var(--card))",
      fontSize: "12px",
    },
    ".cm-vault-props-header": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: "8px",
    },
    ".cm-vault-props-title": {
      fontSize: "11px",
      fontWeight: "600",
      letterSpacing: "0.04em",
      textTransform: "uppercase",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-props-list": {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    },
    ".cm-vault-props-row": {
      display: "grid",
      gridTemplateColumns: "120px minmax(0, 1fr)",
      alignItems: "center",
      gap: "8px",
    },
    ".cm-vault-props-key": {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      color: "var(--muted-foreground)",
      fontWeight: "500",
    },
    ".cm-vault-props-input": {
      height: "28px",
      width: "100%",
      borderRadius: "6px",
      border: "1px solid transparent",
      backgroundColor: "transparent",
      padding: "0 8px",
      fontSize: "12px",
      color: "var(--foreground)",
      outline: "none",
    },
    ".cm-vault-props-input:hover": {
      borderColor: "color-mix(in srgb, var(--foreground) 14%, transparent)",
    },
    ".cm-vault-props-input:focus": {
      borderColor: "var(--ring)",
      backgroundColor: "var(--background)",
    },
    ".cm-vault-table-card": {
      margin: "0.75rem 0",
      borderRadius: "8px",
      border: "1px solid color-mix(in srgb, var(--foreground) 12%, transparent)",
      backgroundColor: "var(--card)",
      overflow: "hidden",
    },
    ".cm-vault-table-toolbar": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "6px 10px",
      borderBottom: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      backgroundColor: "color-mix(in srgb, var(--muted) 50%, transparent)",
      fontSize: "11px",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-table-label": {
      fontWeight: "500",
      fontVariantNumeric: "tabular-nums",
    },
    ".cm-vault-table-actions": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
    },
    ".cm-vault-table-scroll": {
      overflowX: "auto",
    },
    ".cm-vault-table": {
      width: "100%",
      borderCollapse: "collapse",
      fontSize: "13px",
    },
    ".cm-vault-table th, .cm-vault-table td": {
      borderBottom: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      borderRight: "1px solid color-mix(in srgb, var(--foreground) 10%, transparent)",
      padding: "4px 6px",
      verticalAlign: "middle",
    },
    ".cm-vault-table th:last-child, .cm-vault-table td:last-child": {
      borderRight: "none",
    },
    ".cm-vault-table tbody tr:last-child td": {
      borderBottom: "none",
    },
    ".cm-vault-table thead th": {
      backgroundColor: "color-mix(in srgb, var(--muted) 35%, transparent)",
    },
    ".cm-vault-table-head-cell": {
      display: "flex",
      alignItems: "center",
      gap: "4px",
    },
    ".cm-vault-table-input": {
      width: "100%",
      minWidth: "72px",
      backgroundColor: "transparent",
      border: "1px solid transparent",
      borderRadius: "4px",
      padding: "3px 6px",
      fontSize: "13px",
      color: "var(--foreground)",
      outline: "none",
    },
    ".cm-vault-table-input-header": {
      fontWeight: "600",
    },
    ".cm-vault-table-input:focus": {
      borderColor: "var(--ring)",
      backgroundColor: "var(--background)",
    },
    ".cm-vault-table-row-action-col": {
      width: "28px",
      textAlign: "center",
    },
    ".cm-vault-table-del-btn": {
      border: "none",
      backgroundColor: "transparent",
      color: "var(--muted-foreground)",
      cursor: "pointer",
      fontSize: "13px",
      lineHeight: "1",
      padding: "2px 4px",
      borderRadius: "4px",
      transition: "background-color 150ms ease, color 150ms ease",
    },
    ".cm-vault-table-del-btn:focus-visible": {
      outline: "2px solid var(--ring)",
      outlineOffset: "1px",
    },
    ".cm-vault-table-raw": {
      fontFamily: "var(--font-mono, ui-monospace, monospace)",
      fontSize: "13px",
    },
    ".cm-vault-widget-btn": {
      border: "1px solid color-mix(in srgb, var(--foreground) 14%, transparent)",
      backgroundColor: "var(--background)",
      color: "var(--foreground)",
      borderRadius: "5px",
      padding: "2px 7px",
      fontSize: "11px",
      lineHeight: "1.4",
      cursor: "pointer",
      transition: "background-color 150ms ease, border-color 150ms ease, scale 150ms var(--xtwork-ease-out, cubic-bezier(0.22, 1, 0.36, 1))",
    },
    ".cm-vault-widget-btn:focus-visible": {
      outline: "2px solid var(--ring)",
      outlineOffset: "1px",
    },
    ".cm-vault-widget-btn-copy": {
      minWidth: "3.75rem",
      textAlign: "center",
    },
    "@media (hover: hover) and (pointer: fine)": {
      ".cm-vault-table-del-btn:hover": {
        color: "var(--foreground)",
        backgroundColor: "color-mix(in srgb, var(--foreground) 10%, transparent)",
      },
      ".cm-vault-widget-btn:hover": {
        backgroundColor: "var(--muted)",
      },
    },
    "@media (prefers-reduced-motion: no-preference)": {
      ".cm-vault-widget-btn:active": {
        scale: "0.97",
        transitionDuration: "80ms",
      },
    },
    ".cm-vault-image-block": {
      margin: "0.75rem 0",
    },
    ".cm-vault-image-skeleton": {
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      minHeight: "160px",
      width: "100%",
      borderRadius: "8px",
      border: "1px dashed color-mix(in srgb, var(--foreground) 14%, transparent)",
      backgroundColor: "color-mix(in srgb, var(--muted) 55%, transparent)",
      color: "var(--muted-foreground)",
      fontSize: "12px",
      cursor: "pointer",
      animation: "skeleton 2.4s infinite",
    },
    "@media (prefers-reduced-motion: reduce)": {
      ".cm-vault-image-skeleton": {
        animation: "none",
      },
      ".cm-vault-widget-btn": {
        transition: "background-color 120ms ease, border-color 120ms ease",
      },
    },
    ".cm-vault-image-inline": {
      display: "inline-block",
      verticalAlign: "middle",
    },
    ".cm-vault-image-frame": {
      margin: "0",
      display: "inline-flex",
      flexDirection: "column",
      gap: "4px",
      maxWidth: "100%",
    },
    ".cm-vault-image-el": {
      maxHeight: "384px",
      maxWidth: "100%",
      borderRadius: "8px",
      border: "1px solid color-mix(in srgb, var(--foreground) 12%, transparent)",
      objectFit: "contain",
      cursor: "pointer",
    },
    ".cm-vault-image-caption": {
      fontSize: "12px",
      color: "var(--muted-foreground)",
    },
    ".cm-vault-image-fallback": {
      display: "inline-flex",
      alignItems: "center",
      padding: "4px 10px",
      borderRadius: "6px",
      border: "1px dashed color-mix(in srgb, var(--foreground) 20%, transparent)",
      fontSize: "12px",
      color: "var(--muted-foreground)",
      cursor: "pointer",
    },
    ".cm-vault-find-match": {
      backgroundColor: "rgba(250, 204, 21, 0.35)",
      borderRadius: "2px",
    },
    ".cm-vault-find-active": {
      backgroundColor: "rgba(245, 158, 11, 0.72)",
      color: "#111",
      borderRadius: "2px",
    },
  });
}
