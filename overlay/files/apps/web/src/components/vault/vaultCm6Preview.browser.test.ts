import { describe, expect, it, vi } from "vite-plus/test";
import { EditorState, EditorView, markdown } from "./vendor/cm6.mjs";
import { fetchVaultMediaBlobUrl } from "./vaultClient";
import {
  createVaultInteractionExtension,
  createVaultLivePreviewExtension,
  setVaultFocusedEffect,
  VaultMediaCache,
} from "./vaultCm6Preview";

vi.mock("./vaultClient", () => ({ fetchVaultMediaBlobUrl: vi.fn() }));

function setup() {
  vi.mocked(fetchVaultMediaBlobUrl).mockReset();
  const cleanup = new DisposableStack();
  cleanup.defer(() => vi.restoreAllMocks());
  return cleanup;
}

function imageUrl(): string {
  return URL.createObjectURL(
    new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'], {
      type: "image/svg+xml",
    }),
  );
}

function createEditor(doc: string, cleanup: DisposableStack) {
  const host = document.createElement("div");
  document.body.append(host);
  cleanup.defer(() => host.remove());
  const cache = new VaultMediaCache();
  cleanup.defer(() => cache.clear());
  let notePath = "first.md";
  const state = (content: string) =>
    EditorState.create({
      doc: content,
      extensions: [
        markdown(),
        createVaultInteractionExtension(),
        createVaultLivePreviewExtension({
          getNotePath: () => notePath,
          onOpenWikiLink: () => {},
          mediaCache: cache,
        }),
      ],
    });
  const view = new EditorView({ state: state(doc), parent: host });
  cleanup.defer(() => view.destroy());
  return {
    host,
    view,
    replace(content: string) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    },
    switchNote(content: string) {
      notePath = "second.md";
      cache.clear();
      view.setState(state(content));
    },
  };
}

describe("Vault preview media lifetime", () => {
  it("releases removed images without revoking shared images or rebuilt widgets", async () => {
    using cleanup = setup();
    const shared = imageUrl();
    const removed = imageUrl();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    vi.mocked(fetchVaultMediaBlobUrl).mockImplementation(async (_note, src) =>
      src === "shared.svg" ? shared : removed,
    );
    const editor = createEditor(
      "![first](shared.svg)\n\n![second](shared.svg)\n\n![removed](removed.svg)",
      cleanup,
    );
    await vi.waitFor(() => expect(editor.host.querySelectorAll("img")).toHaveLength(3));
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(2);

    editor.replace("![second](shared.svg)");
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(removed));
    expect(revoke).not.toHaveBeenCalledWith(shared);
    expect(editor.host.querySelector("img")?.src).toBe(shared);
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(2);

    editor.view.dispatch({ effects: setVaultFocusedEffect.of(false) });
    editor.replace("prefix\n\n![second](shared.svg)");
    await Promise.resolve();
    expect(revoke).not.toHaveBeenCalledWith(shared);
    expect(editor.host.querySelector("img")?.src).toBe(shared);
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(2);

    editor.replace("no images");
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(shared));
  });

  it("reloads an image after its last widget scrolls out of view and releases its URL", async () => {
    using cleanup = setup();
    const first = imageUrl();
    const second = imageUrl();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    vi.mocked(fetchVaultMediaBlobUrl).mockResolvedValueOnce(first).mockResolvedValue(second);
    const editor = createEditor(`![scroll](shared.svg)\n\n${"paragraph\n\n".repeat(500)}`, cleanup);
    editor.view.dom.style.height = "240px";
    editor.view.scrollDOM.style.overflow = "auto";
    editor.view.requestMeasure();
    await vi.waitFor(() => expect(editor.host.querySelector("img")?.src).toBe(first));

    editor.view.dispatch({
      selection: { anchor: editor.view.state.doc.length },
      effects: EditorView.scrollIntoView(editor.view.state.doc.length, { y: "end" }),
    });
    await vi.waitFor(() => expect(editor.host.querySelector("img")).toBeNull());
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(first));
    editor.view.dispatch({
      selection: { anchor: 0 },
      effects: EditorView.scrollIntoView(0, { y: "start" }),
    });
    await vi.waitFor(() => expect(editor.host.querySelector("img")?.src).toBe(second));
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(2);
    expect(revoke).not.toHaveBeenCalledWith(second);
  });

  it("revokes a removed image that resolves late without poisoning its replacement", async () => {
    using cleanup = setup();
    const stale = imageUrl();
    const current = imageUrl();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    let finish: (url: string) => void = () => {};
    vi.mocked(fetchVaultMediaBlobUrl)
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue(current);
    const editor = createEditor("![pending](shared.svg)", cleanup);
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(1);
    editor.replace("no images");
    await Promise.resolve();
    expect(vi.mocked(fetchVaultMediaBlobUrl).mock.calls[0]?.[2]?.aborted).toBe(true);
    editor.replace("![replacement](shared.svg)");
    finish(stale);

    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(stale));
    await vi.waitFor(() => expect(editor.host.querySelector("img")?.src).toBe(current));
    expect(revoke).not.toHaveBeenCalledWith(current);
    expect(fetchVaultMediaBlobUrl).toHaveBeenCalledTimes(2);
  });

  it("isolates late media resolutions and old widget releases across note switches", async () => {
    using cleanup = setup();
    const stale = imageUrl();
    const current = imageUrl();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    let finish: (url: string) => void = () => {};
    vi.mocked(fetchVaultMediaBlobUrl)
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue(current);
    const editor = createEditor("![old](shared.svg)", cleanup);
    editor.switchNote("![new](shared.svg)");
    finish(stale);

    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(stale));
    await vi.waitFor(() => expect(editor.host.querySelector("img")?.src).toBe(current));
    expect(revoke).not.toHaveBeenCalledWith(current);
    cleanup.dispose();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(current));
  });
});
