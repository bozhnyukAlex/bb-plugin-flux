import type { Item, Link, Table } from "../scene";
import { widgetHeight } from "./widget";
export type Point = { x: number; y: number };
export type Camera = Point & { k: number };
export type Size = { width: number; height: number };

export const rowHeight = 25;
export const tableWidth = 398;
export function tableHeight(n: Table) {
  return 68 + rowHeight * n.columns.length;
}
export function rowY(n: Table, i: number) {
  return -tableHeight(n) / 2 + 60 + (i + 0.5) * rowHeight;
}
export function halfWidth(n: Item) {
  if (n.kind === "vector" && n.frame) return Math.max(n.width, 208) / 2;
  if ("width" in n) return n.width / 2;
  return n.kind === "table" ? tableWidth / 2 : n.kind === "chart" ? 152 : 106;
}
export function halfHeight(n: Item) {
  if (n.kind === "widget") return widgetHeight(n) / 2;
  if (n.kind === "vector" && n.frame)
    return Math.max(n.height, cardContent(n).height) / 2;
  if ("height" in n) return n.height / 2;
  if (n.kind === "table") return tableHeight(n) / 2;
  if (n.kind === "chart") return 106;
  const lines = caption(n);
  return (
    106 +
    (lines.title.length - 1) * 23 +
    Math.max(0, lines.detail.length - 1) * 18
  );
}

// Fixed metrics in world units. Wrap at word boundaries, splitting long IDs
// by code point. The SVG renderer uses the same lines as the router.
function wrap(text: string, limit: number) {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    let rest = Array.from(raw);
    while (rest.length > limit) {
      const space = rest.slice(0, limit + 1).lastIndexOf(" ");
      const end = space > limit / 2 ? space : limit;
      lines.push(rest.slice(0, end).join(""));
      rest = rest.slice(end + Number(end === space));
    }
    lines.push(rest.join(""));
  }
  return lines;
}
export function caption(n: Pick<Item, "title" | "detail">) {
  return {
    title: wrap(n.title, 16),
    detail: n.detail ? wrap(n.detail, 22) : [],
  };
}
export function labelSize(text: string) {
  const lines = wrap(text, 26);
  return {
    lines,
    width: Math.ceil(
      lines.reduce((w, line) => Math.max(w, Array.from(line).length), 0) * 8.8 +
        22,
    ),
    height: lines.length * 18 + 8,
  };
}
export type Box = Point & Size;
export function bounds(n: Item): Box {
  return { x: n.x, y: n.y, width: 2 * halfWidth(n), height: 2 * halfHeight(n) };
}
// Badge position relative to the center of the parent tile.
export function insideBadge(item: Item): Box {
  const x =
    "width" in item || item.kind === "table"
      ? halfWidth(item) - 25
      : item.kind === "chart"
        ? 121
        : 66;
  const y =
    "width" in item || item.kind === "table"
      ? -halfHeight(item) - 8
      : item.kind === "chart"
        ? -87
        : -52;
  return { x, y, width: 56, height: 30 };
}

export function overlaps(a: Box, b: Box, pad = 0) {
  return (
    Math.abs(a.x - b.x) < (a.width + b.width) / 2 + pad &&
    Math.abs(a.y - b.y) < (a.height + b.height) / 2 + pad
  );
}

export function cardContent(n: Extract<Item, { kind: "vector" }>) {
  const title = wrap(n.title, 14);
  const detail = [
    ...(n.detail ? wrap(n.detail, 18) : []),
    ...(n.fields ?? []).flatMap((f) => wrap(f.name + " · " + f.value, 18)),
  ];
  const icon = n.frame === "compact" ? 48 : 74;
  return {
    title,
    detail,
    icon,
    height: icon + title.length * 23 + detail.length * 19 + 26,
  };
}

export function intersects(a: Point, b: Point, r: Box, pad = 0) {
  return (
    Math.min(a.x, b.x) < r.x + r.width / 2 + pad &&
    Math.max(a.x, b.x) > r.x - r.width / 2 - pad &&
    Math.min(a.y, b.y) < r.y + r.height / 2 + pad &&
    Math.max(a.y, b.y) > r.y - r.height / 2 - pad
  );
}
export function simplify(points: Point[]) {
  const result: Point[] = [];
  for (const point of points) {
    const a = result.at(-2),
      b = result.at(-1);
    if (b && b.x === point.x && b.y === point.y) continue;
    if (
      a &&
      b &&
      ((a.x === b.x && b.x === point.x) || (a.y === b.y && b.y === point.y))
    )
      result.pop();
    result.push({ x: point.x, y: point.y });
  }
  return result;
}

// Only relative port offsets and decoration sizes cross the layout RPC.
// Text, column names and the underlying item definitions stay in the view.
export function portShape(n: Item, hasChildren = false) {
  return {
    ...(!("width" in n) &&
      n.kind !== "chart" &&
      n.kind !== "table" && { symbol: true }),
    ...(hasChildren && { badge: insideBadge(n) }),
  };
}
export function portRows(link: Link, nodes: ReadonlyMap<string, Item>) {
  function offset(id: string, column: string | undefined) {
    if (!column) return;
    const node = nodes.get(id);
    if (node?.kind === "table")
      return rowY(
        node,
        node.columns.findIndex((c) => c.name === column),
      );
  }
  return {
    ...(link.fromColumn && { fromRow: offset(link.from, link.fromColumn) }),
    ...(link.toColumn && { toRow: offset(link.to, link.toColumn) }),
  };
}
