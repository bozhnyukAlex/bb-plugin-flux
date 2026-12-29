import { graphlib, layout } from "@dagrejs/dagre";

import { type Box, overlaps, type Point } from "./geometry";
import type { Plan, Positions } from "./plan";

type Node = Plan["nodes"][number];
type Placed = Box & { id: string };
type Side = "above" | "below" | "left" | "right";
const gap = 64;
function adjacent(a: Box, b: Box, side: Side, labelWidth: number) {
  const dx = (a.width + b.width) / 2 + gap + labelWidth,
    dy = (a.height + b.height) / 2 + gap;
  switch (side) {
    case "above":
      return { x: a.x, y: a.y - dy };
    case "below":
      return { x: a.x, y: a.y + dy };
    case "left":
      return { x: a.x - dx, y: a.y };
    case "right":
      return { x: a.x + dx, y: a.y };
  }
}

// Treat a new connected component as a rigid group when fitting it among
// existing objects. Candidate centers are aligned to obstacle boundaries.
export function fitGroup(
  group: Placed[],
  fixed: Box[],
  target: Point,
  side?: Side,
) {
  const x = Math.min(...group.map((n) => n.x - n.width / 2)),
    y = Math.min(...group.map((n) => n.y - n.height / 2));
  const width = Math.max(...group.map((n) => n.x + n.width / 2)) - x;
  const height = Math.max(...group.map((n) => n.y + n.height / 2)) - y;
  const center = { x: x + width / 2, y: y + height / 2 };
  const xs = new Set([target.x]),
    ys = new Set([target.y]);
  for (const n of fixed) {
    for (const sign of [-1, 1]) {
      xs.add(n.x + sign * ((width + n.width) / 2 + gap));
      ys.add(n.y + sign * ((height + n.height) / 2 + gap));
    }
  }
  const candidates: Point[] = [];
  for (const a of xs) {
    if ((side === "right" && a < target.x) || (side === "left" && a > target.x))
      continue;
    for (const b of ys) {
      if (
        (side === "below" && b < target.y) ||
        (side === "above" && b > target.y)
      )
        continue;
      candidates.push({ x: a, y: b });
    }
  }
  const distance = (p: Point) => (p.x - target.x) ** 2 + (p.y - target.y) ** 2;
  candidates.sort((a, b) => distance(a) - distance(b));
  for (const candidate of candidates) {
    const box = { ...candidate, width, height };
    if (fixed.some((n) => overlaps(n, box, 32))) continue;
    const result = group.map((n) => ({
      ...n,
      x: n.x + candidate.x - center.x,
      y: n.y + candidate.y - center.y,
    }));
    if (result.every((n) => Math.abs(n.x) <= 50000 && Math.abs(n.y) <= 50000))
      return result;
  }
  throw Error("No free position for " + group.map((n) => n.id).join(", "));
}

function rank(group: Node[], links: Plan["links"]): Placed[] {
  const graph = new graphlib.Graph({ multigraph: true }).setGraph({
    rankdir: "LR",
    nodesep: 64,
    edgesep: 48,
    ranksep: 84,
  });
  for (const n of group)
    graph.setNode("n:" + n.id, { width: n.width, height: n.height });
  for (const l of links)
    graph.setEdge(
      "n:" + l.from,
      "n:" + l.to,
      { width: l.width, height: l.height, labelpos: "c" },
      "e:" + l.id,
    );
  layout(graph);
  return group.map(({ id, width, height }) => {
    const { x, y } = graph.node("n:" + id);
    return { id, x, y, width, height };
  });
}

export function place({
  nodes,
  links,
  obstacles = [],
  groups = [],
}: Plan): Positions {
  const fixed = new Map<string, Placed>();
  const pending = new Map<string, Node>();
  const automatic = new Map<string, Node>();
  for (const n of nodes) {
    const { id, width, height, at } = n;
    if (!at) automatic.set(id, n);
    else if ("relativeTo" in at) pending.set(id, n);
    else fixed.set(id, { id, width, height, ...at });
  }
  for (const members of groups) {
    const group = members.map(({ id, x, y }) => {
      const n = automatic.get(id);
      if (!n)
        throw Error(
          "Expected a new automatic node in the saved fragment: " + id,
        );
      automatic.delete(id);
      return { id, x, y, width: n.width, height: n.height };
    });
    for (const n of fitGroup(group, [...fixed.values(), ...obstacles], {
      x: 0,
      y: 0,
    }))
      fixed.set(n.id, n);
  }
  const neighbors = new Map<string, Set<string>>();
  for (const id of automatic.keys()) neighbors.set(id, new Set());
  for (const { from, to } of links) {
    if (automatic.has(from) && automatic.has(to)) {
      neighbors.get(from)!.add(to);
      neighbors.get(to)!.add(from);
    }
  }
  function resolve() {
    let more = true;
    while (more) {
      more = false;
      for (const [id, n] of pending) {
        const at = n.at!;
        if (!("relativeTo" in at)) continue;
        const anchor = fixed.get(at.relativeTo);
        if (!anchor) continue;
        const b = { id, width: n.width, height: n.height, x: 0, y: 0 };
        const width = links.reduce(
          (w, l) =>
            (l.from === id && l.to === anchor.id) ||
            (l.to === id && l.from === anchor.id)
              ? Math.max(w, l.width)
              : w,
          0,
        );
        const target = adjacent(anchor, b, at.side, width);
        fixed.set(
          id,
          fitGroup([b], [...fixed.values(), ...obstacles], target, at.side)[0],
        );
        pending.delete(id);
        more = true;
      }
    }
  }
  resolve();
  for (const start of automatic.keys()) {
    const ids = new Set([start]);
    for (const id of ids) for (const to of neighbors.get(id)!) ids.add(to);
    const component = [...ids].map((id) => automatic.get(id)!);
    const internal = links.filter((l) => ids.has(l.from) && ids.has(l.to));
    const group = rank(component, internal);
    const edge = links.find(
      (l) =>
        (ids.has(l.from) && fixed.has(l.to)) ||
        (ids.has(l.to) && fixed.has(l.from)),
    );
    let target = { x: 0, y: 0 };
    if (edge) {
      const from = fixed.has(edge.from);
      const anchor = fixed.get(from ? edge.from : edge.to)!;
      const child = group.find((n) => n.id === (from ? edge.to : edge.from))!;
      const p = adjacent(anchor, child, from ? "right" : "left", edge.width);
      target = {
        x: p.x - child.x + Math.max(...group.map((n) => n.x + n.width / 2)) / 2,
        y:
          p.y - child.y + Math.max(...group.map((n) => n.y + n.height / 2)) / 2,
      };
    }
    for (const n of fitGroup(
      group,
      [...fixed.values(), ...obstacles],
      target,
    )) {
      fixed.set(n.id, n);
      automatic.delete(n.id);
    }
    resolve();
  }
  if (pending.size)
    throw Error(
      "Unresolved placement: " +
        [...pending.values()]
          .map(
            (n) =>
              n.id +
              " → " +
              (n.at && "relativeTo" in n.at ? n.at.relativeTo : ""),
          )
          .join(", "),
    );
  return nodes.map(({ id }) => {
    const { x, y } = fixed.get(id)!;
    return { id, x, y };
  });
}
