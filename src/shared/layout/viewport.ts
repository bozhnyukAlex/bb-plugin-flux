import type { Item } from "../scene";
import {
  type Box,
  type Camera,
  halfHeight,
  halfWidth,
  type Size,
} from "./geometry";
import type { Routes } from "./routing";

export function extent(nodes: Item[], routes?: Routes): Box {
  if (!nodes.length) return { x: 0, y: 0, width: 0, height: 0 };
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
  return {
    x: (x1 + x2) / 2,
    y: (y1 + y2) / 2,
    width: x2 - x1,
    height: y2 - y1,
  };
}

export function fitScale(bounds: Size, size: Size) {
  if (!bounds.width || !bounds.height) return 1;
  return Math.min(
    1.7,
    Math.max(1, size.width - 28) / bounds.width,
    Math.max(1, size.height - 28) / bounds.height,
  );
}

export function fit(nodes: Item[], size: Size, routes?: Routes): Camera {
  const box = extent(nodes, routes);
  const k = fitScale(box, size);
  return { x: size.width / 2 - box.x * k, y: size.height / 2 - box.y * k, k };
}
