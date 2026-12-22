export type Extension = unknown;

export interface ChangeSpec {
  readonly from: number;
  readonly to?: number;
  readonly insert?: string;
}

export interface SelectionRange {
  readonly from: number;
  readonly to: number;
  readonly anchor: number;
  readonly head: number;
  readonly empty: boolean;
}

export interface EditorSelectionLike {
  readonly main: SelectionRange;
  readonly ranges: ReadonlyArray<SelectionRange>;
}

export interface Line {
  readonly from: number;
  readonly to: number;
  readonly number: number;
  readonly text: string;
  readonly length: number;
}

export interface Text {
  readonly length: number;
  readonly lines: number;
  line(n: number): Line;
  lineAt(pos: number): Line;
  sliceString(from: number, to?: number, lineSep?: string): string;
  toString(): string;
  toJSON(): string[];
}

export interface ChangeSet {
  readonly empty: boolean;
  mapPos(pos: number, assoc?: number): number;
}

export interface StateEffect<T> {
  readonly value: T;
  is<U>(type: StateEffectType<U>): this is StateEffect<U>;
}

export interface StateEffectType<T> {
  of(value: T): StateEffect<T>;
}

export declare const StateEffect: {
  define<T>(): StateEffectType<T>;
};

export interface TransactionSpec {
  readonly changes?: ChangeSpec | ReadonlyArray<ChangeSpec>;
  readonly selection?: { readonly anchor: number; readonly head?: number };
  readonly effects?: StateEffect<unknown> | ReadonlyArray<StateEffect<unknown>>;
  readonly scrollIntoView?: boolean;
  readonly userEvent?: string;
}

export interface Transaction {
  readonly startState: EditorState;
  readonly state: EditorState;
  readonly docChanged: boolean;
  readonly selection: EditorSelectionLike | undefined;
  readonly changes: ChangeSet;
  readonly effects: ReadonlyArray<StateEffect<unknown>>;
  isUserEvent(event: string): boolean;
}

export declare class EditorState {
  readonly doc: Text;
  readonly selection: EditorSelectionLike;
  readonly readOnly: boolean;
  readonly lineBreak: string;
  sliceDoc(from?: number, to?: number): string;
  field<T>(field: StateField<T>): T;
  static create(config?: {
    readonly doc?: string;
    readonly selection?: { readonly anchor: number; readonly head?: number };
    readonly extensions?: Extension;
  }): EditorState;
  static readOnly: { of(value: boolean): Extension };
  static lineSeparator: { of(value: string): Extension };
}

export declare class Compartment {
  of(ext: Extension): Extension;
  reconfigure(content: Extension): StateEffect<unknown>;
}

export declare const Prec: {
  highest(ext: Extension): Extension;
  high(ext: Extension): Extension;
  default(ext: Extension): Extension;
  low(ext: Extension): Extension;
  lowest(ext: Extension): Extension;
};

export declare class StateField<T> {
  static define<T>(config: {
    readonly create: (state: EditorState) => T;
    readonly update: (value: T, transaction: Transaction) => T;
    readonly provide?: (field: StateField<T>) => Extension;
  }): StateField<T>;
}

export interface DecorationSet {
  map(changes: ChangeSet): DecorationSet;
}

export declare class WidgetType {
  toDOM(view: EditorView): HTMLElement;
  eq(other: WidgetType): boolean;
  updateDOM(dom: HTMLElement, view: EditorView): boolean;
  destroy(dom: HTMLElement): void;
  ignoreEvent(event: Event): boolean;
  readonly estimatedHeight: number;
}

export declare class Decoration {
  readonly startSide: number;
  static none: DecorationSet;
  static mark(spec: {
    readonly class?: string;
    readonly attributes?: Record<string, string>;
    readonly tagName?: string;
    readonly inclusive?: boolean;
  }): Decoration;
  static line(spec: {
    readonly class?: string;
    readonly attributes?: Record<string, string>;
  }): Decoration;
  static widget(spec: {
    readonly widget: WidgetType;
    readonly side?: number;
    readonly block?: boolean;
  }): Decoration;
  static replace(spec?: {
    readonly widget?: WidgetType;
    readonly inclusive?: boolean;
    readonly block?: boolean;
    readonly class?: string;
  }): Decoration;
}

export declare class RangeSetBuilder<T> {
  add(from: number, to: number, value: T): void;
  finish(): DecorationSet;
}

export interface ViewUpdate {
  readonly view: EditorView;
  readonly state: EditorState;
  readonly startState: EditorState;
  readonly docChanged: boolean;
  readonly selectionSet: boolean;
  readonly focusChanged: boolean;
  readonly viewportChanged: boolean;
  readonly transactions: ReadonlyArray<Transaction>;
}

export interface Rect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface StyleSpec {
  readonly [propOrSelector: string]: string | number | StyleSpec | null;
}

export declare class EditorView {
  readonly state: EditorState;
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly scrollDOM: HTMLElement;
  readonly hasFocus: boolean;
  readonly composing: boolean;
  readonly compositionStarted: boolean;
  readonly viewport: { readonly from: number; readonly to: number };
  constructor(config: {
    readonly state?: EditorState;
    readonly parent?: HTMLElement;
    readonly dispatch?: (tr: Transaction, view: EditorView) => void;
  });
  dispatch(...specs: ReadonlyArray<TransactionSpec | Transaction>): void;
  setState(state: EditorState): void;
  focus(): void;
  destroy(): void;
  requestMeasure(): void;
  posAtDOM(node: Node, offset?: number): number;
  posAtCoords(coords: { readonly x: number; readonly y: number }): number | null;
  coordsAtPos(pos: number): Rect | null;
  static lineWrapping: Extension;
  static editable: { of(value: boolean): Extension };
  static theme(spec: Record<string, StyleSpec>, options?: { readonly dark?: boolean }): Extension;
  static baseTheme(spec: Record<string, StyleSpec>): Extension;
  static updateListener: { of(fn: (update: ViewUpdate) => void): Extension };
  static domEventHandlers(
    handlers: Partial<{
      readonly [K in keyof HTMLElementEventMap]: (
        event: HTMLElementEventMap[K],
        view: EditorView,
      ) => boolean | void;
    }>,
  ): Extension;
  static decorations: {
    from<T>(field: StateField<T>, get?: (value: T) => DecorationSet): Extension;
  };
  static atomicRanges: {
    of(fn: (view: EditorView) => DecorationSet): Extension;
  };
  static scrollIntoView(pos: number, options?: { readonly y?: "nearest" | "start" | "end" | "center"; readonly yMargin?: number }): StateEffect<unknown>;
  static contentAttributes: { of(attrs: Record<string, string>): Extension };
}

export interface PluginSpec<V> {
  readonly decorations?: (value: V) => DecorationSet;
  readonly provide?: (plugin: ViewPlugin<V>) => Extension;
}

export declare class ViewPlugin<V> {
  static fromClass<V extends object>(
    cls: new (view: EditorView) => V,
    spec?: PluginSpec<V>,
  ): ViewPlugin<V>;
  static define<V extends object>(
    create: (view: EditorView) => V,
    spec?: PluginSpec<V>,
  ): ViewPlugin<V>;
}

export declare class MatchDecorator {
  constructor(config: {
    readonly regexp: RegExp;
    readonly decoration?: Decoration | ((match: RegExpExecArray, view: EditorView, pos: number) => Decoration | null);
    readonly decorate?: (
      add: (from: number, to: number, decoration: Decoration) => void,
      from: number,
      to: number,
      match: RegExpExecArray,
      view: EditorView,
    ) => void;
    readonly boundary?: RegExp;
    readonly maxLength?: number;
  });
  createDeco(view: EditorView): DecorationSet;
  updateDeco(update: ViewUpdate, deco: DecorationSet): DecorationSet;
}

export interface KeyBinding {
  readonly key?: string;
  readonly mac?: string;
  readonly run?: (view: EditorView) => boolean;
  readonly shift?: (view: EditorView) => boolean;
  readonly preventDefault?: boolean;
}

export declare const keymap: { of(bindings: ReadonlyArray<KeyBinding>): Extension };
export declare const EditorSelection: {
  cursor(pos: number): SelectionRange;
  range(anchor: number, head: number): SelectionRange;
};

export interface SyntaxNode {
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly parent: SyntaxNode | null;
  readonly firstChild: SyntaxNode | null;
  readonly nextSibling: SyntaxNode | null;
  getChild(type: string): SyntaxNode | null;
}

export interface SyntaxTree {
  iterate(spec: {
    readonly from?: number;
    readonly to?: number;
    readonly enter: (node: {
      readonly type: { readonly name: string };
      readonly name: string;
      readonly from: number;
      readonly to: number;
      readonly node: SyntaxNode;
    }) => boolean | void;
  }): void;
  resolveInner(pos: number, side?: -1 | 0 | 1): SyntaxNode;
}

export declare function syntaxTree(state: EditorState): SyntaxTree;
export declare const HighlightStyle: {
  define(specs: ReadonlyArray<Record<string, unknown>>): unknown;
};
export declare function syntaxHighlighting(highlighter: unknown, options?: { readonly fallback?: boolean }): Extension;
export declare const defaultHighlightStyle: unknown;
export declare function bracketMatching(): Extension;
export declare function indentOnInput(): Extension;
export declare function drawSelection(): Extension;
export declare function dropCursor(): Extension;
export declare function highlightActiveLine(): Extension;
export declare function placeholder(content: string | HTMLElement): Extension;
export declare function history(): Extension;
export declare const defaultKeymap: ReadonlyArray<KeyBinding>;
export declare const historyKeymap: ReadonlyArray<KeyBinding>;
export declare const indentWithTab: KeyBinding;
export declare function indentMore(view: EditorView): boolean;
export declare function indentLess(view: EditorView): boolean;
export declare function markdown(config?: {
  readonly base?: unknown;
  readonly extensions?: unknown;
  readonly addKeymap?: boolean;
}): Extension;
export declare const markdownLanguage: unknown;
export declare const markdownKeymap: ReadonlyArray<KeyBinding>;
export declare const GFM: unknown;
export declare const tags: Record<string, unknown>;
