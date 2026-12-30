import type { Item, Link } from "../scene";
import {
  bounds,
  type Box,
  halfHeight,
  halfWidth,
  labelSize,
  overlaps,
  type Point,
  rowY,
} from "./geometry";

type Label = Box & { lines: string[] };
type Port = Point & { exit: Point; horizontal: boolean; offset: number };
export type Route = Point & {
  path: string;
  points: Point[];
  exits?: [Point, Point];
  label?: Label;
  warning?: string;
};
type Obstacle = Box & { id: string };
export type Routes = Map<string, Route>;

const distance = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const midpoint = (a: Point, b: Point) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
export function intersects(a: Point, b: Point, r: Box, pad = 0) {
  return (
    Math.min(a.x, b.x) < r.x + r.width / 2 + pad &&
    Math.max(a.x, b.x) > r.x - r.width / 2 - pad &&
    Math.min(a.y, b.y) < r.y + r.height / 2 + pad &&
    Math.max(a.y, b.y) > r.y - r.height / 2 - pad
  );
}
function hits(points: Point[], box: Box, pad = 0) {
  return points.some((p, i) => i > 0 && intersects(points[i - 1], p, box, pad));
}

// Assign distinct ports along each side. Order both ends by the opposite
// coordinate, then by the same link ID (including reverse edges).
function ports(nodes: Map<string, Item>, links: Link[]) {
  const groups = new Map<
    string,
    {
      n: Item;
      id: string;
      order: number;
      horizontal: boolean;
      sign: number;
      column?: string;
    }[]
  >();
  function add(n: Item, other: Item, id: string, column?: string) {
    const dx = other.x - n.x,
      dy = other.y - n.y;
    const horizontal =
      !!column || Math.abs(dx) * halfHeight(n) >= Math.abs(dy) * halfWidth(n);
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
    add(a, b, l.id, l.fromColumn);
    add(b, a, l.id, l.toColumn);
  }
  const result = new Map<string, Port>();
  for (const list of groups.values()) {
    list.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    list.forEach(({ n, id, horizontal, sign, column }, i) => {
      const w = halfWidth(n),
        h = halfHeight(n);
      const symbol =
        !("width" in n) && n.kind !== "table" && n.kind !== "chart";
      const span = column ? 16 : symbol ? 70 : (horizontal ? h : w) * 1.5;
      const offset =
        (i - (list.length - 1) / 2) *
        Math.min(46, span / Math.max(1, list.length - 1));
      const row =
        column && n.kind === "table"
          ? rowY(
              n,
              n.columns.findIndex((c) => c.name === column),
            )
          : 0;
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

function simplify(points: Point[]) {
  const result: Point[] = [];
  for (const point of points) {
    const a = result.at(-2),
      b = result.at(-1);
    if (b && distance(b, point) === 0) continue;
    if (
      a &&
      b &&
      ((a.x === b.x && b.x === point.x) || (a.y === b.y && b.y === point.y))
    )
      result.pop();
    result.push({ x: point.x, y: point.y });
  }
  return result;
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
  const axes = (key: "x" | "y") => {
    const values = new Set([s[key], t[key]]);
    for (const r of boxes) {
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

function connect(s: Port, t: Port, boxes: Obstacle[], l: Link): Route {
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
      );
  if (!line)
    return {
      ...midpoint(s, t),
      points: [{ x, y }, end],
      path: "",
      warning: l.id + " has no clear port. Move overlapping objects apart.",
    };
  const points = simplify([{ x, y }, ...line, end]);
  return {
    ...anchor(points),
    exits: [s.exit, t.exit],
    points,
    path: points.map(({ x, y }, i) => (i ? " L" : "M") + x + " " + y).join(""),
  };
}

function labelFor(
  edge: Route,
  text: string,
  boxes: Box[],
  routes: Routes,
): Label {
  const size = labelSize(text);
  const available = (b: Box) =>
    !boxes.some((r) => overlaps(r, b, 6)) &&
    ![...routes.values()].some((r) => r !== edge && hits(r.points, b, 4));
  const candidates = [{ x: edge.x, y: edge.y }];
  for (let i = 1; i < edge.points.length; i++) {
    const a = edge.points[i - 1],
      b = edge.points[i];
    candidates.push(midpoint(a, b));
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
        if (available(label)) return label;
      }
    }
  }
}

export type Network = {
  routes: Routes;
  boxes: Obstacle[];
  keys: Map<string, string>;
};
export function routeGraph(
  nodes: Map<string, Item>,
  edges: Link[],
  previous?: Network,
): Network {
  const links = edges.filter((l) => nodes.has(l.from) && nodes.has(l.to));
  const boxes = [...nodes.values()].map((n) => ({ id: n.id, ...bounds(n) }));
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
    keys = new Map<string, string>();
  for (const l of links) {
    const s = ends.get(l.from + ":" + l.id)!,
      t = ends.get(l.to + ":" + l.id)!;
    const key = JSON.stringify([s, t, l.label]);
    keys.set(l.id, key);
    const old = previous?.routes.get(l.id);
    const keep =
      old &&
      !old.warning &&
      key === previous!.keys.get(l.id) &&
      !dirty.some(
        (b) =>
          hits(old.points, b, 14) || (old.label && overlaps(old.label, b, 8)),
      );
    routes.set(l.id, keep ? old : connect(s, t, boxes, l));
  }
  const occupied: Box[] = [...boxes];
  for (const l of links) {
    const edge = routes.get(l.id)!;
    const text = edge.warning ? "⚠ " + (l.label || l.id) : l.label;
    if (!text) continue;
    const cached = edge.label;
    if (
      cached &&
      !occupied.some((r) => overlaps(r, cached, 6)) &&
      ![...routes.values()].some((r) => r !== edge && hits(r.points, cached, 4))
    )
      occupied.push(cached);
    else {
      const label = labelFor(edge, text, occupied, routes);
      routes.set(l.id, { ...edge, label });
      occupied.push(label);
    }
  }
  return { routes, boxes, keys };
}
