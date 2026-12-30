import type { Item, Link } from "../scene";
import {
  bounds,
  type Box,
  intersects,
  labelSize,
  overlaps,
  type Point,
  portRows,
  portShape,
  simplify,
  type Size,
} from "./geometry";
import { improveRoutes, type Selections } from "./optimize";
export { intersects } from "./geometry";

type Label = Box & { lines: string[]; leader?: Point };
type Port = Point & { exit: Point; horizontal: boolean; offset: number };
export type Route = Point & {
  path: string;
  points: Point[];
  exits?: [Point, Point];
  label?: Label;
  warning?: string;
};
type Obstacle = Box & { id: string; symbol?: boolean; badge?: Box };
type Edge = Link & { fromRow?: number; toRow?: number; caption?: Size };
export type Routes = Map<string, Route>;

const distance = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const midpoint = (a: Point, b: Point) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
function hits(points: Point[], box: Box, pad = 0) {
  return points.some((p, i) => i > 0 && intersects(points[i - 1], p, box, pad));
}

// Assign distinct ports along each side. Order both ends by the opposite
// coordinate, then by the same link ID (including reverse edges).
function ports(nodes: Map<string, Obstacle>, links: Edge[]) {
  const groups = new Map<
    string,
    {
      n: Obstacle;
      id: string;
      order: number;
      horizontal: boolean;
      sign: number;
      column?: number;
    }[]
  >();
  function add(n: Obstacle, other: Obstacle, id: string, column?: number) {
    const dx = other.x - n.x,
      dy = other.y - n.y;
    const horizontal =
      column !== undefined || Math.abs(dx) * n.height >= Math.abs(dy) * n.width;
    const sign = (horizontal ? dx : dy) < 0 ? -1 : 1;
    const key = [n.id, horizontal, sign, column].join(":");
    const list = groups.get(key) ?? [];
    list.push({
      n,
      id,
      horizontal,
      sign,
      column,
      order: horizontal ? other.y : other.x,
    });
    groups.set(key, list);
  }
  for (const l of links) {
    const a = nodes.get(l.from)!,
      b = nodes.get(l.to)!;
    add(a, b, l.id, l.fromRow);
    add(b, a, l.id, l.toRow);
  }
  const result = new Map<string, Port>();
  for (const list of groups.values()) {
    list.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    list.forEach(({ n, id, horizontal, sign, column }, i) => {
      const w = n.width / 2,
        h = n.height / 2,
        symbol = n.symbol;
      const span =
        column !== undefined ? 16 : symbol ? 70 : (horizontal ? h : w) * 1.5;
      const offset =
        (i - (list.length - 1) / 2) *
        Math.min(46, span / Math.max(1, list.length - 1));
      const row = column ?? 0;
      const x = n.x + (horizontal ? sign * (symbol ? 65 : w) : offset);
      const y =
        n.y +
        (horizontal ? row + offset : sign * (symbol && sign < 0 ? 79 : h));
      const exit = horizontal
        ? { x: n.x + sign * (w + 12), y }
        : { x, y: n.y + sign * (h + 12) };
      result.set(n.id + ":" + id, { x, y, exit, horizontal, offset });
    });
  }
  return result;
}

type Region = { min: Point; max: Point };
function region(s: Port, t: Port): Region {
  const points = [s, t, s.exit, t.exit];
  const axis = (f: (...n: number[]) => number) => ({
    x: f(...points.map((p) => p.x)),
    y: f(...points.map((p) => p.y)),
  });
  return { min: axis(Math.min), max: axis(Math.max) };
}

// Only obstacles reachable by the search can supply grid axes. Otherwise
// even a distant edit aligned on one axis could change an unrelated detour.
// Grow until every corridor around the included boxes is clear of the rest.
function gridBoxes({ min, max }: Region, boxes: Box[]) {
  const local = new Set<Box>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const box of boxes) {
      if (local.has(box) || !intersects(min, max, box, 10)) continue;
      local.add(box);
      const w = box.width / 2 + 12,
        h = box.height / 2 + 12;
      min.x = Math.min(min.x, box.x - w);
      max.x = Math.max(max.x, box.x + w);
      min.y = Math.min(min.y, box.y - h);
      max.y = Math.max(max.y, box.y + h);
      changed = true;
    }
  }
  return [...local];
}

// Search the visibility grid by number of bends. Expanding one state sweeps
// an entire unobstructed row or column. The axes only contain actual obstacle
// boundaries and endpoint coordinates, independent of world size and zoom.
function pathBetween(
  s: Point,
  t: Point,
  boxes: Box[],
  horizontal: boolean,
  lane: number,
  area: Region,
) {
  const clear = (a: Point, b: Point) =>
    !boxes.some((r) => intersects(a, b, r, 10));
  if (!clear(s, s) || !clear(t, t)) return;
  const mid = midpoint(s, t);
  if (horizontal)
    mid.x +=
      Math.sign((s.x - t.x) * (t.y - s.y)) *
      Math.min(Math.abs(t.x - s.x) / 3, Math.abs(lane)) *
      Math.sign(lane);
  else
    mid.y +=
      Math.sign((s.y - t.y) * (t.x - s.x)) *
      Math.min(Math.abs(t.y - s.y) / 3, Math.abs(lane)) *
      Math.sign(lane);
  const across = [s, { x: mid.x, y: s.y }, { x: mid.x, y: t.y }, t];
  const down = [s, { x: s.x, y: mid.y }, { x: t.x, y: mid.y }, t];
  for (const line of horizontal ? [across, down] : [down, across])
    if (line.every((p, i) => !i || clear(line[i - 1], p))) return line;
  const local = gridBoxes(area, boxes);
  const axes = (key: "x" | "y") => {
    const values = new Set([s[key], t[key]]);
    for (const r of local) {
      const d = (key === "x" ? r.width : r.height) / 2 + 12;
      values.add(r[key] - d);
      values.add(r[key] + d);
    }
    return [...values].sort((a, b) => a - b);
  };
  const xs = axes("x"),
    ys = axes("y");
  // Settle all two-bend corridors before expanding a deeper grid.
  const corridors = [
    ...xs.map((x) => [s, { x, y: s.y }, { x, y: t.y }, t]),
    ...ys.map((y) => [s, { x: s.x, y }, { x: t.x, y }, t]),
  ];
  const length = (p: Point[]) =>
    distance(p[0], p[1]) + distance(p[1], p[2]) + distance(p[2], p[3]);
  corridors.sort((a, b) => length(a) - length(b));
  for (const line of corridors)
    if (line.every((p, i) => !i || clear(line[i - 1], p))) return line;
  // Every visible interval needs one sweep only. Revisiting a row for
  // each shorter partial path makes a blocked port extremely expensive.
  type State = { index: number; horizontal: boolean; previous?: State };
  const source = ys.indexOf(s.y) * xs.length + xs.indexOf(s.x);
  const target = ys.indexOf(t.y) * xs.length + xs.indexOf(t.x);
  const queue: State[] = [
    { index: source, horizontal },
    { index: source, horizontal: !horizontal },
  ];
  const visited = [new Set<number>(), new Set<number>()];
  const point = (i: number) => ({
    x: xs[i % xs.length],
    y: ys[Math.floor(i / xs.length)],
  });
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head],
      h = state.horizontal;
    const seen = visited[Number(h)];
    if (seen.has(state.index)) continue;
    seen.add(state.index);
    const origin = h
      ? state.index % xs.length
      : Math.floor(state.index / xs.length);
    const size = h ? xs.length : ys.length;
    for (const sign of [-1, 1]) {
      const stride = sign * (h ? 1 : xs.length);
      let i = state.index;
      for (let j = origin + sign; j >= 0 && j < size; j += sign) {
        const next = i + stride;
        if (seen.has(next) || !clear(point(i), point(next))) break;
        if (next === target) {
          const path = [t];
          for (let at: State | undefined = state; at; at = at.previous)
            path.push(point(at.index));
          return path.reverse();
        }
        seen.add(next);
        queue.push({ index: next, horizontal: !h, previous: state });
        i = next;
      }
    }
  }
}

function anchor(points: Point[]) {
  let remaining =
    points.reduce((d, p, i) => (i ? d + distance(points[i - 1], p) : 0), 0) / 2;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1],
      q = points[i],
      length = distance(p, q);
    if (remaining <= length)
      return {
        x: p.x + ((q.x - p.x) * remaining) / length,
        y: p.y + ((q.y - p.y) * remaining) / length,
      };
    remaining -= length;
  }
  return points[0];
}

function connect(
  s: Port,
  t: Port,
  boxes: Obstacle[],
  l: Link,
  area: Region,
): Route {
  const { x, y } = s,
    end = { x: t.x, y: t.y };
  const outside = boxes.filter((b) => b.id !== l.from && b.id !== l.to);
  // Pinned overlapping endpoints can leave no unobstructed exit.
  const blocked = outside.some(
    (b) => intersects(s, s.exit, b) || intersects(t, t.exit, b),
  );
  const line = blocked
    ? undefined
    : pathBetween(
        s.exit,
        t.exit,
        boxes,
        s.horizontal,
        (s.offset + t.offset) / 2,
        area,
      );
  if (!line)
    return {
      ...midpoint(s, t),
      points: [{ x, y }, end],
      path: "",
      warning: l.id + " has no clear port. Move overlapping objects apart.",
    };
  return polyline(simplify([{ x, y }, ...line, end]), [s.exit, t.exit]);
}

function polyline(points: Point[], exits: [Point, Point]): Route {
  return {
    ...anchor(points),
    exits,
    points,
    path: points.map(({ x, y }, i) => (i ? " L" : "M") + x + " " + y).join(""),
  };
}

function labelFor(
  edge: Route,
  size: ReturnType<typeof labelSize>,
  boxes: Box[],
  routes: Routes,
): Label {
  const available = (b: Box) => {
    for (const r of boxes) if (overlaps(r, b, 6)) return false;
    for (const r of routes.values())
      if (r !== edge && r.path && hits(r.points, b, 4)) return false;
    return true;
  };
  const candidates = [{ x: edge.x, y: edge.y }];
  for (let i = 1; i < edge.points.length; i++) {
    const a = edge.points[i - 1],
      b = edge.points[i];
    const center = midpoint(a, b);
    candidates.push(center);
    // A long run can fit a caption even if a junction blocks its midpoint.
    if (distance(a, b) > 2 * (a.y === b.y ? size.width : size.height))
      candidates.push(midpoint(a, center), midpoint(center, b));
  }
  // Search along the route first. If the corridor is narrow, put the text
  // next to the line and retain its exact anchor for the leader.
  for (let ring = 0; ; ring++) {
    for (const p of candidates) {
      const offsets = ring
        ? [
            [0, -ring],
            [0, ring],
            [ring, 0],
            [-ring, 0],
            [ring, ring],
            [-ring, -ring],
            [ring, -ring],
            [-ring, ring],
          ]
        : [[0, 0]];
      for (const [dx, dy] of offsets) {
        const label = { x: p.x + dx * 32, y: p.y + dy * 32, ...size };
        if (!available(label)) continue;
        if (!ring || !edge.path || hits(edge.points, label)) return label;
        return { ...label, leader: p };
      }
    }
  }
}

export type Network = {
  routes: Routes;
  boxes: Obstacle[];
  base: Map<string, { key: string; area: Region; edge: Route }>;
  selections: Selections;
};
function byId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
export function routeGraph(
  nodes: Map<string, Item>,
  edges: Link[],
  previous?: Network,
  parents?: Pick<ReadonlySet<string>, "has">,
): Network {
  return routeGeometry(
    new Map(
      [...nodes].map(([id, n]) => [
        id,
        { id, ...bounds(n), ...portShape(n, parents?.has(id)) },
      ]),
    ),
    edges.map((l) => ({ ...l, ...portRows(l, nodes) })),
    previous,
  );
}

export function routeGeometry(
  nodes: Map<string, Obstacle>,
  edges: Edge[],
  previous?: Network,
): Network {
  // Both selection and label priority must survive undo and restoration
  // of deleted links, which can change their insertion order.
  const links = edges
    .filter((l) => nodes.has(l.from) && nodes.has(l.to))
    .sort(byId);
  const boxes = [...nodes.values()].sort(byId);
  const old = new Map(previous?.boxes.map((b) => [b.id, b]));
  const dirty: Box[] = [];
  for (const box of boxes) {
    const before = old.get(box.id);
    if (
      !before ||
      distance(before, box) ||
      before.width !== box.width ||
      before.height !== box.height
    ) {
      if (before) dirty.push(before);
      dirty.push(box);
    }
    old.delete(box.id);
  }
  dirty.push(...old.values());
  const ends = ports(nodes, links),
    routes: Routes = new Map(),
    base: Network["base"] = new Map();
  for (const l of links) {
    const s = ends.get(l.from + ":" + l.id)!,
      t = ends.get(l.to + ":" + l.id)!;
    const key = JSON.stringify([l.from, l.to, s, t, l.label, l.caption]);
    const prior = previous?.base.get(l.id);
    // Reuse only the initial search. An optimized line may stay clear long
    // after the obstacle or neighboring line that caused the detour is gone.
    if (
      prior?.key === key &&
      !dirty.some((b) => intersects(prior.area.min, prior.area.max, b, 10))
    ) {
      base.set(l.id, prior);
      routes.set(l.id, prior.edge);
    } else {
      const area = region(s, t),
        edge = connect(s, t, boxes, l, area);
      base.set(l.id, { key, area, edge });
      routes.set(l.id, edge);
    }
  }
  const { changes, selections } = improveRoutes(
    links,
    routes,
    boxes,
    previous?.selections,
    dirty,
  );
  for (const [id, points] of changes) {
    routes.set(id, polyline(points, routes.get(id)!.exits!));
  }
  // Always take the first available label site, including newly vacated
  // space. Preserve identity only after resolving the canonical geometry.
  const occupied: Box[] = [...boxes];
  for (const node of nodes.values()) {
    const badge = node.badge;
    if (!badge) continue;
    occupied.push({ ...badge, x: node.x + badge.x, y: node.y + badge.y });
  }
  for (const l of links) {
    const edge = routes.get(l.id)!;
    const text = edge.warning ? "⚠ " + (l.label || l.id) : l.label;
    const size = text
      ? labelSize(text)
      : l.caption
        ? { ...l.caption, lines: [] }
        : undefined;
    const label = size ? labelFor(edge, size, occupied, routes) : undefined;
    if (label) occupied.push(label);
    const cached = previous?.routes.get(l.id);
    if (
      cached &&
      previous!.base.get(l.id)?.key === base.get(l.id)!.key &&
      cached.path === edge.path &&
      cached.label?.x === label?.x &&
      cached.label?.y === label?.y &&
      cached.label?.leader?.x === label?.leader?.x &&
      cached.label?.leader?.y === label?.leader?.y
    )
      routes.set(l.id, cached);
    else if (label) routes.set(l.id, { ...edge, label });
  }
  return { routes, boxes, base, selections };
}
