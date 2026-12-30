import { isDeepStrictEqual as equal } from "node:util";

import { bounds, overlaps } from "../shared/layout/geometry";
import { place } from "../shared/layout/place";
import { layoutPlan } from "../shared/layout/plan";
import { type Patch, type Scene, scene } from "../shared/scene";
import { mapView } from "../shared/view";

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

type Intent = Pick<Patch, "automatic" | "relative" | "rigid" | "layout">;
function rebasePlacement(
  base: Scene,
  current: Scene,
  merged: Scene,
  intent: Intent,
) {
  const before = index(base.nodes),
    live = index(current.nodes);
  const automatic = new Set(intent.automatic);
  const relative = new Map(intent.relative?.map((p) => [p.id, p]));
  const selected = new Set(intent.layout?.flat());
  const byId = index(merged.nodes);
  for (const id of selected) {
    const was = before.get(id),
      now = live.get(id),
      n = byId.get(id);
    if (
      !was ||
      !now ||
      !n ||
      was.parent !== now.parent ||
      was.group !== now.group ||
      was.x !== now.x ||
      was.y !== now.y
    )
      conflict(id + ".position");
    // Score the fresh selection around the center the author saw.
    n.x = now.x;
    n.y = now.y;
  }
  const movable = merged.nodes.filter(
    (n) =>
      (!live.has(n.id) && automatic.has(n.id)) ||
      relative.has(n.id) ||
      selected.has(n.id),
  );
  for (const parent of new Set(movable.map((n) => n.parent))) {
    const items = movable.filter((n) => n.parent === parent);
    const ids = new Set(items.map((n) => n.id));
    const view = mapView(merged, parent);
    const move = items.flatMap((n) => {
      if (!view.nodes.has(n.id)) conflict(n.id);
      const target = relative.get(n.id);
      if (!target) return [];
      const { id, relativeTo, side } = target;
      if (!view.nodes.has(relativeTo)) conflict(relativeTo);
      const old = before.get(id),
        now = live.get(id);
      if (old && (!now || old.x !== now.x || old.y !== now.y))
        conflict(id + ".position");
      return [{ id, placement: { relativeTo, side } }];
    });
    // Preserve the internal geometry of a standalone contribution. Attached
    // additions are ranked against the new anchors, except saved fragments.
    const attached = [...view.links.values()].some(
      (l) => ids.has(l.from) !== ids.has(l.to),
    );
    const groups =
      !attached && !move.length && !selected.size
        ? [items.map((n) => n.id)]
        : (intent.rigid ?? []).filter((g) => ids.has(g[0]));
    const input = layoutPlan(
      view,
      {
        action: "update",
        organize: intent.layout
          ?.filter((group) => ids.has(group[0]))
          .map((ids) => ({ action: "layout", ids })),
        move,
        groups: groups.map((g) =>
          g.map((id) => {
            const n = view.nodes.get(id);
            if (!n || !ids.has(id)) conflict(id);
            return { id, x: n.x, y: n.y };
          }),
        ),
      },
      ids,
    );
    const positions = index(place(input));
    for (const n of items) {
      const { x, y } = positions.get(n.id)!;
      n.x = x;
      n.y = y;
    }
  }

  // Never fix a collision by silently changing an explicit position.
  const occupied = current.nodes.filter((n) => !equal(before.get(n.id), n));
  for (const n of merged.nodes) {
    const old = live.get(n.id);
    if (old && equal(bounds(n), bounds(old))) continue;
    const collision = occupied.find(
      (o) =>
        o.id !== n.id &&
        n.parent === o.parent &&
        overlaps(bounds(n), bounds(o)),
    );
    if (collision) conflict(n.id + " overlaps " + collision.id);
  }
}

// Validate the merged scene to protect new links and descendants from stale deletes.
export function reconcile(
  base: Scene,
  wanted: Scene,
  current: Scene,
  intent: Intent = {},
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
  rebasePlacement(base, current, result.data, intent);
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
