import type { MapData } from "../view";
import { type Box, overlaps, type Point } from "./geometry";
import { intersects } from "./routing";

type Kind =
  | "node_overlap"
  | "blocked_route"
  | "route_node"
  | "label_node"
  | "label_overlap"
  | "label_route"
  | "shared_segment";

export type Issue = {
  kind: Kind;
  ids: string[];
  severity: "error" | "warning";
  length?: number;
};

type Segment = {
  id: string;
  a: Point;
  b: Point;
  horizontal: boolean;
  line: number;
  start: number;
  end: number;
  ports: { node: string; at: number; exit: number }[];
};

function shared(a: Segment, b: Segment) {
  let start = Math.max(a.start, b.start);
  let end = Math.min(a.end, b.end);
  // Only the stub between the same port and its exit can be shared.
  for (const p of a.ports) {
    if (!b.ports.some((q) => p.node === q.node && p.at === q.at)) continue;
    if (p.at === start) start = Math.max(start, p.exit);
    if (p.at === end) end = Math.min(end, p.exit);
  }
  return end - start;
}

// Work only with visible IDs. Browser windows still occupy space but never
// appear in a result. Hidden objects reserve placement, not painted pixels.
export function diagnose(view: MapData) {
  const issues = new Map<string, Issue>();
  function add(kind: Kind, ids: string[], length?: number) {
    const key = JSON.stringify([kind, ...ids]);
    issues.set(key, {
      kind,
      ids,
      severity: kind === "shared_segment" ? "warning" : "error",
      ...(length !== undefined && {
        length: (issues.get(key)?.length ?? 0) + length,
      }),
    });
  }
  const { boxes, routes } = view.network;
  const labels = new Map<string, Box>();
  const segments: Segment[] = [];
  for (const a of boxes) {
    if (!view.nodes.has(a.id)) continue;
    for (const b of boxes) {
      const visible = view.nodes.has(b.id);
      if (visible && a.id >= b.id) continue;
      if (overlaps(a, b)) add("node_overlap", visible ? [a.id, b.id] : [a.id]);
    }
  }
  for (const [id, link] of view.links) {
    const route = routes.get(id)!;
    if (route.label) labels.set(id, route.label);
    if (!route.path) {
      add("blocked_route", [id]);
      continue; // Its two anchor points do not constitute a drawn path.
    }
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
      for (const box of boxes) {
        if (box.id !== link.from && box.id !== link.to && intersects(a, b, box))
          add("route_node", view.nodes.has(box.id) ? [id, box.id] : [id]);
      }
    }
  }
  for (const [id, label] of labels) {
    for (const box of boxes)
      if (overlaps(label, box))
        add("label_node", view.nodes.has(box.id) ? [id, box.id] : [id]);
    for (const [other, box] of labels)
      if (id < other && overlaps(label, box)) add("label_overlap", [id, other]);
    for (const s of segments)
      if (s.id !== id && intersects(s.a, s.b, label))
        add("label_route", [id, s.id]);
  }
  let crossings = 0;
  // Router paths are simple orthogonal polylines. Each pair of segments
  // contributes its disjoint length once, even for opposite directions.
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j];
      if (a.id === b.id) continue;
      if (a.horizontal !== b.horizontal) {
        if (
          a.start < b.line &&
          b.line < a.end &&
          b.start < a.line &&
          a.line < b.end
        )
          crossings++;
      } else if (a.line === b.line) {
        const length = shared(a, b);
        if (length > 0) add("shared_segment", [a.id, b.id].sort(), length);
      }
    }
  }
  return { issues, crossings };
}
