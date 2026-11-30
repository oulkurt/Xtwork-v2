import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isTodoId, readPluginActionReceipt } from "./xtworkPluginReceipt.ts";

export { isTodoId };

export function readTodoCreateReceipt(item: OrchestrationV2TurnItem | undefined) {
  const receipt = readPluginActionReceipt(item);
  if (receipt?.kind !== "todo__create") return null;
  return { id: receipt.id, title: receipt.title, createdAt: receipt.createdAt };
}

export type TodoCreateReceipt = NonNullable<ReturnType<typeof readTodoCreateReceipt>>;
