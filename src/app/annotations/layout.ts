import type { Diagram } from "../../shared/annotations";
import type { Point, Size } from "../canvas/geometry";

// Use graph depth for rows and stable block order within each row.
// Back edges stay outside the columns, including a return to the first block.
export function diagramLayout(p: Diagram) {
  const incoming = new Map(p.blocks.map((b) => [b.id, 0]));
  const outgoing = new Map<string, string[]>();
  for (const { from, to } of p.paths) {
    incoming.set(to, incoming.get(to)! + 1);
    const list = outgoing.get(from) ?? [];
    list.push(to);
    outgoing.set(from, list);
  }
  const queue = p.blocks.filter((b) => !incoming.get(b.id)).map((b) => b.id);
  const depth = new Map<string, number>();
  for (const id of queue) {
    if (!depth.has(id)) depth.set(id, 0);
    for (const to of outgoing.get(id) ?? []) {
      depth.set(to, Math.max(depth.get(to) ?? 0, depth.get(id)! + 1));
      const count = incoming.get(to)! - 1;
      incoming.set(to, count);
      if (!count) queue.push(to);
    }
  }
  const rows: string[][] = [];
  for (const b of p.blocks) {
    const row = depth.get(b.id) ?? rows.length;
    (rows[row] ??= []).push(b.id);
  }
  const width = 44 + Math.max(...rows.map((row) => row.length)) * 138;
  const points = new Map<string, Point>();
  rows.forEach((row, i) =>
    row.forEach((id, j) =>
      points.set(id, {
        x: width / 2 + (j - (row.length - 1) / 2) * 138,
        y: 24 + i * 88,
      }),
    ),
  );
  return { points, width, height: rows.length * 88 - 40 };
}

export type Box = Point & Size & { priority?: number };
export function overlap(a: Box, b: Box) {
  return (
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  );
}
export function place(
  anchor: Box,
  card: Size,
  side: Diagram["side"],
  size: Size,
  occupied: Box[],
) {
  const { width, height } = card;
  const x = anchor.x + (anchor.width - width) / 2,
    y = anchor.y + (anchor.height - height) / 2;
  const left = anchor.x - width - 22,
    right = anchor.x + anchor.width + 22;
  const above = anchor.y - height - 22,
    below = anchor.y + anchor.height + 22;
  const options = [
    { side: "right", x: right, y },
    { side: "left", x: left, y },
    { side: "above", x, y: above },
    { side: "below", x, y: below },
    { side: "right", x: right, y: above },
    { side: "left", x: left, y: above },
    { side: "right", x: right, y: below },
    { side: "left", x: left, y: below },
  ];
  // In a dense view try the perimeter before covering nearby nodes or wires.
  for (const edge of ["left", "right"]) {
    for (const top of [
      y,
      57,
      (size.height - height) / 2,
      size.height - height - 58,
    ]) {
      options.push({
        side: edge,
        x: edge === "left" ? 10 : size.width - width - 10,
        y: top,
      });
    }
  }
  const clamp = (n: number, min: number, max: number) =>
    Math.max(min, Math.min(n, max));
  return options
    .map((opt) => {
      const box = {
        x: clamp(opt.x, 10, size.width - width - 10),
        y: clamp(opt.y, 57, size.height - height - 58),
        width,
        height,
      };
      const cost =
        occupied.reduce(
          (sum, b) => sum + overlap(box, b) * (b.priority ?? 1),
          0,
        ) +
        overlap(box, anchor) * 5;
      const distance = Math.hypot(box.x - x, box.y - y);
      return {
        box,
        cost:
          cost +
          distance +
          (side !== "auto" && side !== opt.side ? width * height : 0),
      };
    })
    .sort((a, b) => a.cost - b.cost)[0].box;
}

// Keep long callouts away from controls between the mark and its card.
export function leader(from: Point, to: Point, boxes: Box[]) {
  const start = "M" + from.x + " " + from.y;
  const dx = to.x - from.x;
  const crossed = boxes.filter((b) => {
    if (
      b.x <= Math.min(from.x, to.x) ||
      b.x + b.width >= Math.max(from.x, to.x)
    )
      return false;
    const y = from.y + ((to.y - from.y) * (b.x + b.width / 2 - from.x)) / dx;
    return y > b.y - 4 && y < b.y + b.height + 4;
  });
  if (!crossed.length)
    return (
      start + " Q" + (from.x + dx * 0.32) + " " + to.y + " " + to.x + " " + to.y
    );
  const above = Math.min(...crossed.map((b) => b.y)) - 12;
  const below = Math.max(...crossed.map((b) => b.y + b.height)) + 12;
  const y =
    Math.abs(from.y - above) + Math.abs(to.y - above) <
    Math.abs(from.y - below) + Math.abs(to.y - below)
      ? above
      : below;
  const r = Math.sign(dx) * 18;
  return (
    start +
    " Q" +
    from.x +
    " " +
    y +
    " " +
    (from.x + r) +
    " " +
    y +
    " H" +
    (to.x - r) +
    " Q" +
    to.x +
    " " +
    y +
    " " +
    to.x +
    " " +
    to.y
  );
}
