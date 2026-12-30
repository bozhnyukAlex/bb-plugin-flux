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
