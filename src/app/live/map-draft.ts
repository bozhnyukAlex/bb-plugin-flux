import type { Patch } from "../../shared/scene";
import { overlap } from "../annotations/layout";
import { halfHeight, halfWidth } from "../canvas/geometry";
import type { MapData } from "./view";

export function reviewLayout(view: MapData, patch: Patch) {
  const changes = new Set(
    [...(patch.move ?? []), ...(patch.nodes ?? [])].map((n) => n.id),
  );
  const warnings: string[] = [];
  const boxes = Array.from(view.nodes.values(), (n) => {
    const w = halfWidth(n),
      h = halfHeight(n);
    return { id: n.id, x: n.x - w, y: n.y - h, width: w * 2, height: h * 2 };
  });
  for (const a of boxes) {
    if (!changes.has(a.id)) continue;
    for (const b of boxes) {
      if (a.id === b.id || (changes.has(b.id) && a.id > b.id) || !overlap(a, b))
        continue;
      warnings.push(
        a.id +
          " overlaps " +
          b.id +
          ". Use move to separate them by at least " +
          (a.width + b.width) / 2 +
          " horizontally or " +
          (a.height + b.height) / 2 +
          " vertically.",
      );
    }
  }
  return warnings;
}
