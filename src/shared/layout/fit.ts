import { type Box, overlaps, type Point } from "./geometry";
type Placed = Box & { id: string };
type Side = "above" | "below" | "left" | "right";
export const gap = 64;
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
