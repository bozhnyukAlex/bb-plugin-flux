import type { Link } from "../scene";
import { type Box, intersects, type Point, simplify } from "./geometry";
import {
  compareQuality,
  crosses,
  type Quality,
  segments,
  sharedLength,
} from "./quality";
import type { Routes } from "./routing";

// Keep routing local: try a bounded set of lanes either side of a
// segment, and at most one extra dogleg. Long detours make labels and the
// direction of travel harder to follow than a simple crossing.
const lane = 16;
const reach = 8 * lane;
const gap = lane / 2;
// Prefer a full lane. A narrow corridor may only have room for the minimum gap.
const shifts = [
  ...Array.from({ length: reach / lane }, (_, i) => (i + 1) * lane),
  gap,
];

type Track = ReturnType<typeof track>;
function track(link: Link, points: Point[], exits: [Point, Point]) {
  const lines = segments(link, { points, exits });
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity,
    length = 0;
  for (const p of points) {
    left = Math.min(left, p.x);
    right = Math.max(right, p.x);
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y);
  }
  for (const s of lines) length += s.end - s.start;
  return { link, points, exits, lines, left, right, top, bottom, length };
}

function cost(path: Track): Quality {
  return {
    sharedPairs: 0,
    sharedLength: 0,
    crossings: 0,
    crowded: 0,
    bends: path.points.length - 2,
    length: path.length,
  };
}

function nearby(a: Track, b: Track, pad: number) {
  return (
    a.right + pad >= b.left &&
    b.right + pad >= a.left &&
    a.bottom + pad >= b.top &&
    b.bottom + pad >= a.top
  );
}

function measure(a: Track, b: Track, score: Quality) {
  if (!nearby(a, b, gap)) return;
  let shared = 0;
  for (const s of a.lines)
    for (const t of b.lines) {
      if (s.horizontal === t.horizontal) {
        if (s.line === t.line) {
          shared += sharedLength(s, t);
          // Two elbows facing each other across a tiny gap look connected.
          const distance = Math.max(s.start - t.end, t.start - s.end);
          if (distance >= 0 && distance < gap) score.crowded++;
        } else if (
          Math.abs(s.line - t.line) < gap &&
          s.start < t.end &&
          t.start < s.end
        )
          score.crowded++;
      } else if (crosses(s, t, true)) score.crossings++;
    }
  if (shared > 0) {
    score.sharedPairs++;
    score.sharedLength += shared;
  }
}

// A shortened path must still leave each port in its original direction,
// including the full stub. Simplification alone could erase a U-turn.
function leaves(port: Point, exit: Point, bend: Point) {
  return port.x === exit.x
    ? bend.x === exit.x && (bend.y - exit.y) * (exit.y - port.y) >= 0
    : bend.y === exit.y && (bend.x - exit.x) * (exit.x - port.x) >= 0;
}

function withinReach(path: Track, b: Box) {
  return intersects(
    { x: path.left, y: path.top },
    { x: path.right, y: path.bottom },
    b,
    reach + 10,
  );
}

// Keep the exits fixed. Slide individual runs of an existing detour, then
// consider both ways around the obstacles between the two ports.
function alternatives(path: Track, boxes: Box[]) {
  const { points, exits, link } = path;
  const [s, t] = exits,
    first = points[0],
    last = points.at(-1)!;
  const result = [path];
  const local = boxes.filter((b) => withinReach(path, b));
  function add(line: Point[]) {
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1],
        b = line[i];
      for (const box of local) if (intersects(a, b, box, 10)) return;
    }
    const candidate = simplify([first, ...line, last]);
    if (
      candidate.length < 2 ||
      candidate.length > points.length + 2 ||
      !leaves(first, s, candidate[1]) ||
      !leaves(last, t, candidate.at(-2)!)
    )
      return;
    const next = track(link, candidate, exits);
    if (next.length > path.length + 2 * reach) return;
    for (let i = 0; i < next.lines.length; i++) {
      const a = next.lines[i];
      for (let j = i + 2; j < next.lines.length; j++) {
        const b = next.lines[j];
        if (
          a.horizontal === b.horizontal
            ? a.line === b.line && a.start <= b.end && b.start <= a.end
            : crosses(a, b, true)
        )
          return;
      }
    }
    result.push(next);
  }
  const core = [s, ...points.slice(1, -1), t];
  for (let i = 1; i < points.length - 2; i++) {
    const a = points[i],
      b = points[i + 1];
    const axis = a.x === b.x ? "x" : "y";
    for (const d of shifts)
      for (const delta of [-d, d]) {
        const line = core.slice();
        line[i] = { ...a, [axis]: a[axis] + delta };
        line[i + 1] = { ...b, [axis]: b[axis] + delta };
        add(line);
      }
  }
  for (const axis of ["x", "y"] as const) {
    const mid = (s[axis] + t[axis]) / 2;
    const lanes = new Set([s[axis], t[axis], mid]);
    for (const box of local) {
      if (!intersects(s, t, box, 10)) continue;
      const d = (axis === "x" ? box.width : box.height) / 2 + 12;
      lanes.add(box[axis] - d);
      lanes.add(box[axis] + d);
    }
    for (const v of lanes) {
      if (
        v < Math.min(s[axis], t[axis]) - reach ||
        v > Math.max(s[axis], t[axis]) + reach
      )
        continue;
      add([s, { ...s, [axis]: v }, { ...t, [axis]: v }, t]);
    }
  }
  return result;
}

function score(path: Track, others: Track[]) {
  const value = cost(path);
  for (const other of others) measure(path, other, value);
  return value;
}

function together(a: Track, b: Track, x: Quality, y: Quality) {
  const sum: Quality = {
    sharedPairs: x.sharedPairs + y.sharedPairs,
    sharedLength: x.sharedLength + y.sharedLength,
    crossings: x.crossings + y.crossings,
    crowded: x.crowded + y.crowded,
    bends: x.bends + y.bends,
    length: x.length + y.length,
  };
  measure(a, b, sum);
  return sum;
}

// A choice depends on the paths in reach at this point in the pass,
// plus every obstacle a candidate could meet. Retain one calculation only.
function sameTrack(a: Track, b: Track) {
  if (a.points === b.points) return true;
  const same = (p: Point, q: Point) => p.x === q.x && p.y === q.y;
  return (
    a.link.id === b.link.id &&
    a.link.from === b.link.from &&
    a.link.to === b.link.to &&
    a.points.length === b.points.length &&
    same(a.exits[0], b.exits[0]) &&
    same(a.exits[1], b.exits[1]) &&
    a.points.every((p, i) => same(p, b.points[i]))
  );
}

type Selection = { inputs: Track[]; first: Track; second?: Track };
export type Selections = Map<string, Selection>;

function select(a: Track, b: Track | undefined, others: Track[], boxes: Box[]) {
  if (!b) {
    let best = score(a, others),
      first = a;
    if (best.crossings)
      for (const next of alternatives(a, boxes)) {
        if (next === a) continue;
        const value = score(next, others);
        if (compareQuality(value, best) < 0) {
          first = next;
          best = value;
        }
      }
    return { first };
  }
  const choices = (p: Track) =>
    alternatives(p, boxes).map((path) => ({
      path,
      value: score(path, others),
    }));
  const left = choices(a),
    right = choices(b);
  let best = together(a, b, left[0].value, right[0].value),
    first = a,
    second = b;
  for (const x of left)
    for (const y of right) {
      const value = together(x.path, y.path, x.value, y.value);
      if (compareQuality(value, best) < 0) {
        best = value;
        first = x.path;
        second = y.path;
      }
    }
  return { first, second };
}

// Compare each conflicting pair against the same surrounding paths. Only
// their contributions to the level score can change. One pass over merged
// paths, then one pass over crossings keeps the work bounded.
export function improveRoutes(
  links: Link[],
  routes: Routes,
  boxes: Box[],
  previous?: Selections,
  dirty: Box[] = [],
) {
  const selections: Selections = new Map();
  const paths = links.flatMap((link) => {
    const route = routes.get(link.id)!;
    return route.exits ? [track(link, route.points, route.exits)] : [];
  });
  const conflicts: [number, number][] = [];
  const crossing = new Set<number>();
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      const value = cost(paths[i]);
      measure(paths[i], paths[j], value);
      if (value.sharedPairs) conflicts.push([i, j]);
      if (value.crossings) {
        crossing.add(i);
        crossing.add(j);
      }
    }
  }
  function choose(i: number, j?: number) {
    const a = paths[i],
      b = j === undefined ? undefined : paths[j];
    if (b) {
      const current = cost(a);
      measure(a, b, current);
      if (!current.sharedPairs) return;
    }
    const others = paths.filter(
      (p) =>
        p !== a &&
        p !== b &&
        (nearby(a, p, reach + gap) || (b && nearby(b, p, reach + gap))),
    );
    const key = JSON.stringify([a.link.id, b?.link.id]);
    const inputs = b ? [a, b, ...others] : [a, ...others];
    const prior = previous?.get(key);
    const keep =
      prior &&
      inputs.length === prior.inputs.length &&
      inputs.every((p, k) => sameTrack(p, prior.inputs[k])) &&
      !dirty.some((box) => withinReach(a, box) || (b && withinReach(b, box)));
    const choice: Selection = keep
      ? prior
      : { inputs, ...select(a, b, others, boxes) };
    selections.set(key, choice);
    paths[i] = choice.first;
    if (j !== undefined) paths[j] = choice.second!;
  }
  for (const [i, j] of conflicts) choose(i, j);
  for (const i of crossing) choose(i);
  const changes = new Map<string, Point[]>();
  for (const path of paths) {
    if (path.points !== routes.get(path.link.id)!.points)
      changes.set(path.link.id, path.points);
  }
  return { changes, selections };
}
