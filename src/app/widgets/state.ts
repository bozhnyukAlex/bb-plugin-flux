import type { Item, Link, WidgetNode } from "../../shared/scene";
import type { Values } from "../../shared/widget";

function operand(value: Values[string] | number) {
  if (typeof value === "number") return value;
  if (
    typeof value !== "string" ||
    !/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(value.trim())
  )
    return NaN;
  return Number(value.replace(",", "."));
}

export function display(values: Values, key: string) {
  const expr = values[key];
  if (typeof expr === "string") return expr;
  const [op, left, right] = expr;
  const read = (id: string | number) =>
    operand(typeof id === "string" ? values[id] : id);
  const x = read(left),
    y = read(right);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return "Enter numbers";
  if (op === "/" && y === 0) return "Division by zero";
  const result =
    op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : x / y;
  return Number.isFinite(result)
    ? String(Number(result.toPrecision(12)))
    : "Out of range";
}

// Only the renderer sees these overrides. Dragging, saving and undoing edits
// must always operate on the original scene.
export function presentation(
  nodes: Item[],
  values: (widget: WidgetNode) => Values,
) {
  const changes = new Map<string, Record<string, string>>();
  const hidden = new Set<string>();
  for (const n of nodes) {
    if (n.kind !== "widget" || !n.bindings?.length) continue;
    const state = values(n);
    for (const { bind, target, property } of n.bindings) {
      const value = display(state, bind);
      if (property === "visible") {
        if (value === "false") hidden.add(target);
      } else {
        changes.set(target, {
          ...changes.get(target),
          [property]: value,
        });
      }
    }
  }
  return {
    // Limit diagnostics to visible style changes, never mirrored input text.
    styles: () =>
      Array.from(changes, ([id, change]) => ({
        id,
        color: change.color,
        motion: change.motion,
      })).filter((s) => s.color || s.motion),
    hidden,
    render<T extends Item | Link>(item: T): T {
      const change = changes.get(item.id);
      return change ? { ...item, ...change } : item;
    },
    hasText(id: string) {
      const change = changes.get(id);
      return change?.label !== undefined || change?.detail !== undefined;
    },
  };
}
