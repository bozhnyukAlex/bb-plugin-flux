import {
  apply,
  type DraftCommand,
  type Patch,
  type Scene,
} from "../../shared/scene";
import { overlap } from "../annotations/layout";
import { halfHeight, halfWidth } from "../canvas/geometry";
import type { MapData } from "./view";

export type MapChange = { scene: Scene; patch: Patch };

// Validate in the visible map, then use the same scene operation as the server.
// A draft holds a single cumulative patch against the original revision.
export function propose(
  base: Scene,
  current: Scene,
  view: MapData,
  parent: string | undefined,
  edit: DraftCommand,
): MapChange {
  const { nodes = [], links = [], move = [], drop = [] } = edit;
  if (!nodes.length && !links.length && !move.length && !drop.length)
    throw Error("Provide nodes, links, move or drop for the map draft.");
  const original = new Map(base.nodes.map((n) => [n.id, n]));
  const edges = new Map(base.links.map((l) => [l.id, l]));
  const added = new Set(nodes.map((n) => n.id));
  const visible = (id: string) => view.nodes.has(id) || added.has(id);
  const removed = new Set(drop);
  const existing = new Set(current.links.map((l) => l.id));
  for (const n of nodes) {
    if (original.has(n.id) || edges.has(n.id) || removed.has(n.id))
      throw Error(
        "Use a fresh draft node ID. To reposition an existing node use move.",
      );
  }
  for (const n of move)
    if (!view.nodes.has(n.id) || removed.has(n.id))
      throw Error("Move only visible nodes by ID.");
  for (const l of links) {
    if (
      (existing.has(l.id) && !view.links.has(l.id)) ||
      original.has(l.id) ||
      removed.has(l.id)
    )
      throw Error("Use a new link ID or redirect a visible link.");
    if (
      !visible(l.from) ||
      !visible(l.to) ||
      removed.has(l.from) ||
      removed.has(l.to) ||
      l.from === l.to
    )
      throw Error(
        "Link " +
          l.id +
          " must connect two different visible or newly added nodes.",
      );
  }
  for (const id of drop)
    if (!view.links.has(id) && (!view.nodes.has(id) || original.has(id)))
      throw Error("Drop only visible links or nodes added in this draft.");
  const next = apply(current, {
    rev: current.rev,
    nodes: nodes.map((n) => (parent ? { ...n, parent } : n)),
    links,
    move,
    drop,
  });
  const retained = new Set(next.links.map((l) => l.id));
  const deleted = base.links
    .filter((l) => !retained.has(l.id))
    .map((l) => l.id);
  if (
    (next.annotations?.length ?? 0) !== (base.annotations?.length ?? 0) ||
    base.nodes.some(
      (n) =>
        n.kind === "widget" &&
        n.bindings?.some((b) => deleted.includes(b.target)),
    )
  )
    throw Error(
      "A saved drawing or widget depends on that connection. Keep its link ID.",
    );
  const patch: Patch = {
    rev: base.rev,
    nodes: next.nodes.filter((n) => !original.has(n.id)),
    move: next.nodes.flatMap(({ id, x, y }) => {
      const n = original.get(id);
      return n && (n.x !== x || n.y !== y) ? [{ id, x, y }] : [];
    }),
    links: next.links.filter(
      (l) => JSON.stringify(l) !== JSON.stringify(edges.get(l.id)),
    ),
    drop: deleted,
  };
  return { patch, scene: { ...next, rev: base.rev } };
}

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
