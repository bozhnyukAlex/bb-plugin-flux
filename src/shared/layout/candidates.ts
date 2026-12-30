import { type Composition, envelope, type Placed } from "./composition";
import { gap, tryFit } from "./fit";
import { type Box, overlaps, type Point } from "./geometry";

const beam = 32;
export const shortlist = 8;

function estimate(
  items: Placed[],
  fixed: Map<string, Placed>,
  ctx: Composition,
) {
  const next = new Map(items.map((n) => [n.id, n]));
  let sum = 0;
  for (const l of ctx.links) {
    const a = next.get(l.from) ?? fixed.get(l.from),
      b = next.get(l.to) ?? fixed.get(l.to);
    if (a && b) sum += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }
  return sum;
}

// Reuse free cells before extending the dominant axis. Dimensions include
// clearance for labels between successive rows, independent of the camera.
function cells(
  group: Placed[],
  ctx: Composition,
  blocked: Box[],
  sign: number,
) {
  const { columns, rows, context } = ctx;
  const vertical = rows.length > columns.length;
  const across = vertical ? rows : columns,
    down = vertical ? columns : rows;
  const size = vertical ? "width" : "height";
  const extent = Math.max(
    ...group.map((n) => n[size]),
    ...context.map((n) => n[size]),
  );
  const step = extent + 2 * gap + Math.max(0, ...ctx.links.map((l) => l[size]));
  const slots: Point[] = [];
  const max = {
    width: Math.max(...group.map((n) => n.width)),
    height: Math.max(...group.map((n) => n.height)),
  };
  function row(y: number) {
    for (const x of across) {
      const p = vertical ? { x: y, y: x } : { x, y };
      if (Math.abs(x) > 50000 || Math.abs(y) > 50000) continue;
      if (!blocked.some((n) => overlaps({ ...p, ...max }, n, 32)))
        slots.push(p);
    }
  }
  for (const y of down) row(y);
  const end = sign === 1 ? down.at(-1)! : down[0];
  for (let i = 1; i <= group.length && slots.length < group.length; i++)
    row(end + i * sign * step);
  return slots;
}

// Assign one node at a time, retaining a bounded set of partial layouts.
// The expensive router sees only the final shortlist, never permutations.
function assign(
  group: Placed[],
  slots: Point[],
  fixed: Map<string, Placed>,
  ctx: Composition,
) {
  let states = [{ items: [] as Placed[], cost: 0 }];
  for (const n of group) {
    const next: typeof states = [];
    for (const state of states)
      for (const p of slots) {
        const item = { ...n, ...p };
        if (state.items.some((m) => overlaps(m, item, 32))) continue;
        const items = [...state.items, item];
        next.push({ items, cost: estimate(items, fixed, ctx) });
      }
    states = next.sort((a, b) => a.cost - b.cost).slice(0, beam);
  }
  return states.map((s) => s.items);
}

export function candidates(
  group: Placed[],
  fixed: Map<string, Placed>,
  ctx: Composition,
  obstacles: Box[],
  rigid = false,
  origin: Point = { x: 0, y: 0 },
) {
  const blocked = [...fixed.values(), ...obstacles];
  const center = envelope(group);
  const options: Placed[][] = [];
  const targets: Point[] = [];
  for (const { anchor, child, forward, edge } of ctx.attach) {
    const x = anchor.x + center.x - child.x,
      y = anchor.y + center.y - child.y;
    const dx = (anchor.width + child.width) / 2 + gap + edge.width;
    const dy = (anchor.height + child.height) / 2 + gap + edge.height;
    targets.push(
      { x: x + (forward ? dx : -dx), y },
      { x, y: y + dy },
      { x, y: y - dy },
    );
  }
  if (!targets.length) targets.push(origin);
  // A single rigid translation is always considered, including for large
  // components and saved fragments whose internal spacing must survive.
  for (const target of targets.slice(0, 12)) {
    const fit = tryFit(group, blocked, target);
    if (fit) options.push(fit);
  }
  // Fold a wide flow at row ends. Rank order works for chains, while
  // creation order often keeps a branch next to the path it explains.
  if (
    !rigid &&
    !ctx.attach.length &&
    group.length > 1 &&
    (!ctx.links.length ||
      (group.length >= 6 && center.width > 2 * center.height))
  ) {
    const dx =
      Math.max(...group.map((n) => n.width)) +
      gap +
      Math.max(0, ...ctx.links.map((l) => l.width));
    const dy =
      Math.max(...group.map((n) => n.height)) +
      2 * gap +
      Math.max(0, ...ctx.links.map((l) => l.height));
    const columns = Math.max(
      2,
      Math.ceil(Math.sqrt((group.length * 1.6 * dy) / dx)),
    );
    function fold(order: Placed[], width: number) {
      const folded = order.map((n, i) => {
        const row = Math.floor(i / width),
          col = i % width;
        return { ...n, x: dx * (row % 2 ? width - 1 - col : col), y: dy * row };
      });
      const fit = tryFit(folded, blocked, origin);
      if (fit) options.push(fit);
    }
    const ranked = [...group].sort((a, b) => a.x - b.x || a.y - b.y);
    fold(ranked, columns);
    if (ctx.links.length && group.length <= 24) {
      for (const width of [columns - 1, columns, columns + 1]) {
        if (width >= 2 && width < group.length) fold(group, width);
      }
    }
  }
  if (
    !rigid &&
    ctx.context.length &&
    group.length <= 10 &&
    ctx.columns.length * ctx.rows.length <= 64
  ) {
    for (const sign of [1, -1]) {
      const slots = cells(group, ctx, blocked, sign);
      if (slots.length >= group.length)
        options.push(...assign(group, slots, fixed, ctx));
    }
  }
  const unique = new Map<string, Placed[]>();
  for (const items of options)
    unique.set(JSON.stringify(items.map((n) => [n.x, n.y])), items);
  const sorted = [...unique.values()]
    .map((items) => ({ items, cost: estimate(items, fixed, ctx) }))
    .sort((a, b) => a.cost - b.cost);
  if (!sorted.length)
    throw Error("No free position for " + group.map((n) => n.id).join(", "));
  return sorted.slice(0, shortlist).map((s) => s.items);
}
