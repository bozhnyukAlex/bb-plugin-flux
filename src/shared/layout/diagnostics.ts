import type { MapData } from "../view";
import { type Box, intersects, overlaps } from "./geometry";
import { crosses, type Segment, segments, sharedLength } from "./quality";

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

// Work only with visible IDs. Browser windows still occupy space but never
// appear in a result. Hidden objects reserve placement, not painted pixels.
export function diagnose(
  view: Pick<MapData, "network" | "links"> & {
    nodes: Pick<MapData["nodes"], "has">;
  },
) {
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
  const lines: Segment[] = [];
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
    for (const segment of segments(link, route)) {
      const { a, b } = segment;
      lines.push(segment);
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
    for (const s of lines)
      if (s.id !== id && intersects(s.a, s.b, label))
        add("label_route", [id, s.id]);
  }
  let crossings = 0;
  // Router paths are simple orthogonal polylines. Each pair of segments
  // contributes its disjoint length once, even for opposite directions.
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (a.id === b.id) continue;
      if (crosses(a, b)) crossings++;
      const length = sharedLength(a, b);
      if (length > 0) add("shared_segment", [a.id, b.id].sort(), length);
    }
  }
  return { issues, crossings };
}
