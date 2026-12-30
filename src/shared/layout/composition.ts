import { type Box, type Point } from "./geometry";
import type { Plan } from "./plan";

export type Placed = Box & { id: string };
type Edge = Plan["links"][number];

export function envelope(items: Box[]): Box {
  const x = Math.min(...items.map((n) => n.x - n.width / 2)),
    y = Math.min(...items.map((n) => n.y - n.height / 2));
  const width = Math.max(...items.map((n) => n.x + n.width / 2)) - x;
  const height = Math.max(...items.map((n) => n.y + n.height / 2)) - y;
  return { x: x + width / 2, y: y + height / 2, width, height };
}

// The header extends farther above a group than the bottom padding.
// When reserving room for an incoming frame, mirror those margins around
// the obstacle so that a new heading can never land inside it.
export function framed(box: Box, incoming = false): Box {
  const pad = 20,
    header = 29;
  return {
    x: box.x,
    y: box.y + ((incoming ? 1 : -1) * header) / 2,
    width: box.width + 2 * pad,
    height: box.height + 2 * pad + header,
  };
}

export function reserved(
  group: Placed[],
  fixed: Map<string, Placed>,
  plan: Plan,
) {
  const area = new Map(plan.nodes.map((n) => [n.id, n.area]));
  const own = new Set(
    group.map((n) => area.get(n.id)).filter((i) => i !== undefined),
  );
  const others = new Map<number, Placed[]>();
  const obstacles = [...(plan.obstacles ?? []), ...(plan.reserved ?? [])];
  for (const n of fixed.values()) {
    const k = area.get(n.id);
    if (k === undefined) {
      if (own.size) obstacles.push(n);
    } else if (!own.has(k)) {
      const members = others.get(k) ?? [];
      members.push(n);
      others.set(k, members);
    }
  }
  for (const members of others.values())
    obstacles.push(framed(envelope(members)));
  return own.size ? obstacles.map((b) => framed(b, true)) : obstacles;
}

function bands(points: number[]) {
  const result: number[] = [];
  for (const p of points.sort((a, b) => a - b)) {
    if (!result.length || p - result.at(-1)! > 8) result.push(p);
  }
  return result;
}

// Analyze only the connected neighborhood. A distant, unrelated group is
// an obstacle but cannot determine the direction or spacing of this grid.
export function composition(
  group: Placed[],
  fixed: Map<string, Placed>,
  plan: Plan,
) {
  const ids = new Set(group.map((n) => n.id));
  const areas = new Map(plan.nodes.map((n) => [n.id, n.area]));
  const own = new Set(
    group.map((n) => areas.get(n.id)).filter((i) => i !== undefined),
  );
  const nearby = new Set(
    [...fixed.keys()].filter((id) => {
      const area = areas.get(id);
      return area !== undefined && own.has(area);
    }),
  );
  const incoming = new Map<string, Point[]>();
  const neighbors = new Map<string, string[]>();
  const attach: {
    anchor: Placed;
    child: Placed;
    forward: boolean;
    edge: Edge;
  }[] = [];
  const old: Edge[] = [],
    links: Edge[] = [];
  function connect(a: string, b: string) {
    const list = neighbors.get(a) ?? [];
    list.push(b);
    neighbors.set(a, list);
  }
  for (const edge of plan.links) {
    const a = fixed.get(edge.from),
      b = fixed.get(edge.to);
    if (a && b) {
      old.push(edge);
      connect(a.id, b.id);
      connect(b.id, a.id);
      const list = incoming.get(b.id) ?? [];
      list.push({ x: b.x - a.x, y: b.y - a.y });
      incoming.set(b.id, list);
      continue;
    }
    const anchor = a ?? b;
    if (anchor) {
      const child = group.find((n) => n.id === (a ? edge.to : edge.from));
      if (!child) continue;
      nearby.add(anchor.id);
      attach.push({ anchor, child, forward: !!a, edge });
    } else if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    links.push(edge);
  }
  attach.sort(
    (a, b) =>
      a.anchor.y - b.anchor.y ||
      a.anchor.x - b.anchor.x ||
      a.edge.id.localeCompare(b.edge.id),
  );
  for (const id of nearby)
    for (const other of neighbors.get(id) ?? []) {
      if (areas.get(other) === areas.get(id)) nearby.add(other);
    }
  const context = [...fixed.values()].filter((n) => nearby.has(n.id));
  const columns = bands(context.map((n) => n.x)),
    rows = bands(context.map((n) => n.y));
  function reversals(placed: Placed[]) {
    let count = 0;
    for (const { anchor, child, forward } of attach) {
      if (!forward) continue;
      const n = placed.find((p) => p.id === child.id)!;
      if (
        incoming
          .get(anchor.id)
          ?.some((d) => d.x * (n.x - anchor.x) + d.y * (n.y - anchor.y) < 0)
      )
        count++;
    }
    return count;
  }
  return { attach, context, columns, rows, old, links, reversals };
}
export type Composition = ReturnType<typeof composition>;
