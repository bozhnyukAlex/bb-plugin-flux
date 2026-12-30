import { expect, test } from "vitest";

import { candidates, shortlist } from "../../src/shared/layout/candidates";
import { composition } from "../../src/shared/layout/composition";
import { overlaps } from "../../src/shared/layout/geometry";
import { layoutPlan } from "../../src/shared/layout/plan";
import { empty, type Item } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
const box = (id: string, x: number, y = 0) => ({
  id,
  x,
  y,
  width: 208,
  height: 135,
});
const edge = (from: string, to: string) => ({
  id: from + to,
  from,
  to,
  width: 0,
  height: 0,
});
test("composition sees all attachments and the incoming flow, not remote rows", () => {
  const fixed = [
    box("a", 0),
    box("b", 400, 2),
    box("c", 800),
    box("d", 333, 500),
    box("e", -400, 500),
  ];
  const group = [box("x", 0)];
  const nodes = [...fixed, ...group].map((n) => ({
    ...n,
    area: n.id === "e" ? 1 : n.id === "x" ? undefined : 0,
  }));
  const links = [
    edge("a", "b"),
    edge("b", "c"),
    edge("c", "x"),
    edge("x", "b"),
    edge("a", "e"),
  ];
  for (const edges of [links, [...links].reverse()]) {
    const ctx = composition(group, new Map(fixed.map((n) => [n.id, n])), {
      nodes,
      links: edges,
    });
    expect(ctx.columns).toEqual([0, 400, 800]);
    expect(ctx.rows).toEqual([0]);
    expect(ctx.attach.map((a) => a.anchor.id)).toEqual(["c", "b"]);
    expect(ctx.reversals([box("x", 400, 200)])).toBe(1);
    expect(ctx.reversals([box("x", 900, 200)])).toBe(0);
  }
});
test("placement gets anonymous areas without names or content", () => {
  const nodes: Item[] = ["a", "b", "c"].map((id, i) => ({
    id,
    x: 400 * i,
    y: 0,
    kind: "service",
    title: "secret",
    group: i < 2 ? "private" : "other",
    color: "ice",
  }));
  const input = layoutPlan(mapView({ ...empty, nodes }, undefined), {
    action: "update",
  });
  expect(input.nodes.map((n) => n.area)).toEqual([0, 0, 1]);
  expect(JSON.stringify(input)).not.toMatch(/secret|private|other/);
});

test("bounded placement reuses a gap, honors obstacles and preserves the internal geometry of fragments", () => {
  const fixed = new Map(
    [box("a", 0), box("b", 400), box("c", 800), box("d", 0, 300)].map((n) => [
      n.id,
      n,
    ]),
  );
  const items = [box("x", 0), box("y", 378), box("z", 756)];
  const links = [
    edge("b", "x"),
    edge("x", "y"),
    edge("y", "z"),
    edge("z", "c"),
    edge("a", "b"),
    edge("b", "c"),
    edge("c", "d"),
  ];
  const ctx = composition(items, fixed, {
    nodes: [...fixed.values(), ...items],
    links,
  });
  const blocked = box("window", 800, 300);
  const options = candidates(items, fixed, ctx, [blocked]);
  expect(options.length).toBeGreaterThan(1);
  expect(options.length).toBeLessThanOrEqual(shortlist);
  expect(
    options.some((group) => group.some((n) => n.x === 400 && n.y === 300)),
  ).toBe(true);
  for (const group of options)
    for (const item of group)
      for (const other of [...fixed.values(), blocked])
        expect(overlaps(item, other)).toBe(false);
  for (const [x, y, z] of candidates(items, fixed, ctx, [blocked], true)) {
    expect(y.x - x.x).toBe(378);
    expect(z.x - x.x).toBe(756);
  }
});
