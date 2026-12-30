import type { Link } from "../scene";
import type { Point } from "./geometry";
import type { Route } from "./routing";

export type Segment = {
  id: string;
  a: Point;
  b: Point;
  horizontal: boolean;
  line: number;
  start: number;
  end: number;
  ports: { node: string; at: number; exit: number }[];
};

export function sharedLength(a: Segment, b: Segment) {
  if (a.horizontal !== b.horizontal || a.line !== b.line) return 0;
  let start = Math.max(a.start, b.start);
  let end = Math.min(a.end, b.end);
  // Only the stub between the same port and its exit can be shared.
  for (const p of a.ports) {
    if (!b.ports.some((q) => p.node === q.node && p.at === q.at)) continue;
    if (p.at === start) start = Math.max(start, p.exit);
    if (p.at === end) end = Math.min(end, p.exit);
  }
  return Math.max(0, end - start);
}

// Include endpoints during route selection so sliding an intersection
// onto a bend cannot hide it. Review counts only transverse crossings.
export function crosses(a: Segment, b: Segment, includeEnds = false) {
  if (includeEnds)
    return (
      a.horizontal !== b.horizontal &&
      a.start <= b.line &&
      b.line <= a.end &&
      b.start <= a.line &&
      a.line <= b.end
    );
  return (
    a.horizontal !== b.horizontal &&
    a.start < b.line &&
    b.line < a.end &&
    b.start < a.line &&
    a.line < b.end
  );
}

export function segments(link: Link, route: Pick<Route, "points" | "exits">) {
  const segments: Segment[] = [];
  const id = link.id;
  const { points, exits } = route;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (a.x === b.x && a.y === b.y) continue;
    const horizontal = a.y === b.y;
    const axis = horizontal ? "x" : "y";
    const ports: Segment["ports"] = [];
    if (exits && i === 1)
      ports.push({ node: link.from, at: a[axis], exit: exits[0][axis] });
    if (exits && i === points.length - 1)
      ports.push({ node: link.to, at: b[axis], exit: exits[1][axis] });
    segments.push({
      id,
      a,
      b,
      horizontal,
      line: horizontal ? a.y : a.x,
      start: Math.min(a[axis], b[axis]),
      end: Math.max(a[axis], b[axis]),
      ports,
    });
  }
  return segments;
}

export type Quality = {
  sharedPairs: number;
  sharedLength: number;
  crossings: number;
  crowded: number;
  bends: number;
  length: number;
};

// Only compare valid paths. Hard constraints (boxes, ports and room for
// labels) are enforced by the router. A tie keeps the current path.
export function compareQuality(a: Quality, b: Quality) {
  return (
    a.sharedPairs - b.sharedPairs ||
    a.sharedLength - b.sharedLength ||
    a.crossings - b.crossings ||
    a.crowded - b.crowded ||
    a.bends - b.bends ||
    a.length - b.length
  );
}
