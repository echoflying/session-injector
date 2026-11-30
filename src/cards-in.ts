import type { KanbanCard, KanbanColumn } from "./types.js";

export function cardsIn(column: KanbanColumn): KanbanCard[] {
  return column.blocks.filter((block): block is KanbanCard => block.kind === "card");
}
