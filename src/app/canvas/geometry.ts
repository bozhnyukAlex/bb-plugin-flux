import {
  halfHeight,
  halfWidth,
  type Point,
  type Size,
} from "../../shared/layout/geometry";
import { routeGraph, type Routes } from "../../shared/layout/routing";
import type { Item, Link } from "../../shared/scene";
export {
  halfWidth,
  halfHeight,
  rowY,
  rowHeight,
  tableHeight,
  tableWidth,
  type Point,
  type Size,
} from "../../shared/layout/geometry";
export type Camera = Point & { k: number };
export function fit(nodes: Item[], size: Size, routes?: Routes): Camera {
  if (!nodes.length) return { x: size.width / 2, y: size.height / 2, k: 1 };
  let x1 = Infinity,
    x2 = -Infinity,
    y1 = Infinity,
    y2 = -Infinity;
  for (const n of nodes) {
    const w = halfWidth(n),
      h = halfHeight(n);
    const margin = n.group ? 20 : 0;
    x1 = Math.min(x1, n.x - w - margin);
    x2 = Math.max(x2, n.x + w + margin);
    y1 = Math.min(y1, n.y - h - (n.group ? 49 : 0));
    y2 = Math.max(y2, n.y + h + margin);
  }
  if (routes)
    for (const edge of routes.values()) {
      for (const p of edge.points) {
        x1 = Math.min(x1, p.x - 7);
        x2 = Math.max(x2, p.x + 7);
        y1 = Math.min(y1, p.y - 7);
        y2 = Math.max(y2, p.y + 7);
      }
      const l = edge.label;
      if (l) {
        x1 = Math.min(x1, l.x - l.width / 2);
        x2 = Math.max(x2, l.x + l.width / 2);
        y1 = Math.min(y1, l.y - l.height / 2);
        y2 = Math.max(y2, l.y + l.height / 2);
      }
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

// A hypothetical arrow has no stored edge. Real links always use the full network.
export function route(
  a: Item,
  b: Item,
  link: Link = { id: "proposal", from: a.id, to: b.id },
  bend = 0,
) {
  const edge = routeGraph(
    new Map([
      ["start", { ...a, id: "start" }],
      ["end", { ...b, id: "end" }],
    ]),
    [{ ...link, from: "start", to: "end" }],
  ).routes.get(link.id)!;
  if (!bend) return edge;
  const s = edge.points[0],
    t = edge.points.at(-1)!;
  const x = (s.x + t.x) / 2,
    y = (s.y + t.y) / 2;

  const length = Math.hypot(t.x - s.x, t.y - s.y) || 1;
  const dx = (bend * (s.y - t.y)) / length,
    dy = (bend * (t.x - s.x)) / length;
  return {
    path: `M${s.x} ${s.y} Q${x + 2 * dx} ${y + 2 * dy} ${t.x} ${t.y}`,
    x: x + dx,
    y: y + dy,
  };
}
