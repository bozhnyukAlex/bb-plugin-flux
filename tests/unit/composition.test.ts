import { expect, test } from "vitest";

import { planEdit } from "../../src/shared/edit";
import { candidates, shortlist } from "../../src/shared/layout/candidates";
import { composition } from "../../src/shared/layout/composition";
import { diagnose } from "../../src/shared/layout/diagnostics";
import { overlaps } from "../../src/shared/layout/geometry";
import { place } from "../../src/shared/layout/place";
import { layoutPlan, plan } from "../../src/shared/layout/plan";
import { extent, fitScale } from "../../src/shared/layout/viewport";
import { empty, type Item } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
import { architecture } from "../architecture";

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

test("the incremental Flux overview fits in four columns with no crossings or movement of earlier blocks", () => {
  function build(reverse: boolean) {
    let scene = empty;
    for (const batch of architecture) {
      const edit = {
        ...batch,
        links: reverse ? [...batch.links!].reverse() : batch.links,
      };
      const v = mapView(scene, undefined);
      const p = plan.parse(layoutPlan(v, edit));
      const next = planEdit(scene, v, undefined, edit, place(p)).scene;
      expect(next.nodes.slice(0, scene.nodes.length)).toEqual(scene.nodes);
      const { issues, crossings } = diagnose(mapView(next, undefined));
      expect([...issues.values()]).toEqual([]);
      expect(crossings).toBe(0);
      scene = next;
    }
    expect(new Set(scene.nodes.map((n) => n.x)).size).toBe(4);
    expect(new Set(scene.nodes.map((n) => n.y)).size).toBe(3);
    return scene.nodes;
  }
  expect(build(false)).toEqual(build(true));
});
test("a long, isolated chain folds into rows with adjacent endpoints", () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    width: 180,
    height: 110,
  }));
  const points = place({
    nodes,
    links: nodes.slice(1).map((n, i) => edge(String(i), n.id)),
  });
  expect(new Set(points.map((n) => n.x)).size).toBeLessThan(6);
  for (const [i, n] of points.slice(1).entries())
    expect(
      Math.abs(n.x - points[i].x) + Math.abs(n.y - points[i].y),
    ).toBeLessThan(300);
});

test("layout improves the old wide Flux overview and keeps an already readable one", () => {
  const old = [
    [-661, 0],
    [-223, 0],
    [206, 0],
    [661, 0],
    [641, -199],
    [1123, -199],
    [1534, -199],
    [-314, 199],
    [115, 236],
    [-314, 398],
    [115, 472],
    [579, 472],
  ];
  let scene = empty;
  for (const edit of architecture) {
    const v = mapView(scene, undefined);
    scene = planEdit(
      scene,
      v,
      undefined,
      edit,
      place(layoutPlan(v, edit)),
    ).scene;
  }
  const organize = {
    action: "update" as const,
    organize: [
      { action: "layout" as const, ids: scene.nodes.map((n) => n.id) },
    ],
  };
  const good = mapView(scene, undefined);
  expect(
    planEdit(
      scene,
      good,
      undefined,
      organize,
      place(layoutPlan(good, organize)),
    ).scene.nodes,
  ).toEqual(scene.nodes);
  const wide = {
    ...scene,
    nodes: scene.nodes.map((n, i) => ({ ...n, x: old[i][0], y: old[i][1] })),
  };
  const v = mapView(wide, undefined);
  expect(diagnose(v).crossings).toBeGreaterThan(0);
  const next = planEdit(
    wide,
    v,
    undefined,
    organize,
    place(layoutPlan(v, organize)),
  ).scene;
  const result = mapView(next, undefined);
  expect(diagnose(result).crossings).toBe(0);
  expect([...diagnose(result).issues.values()]).toEqual([]);
  expect(
    fitScale(extent(next.nodes, result.network.routes), {
      width: 1440,
      height: 812,
    }),
  ).toBeGreaterThan(0.8);
});
