import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import type { ComposerCommandItem } from "../chat/ComposerCommandMenu";
import { searchPluginContext, type PluginContextItem } from "./pluginClient";
import { registerPluginContextKinds } from "./pluginContext";

type PluginContextMention = Extract<ComposerCommandItem, { type: "plugin-context" }>;

export function usePluginMentions(
  environmentId: EnvironmentId,
  query: string | null,
): PluginContextMention[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localQuery =
    isElectron && environmentId === primaryEnvironmentId && query !== null ? query.trim() : null;
  const [result, setResult] = useState<{
    readonly query: string;
    readonly items: ReadonlyArray<PluginContextItem>;
  } | null>(null);

  useEffect(() => {
    if (localQuery === null) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const items = await searchPluginContext(
          { query: localQuery.slice(0, 200), limit: 20 },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          registerPluginContextKinds(items.map((item) => item.kind));
          setResult({ query: localQuery, items });
        }
      } catch {
        if (!controller.signal.aborted) {
          setResult({ query: localQuery, items: [] });
        }
      }
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [localQuery]);

  if (localQuery === null || result?.query !== localQuery) {
    return [];
  }

  return result.items.map((item) => ({
    id: `plugin-context:${item.pluginId}:${item.kind}:${item.id}`,
    type: "plugin-context",
    pluginId: item.pluginId,
    kind: item.kind,
    itemId: item.id,
    label: item.label,
    description: item.description,
  }));
}
