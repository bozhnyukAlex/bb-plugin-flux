import type { Camera, Point } from "../../shared/layout/geometry";
import { routeGraph } from "../../shared/layout/routing";
import type { Item, Link } from "../../shared/scene";

export { fit } from "../../shared/layout/viewport";
export {
  halfWidth,
  halfHeight,
  rowY,
  rowHeight,
  tableHeight,
  tableWidth,
  type Camera,
  type Point,
  type Size,
} from "../../shared/layout/geometry";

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
