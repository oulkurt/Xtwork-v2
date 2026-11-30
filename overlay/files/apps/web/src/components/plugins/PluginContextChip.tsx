import { CalendarIcon, FileTextIcon, ListTodoIcon, PuzzleIcon, XIcon } from "lucide-react";

function PluginContextIcon({ kind }: { readonly kind: string }) {
  if (kind === "todo-item") {
    return <ListTodoIcon aria-hidden className="size-3.5 shrink-0" />;
  }
  if (kind === "calendar-event") {
    return <CalendarIcon aria-hidden className="size-3.5 shrink-0" />;
  }
  if (kind === "obsidian-note") {
    return <FileTextIcon aria-hidden className="size-3.5 shrink-0" />;
  }
  return <PuzzleIcon aria-hidden className="size-3.5 shrink-0" />;
}

export function PluginContextChip({
  kind,
  label,
  onRemove,
}: {
  readonly kind: string;
  readonly label: string;
  readonly onRemove?: (() => void) | undefined;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-1.5 align-middle text-sm">
      <PluginContextIcon kind={kind} />
      <span className="truncate">{label}</span>
      {onRemove ? (
        <button
          type="button"
          aria-label={`移除 ${label}`}
          className="ml-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRemove();
          }}
        >
          <XIcon aria-hidden className="size-3" />
        </button>
      ) : null}
    </span>
  );
}
