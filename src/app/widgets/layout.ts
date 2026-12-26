import type { WidgetNode } from "../../shared/scene";
import type { Control } from "../../shared/widget";

export const barHeight = 44;
export const gap = 12;
export function rowHeight(row: Control[]) {
  return row.some(
    (c) =>
      c.type === "text" ||
      c.type === "number" ||
      c.type === "slider" ||
      c.type === "select" ||
      c.type === "output",
  )
    ? 64
    : 40;
}

export function widgetHeight(n: WidgetNode) {
  return (
    barHeight + gap + n.rows.reduce((sum, row) => sum + rowHeight(row) + gap, 0)
  );
}
