import { Loader2Icon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { fetchVaultImageBlobUrl } from "./vaultClient";
import { displayVaultFileLabel } from "./vaultTreeModel";

export interface VaultImagePaneProps {
  readonly relativePath: string;
  readonly onRequestDelete: () => void;
}

export function VaultImagePane({ relativePath, onRequestDelete }: VaultImagePaneProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const fileName = relativePath.split("/").pop() ?? relativePath;
  const label = displayVaultFileLabel(fileName, "image");

  useEffect(() => {
    const controller = new AbortController();
    let currentUrl: string | null = null;
    setStatus("loading");
    setLightboxOpen(false);
    setBlobUrl(null);

    void fetchVaultImageBlobUrl(relativePath, controller.signal).then((url) => {
      if (controller.signal.aborted) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (!url) {
        setStatus("error");
        return;
      }
      currentUrl = url;
      setBlobUrl(url);
      setStatus("ready");
    });

    return () => {
      controller.abort();
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [relativePath]);

  return (
    <div data-testid="vault-image-pane" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-5 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground" title={relativePath}>
            {label}
          </p>
          <p className="truncate text-xs text-muted-foreground">{relativePath}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`删除图片 ${label}`}
          onClick={onRequestDelete}
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2Icon className="size-4" />
        </Button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
        {status === "loading" ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" />
            正在加载图片…
          </div>
        ) : status === "error" || !blobUrl ? (
          <div className="text-center text-sm text-muted-foreground">
            <p>图片无法预览</p>
            <p className="mt-1 text-xs">{relativePath}</p>
          </div>
        ) : (
          <button
            type="button"
            aria-label={`放大图片 ${label}`}
            onClick={() => setLightboxOpen(true)}
            className="flex max-h-full max-w-full cursor-zoom-in items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
          >
            <img
              src={blobUrl}
              alt={label}
              className="max-h-[70vh] max-w-full rounded-lg border border-border/60 object-contain shadow-sm"
            />
          </button>
        )}
      </div>

      {lightboxOpen && blobUrl ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
          onClick={() => setLightboxOpen(false)}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="关闭大图预览"
            onClick={() => setLightboxOpen(false)}
            className="fixed top-4 right-4 text-white hover:bg-white/15"
          >
            <XIcon className="size-5" />
          </Button>
          <img
            src={blobUrl}
            alt={label}
            onClick={(event) => event.stopPropagation()}
            className="max-h-[90vh] max-w-[90vw] rounded-lg object-contain"
          />
        </div>
      ) : null}
    </div>
  );
}
