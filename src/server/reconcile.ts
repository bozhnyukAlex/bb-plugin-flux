import { isDeepStrictEqual as equal } from "node:util";

import { fitGroup } from "../shared/layout/fit";
import { bounds, overlaps } from "../shared/layout/geometry";
import { frameBox, frames } from "../shared/organize";
import { type Item, type Scene, scene } from "../shared/scene";

type Entity = { id: string };
const index = <T extends Entity>(items: T[]) =>
  new Map(items.map((item) => [item.id, item]));
function conflict(id: string): never {
  throw Error(
    "The map has changed. Conflict at " +
      id +
      ". Inspect the affected objects.",
  );
}

// Compare intent with what the author actually saw. A placement is one field,
// even when one writer changed only x and the other only y.
function mergeItems<T extends Entity>(base: T[], wanted: T[], current: T[]) {
  const from = index(base),
    to = index(wanted),
    live = index(current);
  for (const id of new Set([...from.keys(), ...to.keys()])) {
    const a = from.get(id),
      b = to.get(id),
      c = live.get(id);
    if (equal(a, b)) continue;
    if (!a || !b) {
      if (!equal(a, c)) conflict(id);
      if (b) live.set(id, b);
      else live.delete(id);
      continue;
    }
    if (!c) conflict(id);
    if ("kind" in a && (!("kind" in c) || a.kind !== c.kind)) conflict(id);
    const fields = new Set([
      ...Object.keys(a),
      ...Object.keys(b),
    ] as (keyof T)[]);
    const result = { ...c };
    const changed = [...fields].filter((k) => !equal(a[k], b[k]));
    if (changed.some((k) => k === "x" || k === "y")) {
      for (const k of ["x", "y"] as (keyof T)[])
        if (!equal(a[k], c[k])) conflict(id + ".position");
    }
    for (const k of changed) {
      if (!equal(a[k], c[k])) conflict(id + "." + String(k));
      if (Object.hasOwn(b, k)) result[k] = b[k];
      else delete result[k];
    }
    live.set(id, result);
  }
  // Reinsert restored items in paint order without disturbing newer elements.
  const ordered = [...current]
    .filter((item) => live.has(item.id))
    .map((item) => live.get(item.id)!);
  const had = index(current);
  for (const [i, item] of wanted.entries())
    if (!had.has(item.id) && live.has(item.id))
      ordered.splice(
        i >= base.length ? ordered.length : i,
        0,
        live.get(item.id)!,
      );
  return ordered;
}

function avoidConcurrentOverlap(
  base: Item[],
  live: Item[],
  nodes: Item[],
  automatic: Set<string>,
) {
  const before = index(base),
    existing = index(live);
  const additions = nodes.filter(
    (n) => !existing.has(n.id) && automatic.has(n.id),
  );
  const occupied = live.filter((n) => !equal(before.get(n.id), n));
  // Concurrent agents can place their areas in the same gap. Move a new
  // automatic frame as a unit, including its header and interior whitespace.
  for (const parent of new Set(additions.map((n) => n.parent))) {
    const level = nodes.filter((n) => n.parent === parent);
    const fresh = frames(additions.filter((n) => n.parent === parent));
    for (const area of fresh) {
      const fixed = level.filter((n) => !area.items.includes(n));
      if (fixed.some((n) => n.group === area.name)) continue;
      const others = frames(fixed);
      const box = frameBox(area);
      const collided =
        others.some(
          (f) =>
            f.items.some((n) => occupied.includes(n)) &&
            overlaps(box, frameBox(f)),
        ) ||
        fixed.some((n) => occupied.includes(n) && overlaps(box, bounds(n)));
      if (!collided) continue;
      const [moved] = fitGroup(
        [{ id: area.name, ...box }],
        [...others.map(frameBox), ...fixed.map(bounds)],
        box,
      );
      for (const n of area.items) {
        n.x += moved.x - box.x;
        n.y += moved.y - box.y;
      }
    }
  }
  for (const n of nodes) {
    const old = existing.get(n.id);
    if (old && equal(bounds(n), bounds(old))) continue;
    const collision = occupied.find(
      (o) =>
        o.id !== n.id &&
        n.parent === o.parent &&
        overlaps(bounds(n), bounds(o)),
    );
    if (!collision) continue;
    if (!additions.includes(n)) conflict(n.id + " overlaps " + collision.id);
    const added = additions.filter((a) => a.parent === n.parent);
    const fixed = nodes
      .filter((a) => a.parent === n.parent && !added.includes(a))
      .map(bounds);
    const placed = fitGroup(
      added.map((a) => ({ id: a.id, ...bounds(a) })),
      fixed,
      n,
    );
    for (const a of added) {
      const { x, y } = placed.find((p) => p.id === a.id)!;
      a.x = x;
      a.y = y;
    }
  }
}

// Validate the merged scene to protect new links and descendants from stale deletes.
export function reconcile(
  base: Scene,
  wanted: Scene,
  current: Scene,
  automatic: string[] = [],
): Scene {
  const nodes = mergeItems(base.nodes, wanted.nodes, current.nodes);
  const links = mergeItems(base.links, wanted.links, current.links);
  const annotations = mergeItems(
    base.annotations ?? [],
    wanted.annotations ?? [],
    current.annotations ?? [],
  );
  const meta = {
    title: current.title,
    source: current.source,
    say: current.say,
  };
  for (const k of ["title", "source", "say"] as const)
    if (base[k] !== wanted[k]) {
      if (base[k] !== current[k]) conflict(k);
      meta[k] = wanted[k];
    }
  avoidConcurrentOverlap(base.nodes, current.nodes, nodes, new Set(automatic));
  const result = scene.safeParse({
    ...meta,
    rev: current.rev + 1,
    nodes,
    links,
    ...(annotations.length ? { annotations } : {}),
  });
  if (!result.success) {
    const ids = new Set(nodes.map((n) => n.id));
    const dependent =
      links.find((l) => !ids.has(l.from) || !ids.has(l.to)) ??
      nodes.find((n) => n.parent && !ids.has(n.parent));
    conflict(dependent?.id ?? result.error.issues[0].message);
  }
  return result.data;
}

export function changedIds(a: Scene, b: Scene) {
  const ids: string[] = [];
  for (const k of ["nodes", "links", "annotations"] as const) {
    const previous = index<Entity>(a[k] ?? []),
      next = index<Entity>(b[k] ?? []);
    for (const id of new Set([...previous.keys(), ...next.keys()]))
      if (!equal(previous.get(id), next.get(id))) ids.push(id);
  }
  return ids;
}
