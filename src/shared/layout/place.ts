import { graphlib, layout } from "@dagrejs/dagre";

import { candidates, shortlist } from "./candidates";
import { composition, envelope, type Placed, reserved } from "./composition";
import { fitGroup, gap } from "./fit";
import { type Box, overlaps } from "./geometry";
import type { Plan, Positions } from "./plan";
import { selectPlacement } from "./select";

type Node = Plan["nodes"][number];
type Side = "above" | "below" | "left" | "right";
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

export function place(plan: Plan): Positions {
  const { nodes, links, groups = [] } = plan;
  const fixed = new Map<string, Placed>();
  const pending = new Map<string, Node>();
  const automatic = new Map<string, Node>();
  for (const n of nodes) {
    const { id, width, height, at } = n;
    if (!at) automatic.set(id, n);
    else if ("relativeTo" in at) pending.set(id, n);
    else fixed.set(id, { id, width, height, ...at });
  }
  function choose(group: Placed[], rigid = false, previous?: Placed[]) {
    const ctx = composition(group, fixed, plan);
    const obstacles = reserved(group, fixed, plan);
    const options = candidates(
      group,
      fixed,
      ctx,
      obstacles,
      rigid,
      previous && envelope(previous),
    );
    // A readable existing arrangement is a valid contender too. Never
    // displace it just because Dagre prefers another direction.
    if (previous) {
      const blocked = [...obstacles, ...fixed.values()];
      if (
        previous.every(
          (n, i) =>
            !blocked.some((b) => overlaps(n, b, 32)) &&
            !previous.slice(0, i).some((b) => overlaps(n, b, 32)),
        )
      ) {
        options.unshift(previous);
        if (options.length > shortlist) options.pop();
      }
    }
    return selectPlacement(options, fixed, ctx, plan);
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
    for (const n of choose(group, true)) fixed.set(n.id, n);
  }
  // An explicit selection may contain disconnected nodes. Keep the
  // selection together around its old center, in stable scene order.
  for (const section of plan.sections ?? []) {
    const previous = new Map(section.map((p) => [p.id, p]));
    const members = [...automatic.values()].filter((n) => previous.has(n.id));
    if (members.length !== section.length)
      throw Error("Invalid layout selection.");
    const internal = links.filter(
      (l) => previous.has(l.from) && previous.has(l.to),
    );
    const prior = members.map((n) => ({
      ...previous.get(n.id)!,
      width: n.width,
      height: n.height,
    }));
    for (const n of choose(rank(members, internal), false, prior)) {
      fixed.set(n.id, n);
      automatic.delete(n.id);
    }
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
          fitGroup(
            [b],
            [...fixed.values(), ...reserved([b], fixed, plan)],
            target,
            at.side,
          )[0],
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
    const component = [...automatic.values()].filter((n) => ids.has(n.id));
    const internal = links.filter((l) => ids.has(l.from) && ids.has(l.to));
    const group = rank(component, internal);
    for (const n of choose(group)) {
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
