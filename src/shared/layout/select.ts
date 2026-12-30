import { type Composition, envelope, type Placed } from "./composition";
import { diagnose } from "./diagnostics";
import type { Plan } from "./plan";
import { routeGeometry } from "./routing";

function compare(a: number[], b: number[]) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// Score the same ports, paths and labels used on the canvas. A frame's
// interior is reserved for placement but is not a solid routing obstacle.
export function selectPlacement(
  options: Placed[][],
  fixed: Map<string, Placed>,
  ctx: Composition,
  plan: Plan,
) {
  if (options.length === 1) return options[0];
  const shapes = new Map(plan.nodes.map((n) => [n.id, n]));
  function project(n: Placed) {
    const { symbol, badge } = shapes.get(n.id)!;
    return { ...n, symbol, badge };
  }
  const known = new Map([...fixed].map(([id, n]) => [id, project(n)]));
  for (const [i, box] of (plan.obstacles ?? []).entries()) {
    const id = "\0obstacle" + i;
    known.set(id, { ...box, id, symbol: undefined, badge: undefined });
  }
  function edge({
    id,
    from,
    to,
    fromRow,
    toRow,
    width,
    height,
  }: Plan["links"][number]) {
    return {
      id,
      from,
      to,
      fromRow,
      toRow,
      ...(width && height ? { caption: { width, height } } : {}),
    };
  }
  const prior = ctx.old.map(edge);
  // New edges can redistribute an anchor's ports. Penalize rerouting
  // unrelated lines first, and compare the incident paths after compactness.
  const anchors = new Set(ctx.attach.map((a) => a.anchor.id));
  const stable = new Set(
    prior
      .filter((l) => !anchors.has(l.from) && !anchors.has(l.to))
      .map((l) => l.id),
  );
  const before = routeGeometry(known, prior);
  const edges = [...prior, ...ctx.links.map(edge)];
  const links = new Map(edges.map((l) => [l.id, l]));
  function score(items: Placed[]) {
    const nodes = new Map(known);
    for (const n of items) nodes.set(n.id, project(n));
    const network = routeGeometry(nodes, edges, before);
    const { issues, crossings } = diagnose({ network, nodes, links });
    let errors = 0,
      shared = 0,
      length = 0,
      bends = 0,
      changed = 0,
      disturbed = 0;
    for (const issue of issues.values()) {
      if (issue.severity === "error") errors++;
      else shared += issue.length ?? 0;
    }
    for (const [id, r] of network.routes) {
      const old = before.routes.get(id);
      if (old && old.path !== r.path) {
        changed++;
        if (stable.has(id)) disturbed++;
      }
      bends += r.points.length - 2;
      for (let i = 1; i < r.points.length; i++) {
        length +=
          Math.abs(r.points[i].x - r.points[i - 1].x) +
          Math.abs(r.points[i].y - r.points[i - 1].y);
      }
    }
    let turn = 0;
    if (ctx.attach.length === 1) {
      const { anchor, child } = ctx.attach[0];
      const n = items.find((n) => n.id === child.id)!;
      const dx = Math.abs(n.x - anchor.x),
        dy = Math.abs(n.y - anchor.y);
      turn = Number(ctx.columns.length >= ctx.rows.length ? dy > dx : dx > dy);
    }
    const area = envelope([...ctx.context, ...items]);
    // Balance the cost of long lines with the space needed for a readable
    // overview. Never optimize for the size or zoom of one client's panel.
    return [
      errors,
      issues.size,
      shared,
      crossings,
      ctx.reversals(items),
      turn,
      disturbed,
      Math.max(area.width, area.height * 1.6),
      bends,
      length,
      changed,
    ];
  }
  return options
    .map((items) => ({ items, value: score(items) }))
    .sort((a, b) => compare(a.value, b.value))[0].items;
}
