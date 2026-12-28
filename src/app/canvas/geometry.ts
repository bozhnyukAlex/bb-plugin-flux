import type { Item, Link, Table } from "../../shared/scene";
import { widgetHeight } from "../widgets/layout";
export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Camera = Point & { k: number };
export const rowHeight = 25;
export const tableWidth = 398;
export function tableHeight(n: Table) {
  return 68 + rowHeight * n.columns.length;
}
export function rowY(n: Table, i: number) {
  return -tableHeight(n) / 2 + 60 + (i + 0.5) * rowHeight;
}
export function halfWidth(n: Item) {
  if ("width" in n) return n.width / 2;
  return n.kind === "table" ? tableWidth / 2 : n.kind === "chart" ? 152 : 106;
}
export function halfHeight(n: Item) {
  if (n.kind === "widget") return widgetHeight(n) / 2;
  if ("height" in n) return n.height / 2;
  return n.kind === "table" ? tableHeight(n) / 2 : 106;
}

export function fit(nodes: Item[], size: Size): Camera {
  if (!nodes.length) return { x: size.width / 2, y: size.height / 2, k: 1 };
  let x1 = Infinity,
    x2 = -Infinity,
    y1 = Infinity,
    y2 = -Infinity;
  for (const n of nodes) {
    const w = halfWidth(n),
      h = halfHeight(n);
    x1 = Math.min(x1, n.x - w);
    x2 = Math.max(x2, n.x + w);
    y1 = Math.min(y1, n.y - h);
    y2 = Math.max(y2, n.y + h);
  }
  const k = Math.min(
    1.7,
    Math.max(1, size.width - 28) / (x2 - x1),
    Math.max(1, size.height - 28) / (y2 - y1),
  );
  return {
    x: (size.width - (x1 + x2) * k) / 2,
    y: (size.height - (y1 + y2) * k) / 2,
    k,
  };
}
export function zoom(
  cam: Camera,
  at: Point,
  factor: number,
  fitScale: number,
): Camera {
  // Even a very large nested diagram needs room to zoom out past its overview.
  const floor = Math.min(0.12, fitScale * 0.5, cam.k);
  const k = Math.min(4, Math.max(floor, cam.k * factor));
  return {
    x: at.x + ((cam.x - at.x) * k) / cam.k,
    y: at.y + ((cam.y - at.y) * k) / cam.k,
    k,
  };
}

function port(n: Item, other: Item, column?: string) {
  const dx = other.x - n.x,
    dy = other.y - n.y;
  if (n.kind === "table" && column) {
    return {
      x: n.x + ((dx < 0 ? -1 : 1) * tableWidth) / 2,
      y:
        n.y +
        rowY(
          n,
          n.columns.findIndex((c) => c.name === column),
        ),
      side: true,
    };
  }
  const box = "width" in n || n.kind === "table";
  const w = box ? halfWidth(n) : n.kind === "chart" ? 146 : 64;
  const h = box ? halfHeight(n) : n.kind === "chart" ? 89 : dy < 0 ? 79 : 98;
  if (Math.abs(dx) / w >= Math.abs(dy) / h)
    return { x: n.x + Math.sign(dx) * w, y: n.y, side: true };
  return { x: n.x, y: n.y + Math.sign(dy) * h, side: false };
}

export function route(a: Item, b: Item, link?: Link, bend = 0) {
  const s = port(a, b, link?.fromColumn),
    t = port(b, a, link?.toColumn);
  const x = (s.x + t.x) / 2,
    y = (s.y + t.y) / 2;
  if (bend) {
    const length = Math.hypot(t.x - s.x, t.y - s.y) || 1;
    const dx = (bend * (s.y - t.y)) / length,
      dy = (bend * (t.x - s.x)) / length;
    return {
      path: `M${s.x} ${s.y} Q${x + 2 * dx} ${y + 2 * dy} ${t.x} ${t.y}`,
      x: x + dx,
      y: y + dy,
    };
  }
  const c = s.side ? [x, s.y] : [s.x, y],
    d = t.side ? [x, t.y] : [t.x, y];
  return {
    path:
      "M" +
      s.x +
      " " +
      s.y +
      " C" +
      c.join(" ") +
      " " +
      d.join(" ") +
      " " +
      t.x +
      " " +
      t.y,
    x: (s.x + 3 * c[0] + 3 * d[0] + t.x) / 8,
    y: (s.y + 3 * c[1] + 3 * d[1] + t.y) / 8,
  };
}
