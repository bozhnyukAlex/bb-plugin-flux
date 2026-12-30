import { expect, test } from "vitest";

import { diagnose } from "../../src/shared/layout/diagnostics";
import { labelSize } from "../../src/shared/layout/geometry";
import { place } from "../../src/shared/layout/place";
import { layoutPlan } from "../../src/shared/layout/plan";
import { reviewLayout } from "../../src/shared/layout/review";
import { routeGraph } from "../../src/shared/layout/routing";
import { empty, type Item, type Link } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
function tree(count: number) {
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: "n" + i,
    width: [136, 198, 170, 170][i % 4],
    height: [74, 98, 78, 78][i % 4],
  }));
  const links: Link[] = [];
  const link = (i: number, j: number) =>
    links.push({
      id: "l" + links.length,
      from: "n" + i,
      to: "n" + j,
      label: "этап " + i,
    });
  for (let i = 1; i < count; i++) {
    link(Math.floor((i - 1) / 2), i);
    if (i % 7 === 0) link(i, Math.floor((i - 1) / 2));
    if (i % 5 === 0) link(i - 2, i);
  }

  const positions = place({
    nodes,
    links: links.map((l) => ({ ...l, ...labelSize(l.label!) })),
  });
  const byId = new Map<string, Item>(
    positions.map((p, i) => [
      p.id,
      {
        ...nodes[i],
        ...p,
        kind: "vector",
        title: "test",
        color: "ice",
        layers: [{ id: "mark", shapes: [{ type: "circle", r: 20 }] }],
      },
    ]),
  );

  const scene = { ...empty, nodes: [...byId.values()], links };
  return { scene, byId, nodes, links };
}
test.each([24, 80])(
  "adds three blocks to a %i-node graph and lays out the whole selection without overlaps",
  (count) => {
    const { scene } = tree(count);
    const nodes = Array.from({ length: 3 }, (_, i) => ({
      id: "n" + (count + i),
      kind: "vector" as const,
      title: "Node",
      width: [208, 160, 230][i],
      height: [135, 94, 142][i],
      color: "ice" as const,
      layers: [{ id: "mark", shapes: [{ type: "circle" as const, r: 10 }] }],
    }));
    const links = nodes.map((n, i) => ({
      id: "add" + i,
      from: "n" + (count + i - 1),
      to: n.id,
      label: "этап " + (count + i - 1),
    }));
    const change = { action: "update" as const, nodes, links };
    const input = layoutPlan(mapView(scene, undefined), change);
    const positions = place(input);
    expect(positions.slice(0, count)).toEqual(
      scene.nodes.map(({ id, x, y }) => ({ id, x, y })),
    );
    expect(place(input)).toEqual(positions);
    const all = [...scene.nodes, ...nodes].map((n, i) => ({
      ...n,
      ...positions[i],
    }));
    const next = { ...scene, nodes: all, links: [...scene.links, ...links] };
    const actual = mapView(next, undefined);
    const checks = diagnose(actual);
    expect([...checks.issues.values()]).toEqual([]);
    const selected = all.map((n) => ({ ...n, x: 0, y: 0 }));
    const view = mapView({ ...next, nodes: selected }, undefined);
    const layout = layoutPlan(view, {
      action: "update",
      organize: [{ action: "layout", ids: selected.map((n) => n.id) }],
    });
    const points = place(layout);
    const final = mapView(
      { ...next, nodes: selected.map((n, i) => ({ ...n, ...points[i] })) },
      undefined,
    );
    expect([...diagnose(final).issues.values()]).toEqual([]);
    expect(final.network.routes.size).toBe(next.links.length);
  },
);
test.each([24, 80])(
  "reroutes a leaf and a busy junction through obstacles on a %i-node graph",
  (count) => {
    const { scene, byId, nodes, links } = tree(count);
    const view = mapView(scene, undefined);
    const initial = view.network;
    const report = reviewLayout(scene, view, { subtree: true });
    expect.assert(report.status !== "unavailable");
    expect(report.levels).toBe(1);
    // Baseline before joint routing (e7c4672). Prevent replacing a merge
    // with an arbitrary number of crossings, bends or a very long detour.
    const baseline =
      count === 80
        ? { crossings: 81, length: 70524, bends: 279 }
        : { crossings: 8, length: 12913, bends: 64 };
    expect(report.total).toBe(0);
    expect(report.crossings).toBeLessThan(baseline.crossings);
    let length = 0,
      bends = 0;
    for (const { points } of initial.routes.values()) {
      bends += points.length - 2;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1],
          b = points[i];
        expect(a.x === b.x || a.y === b.y).toBe(true);
        length += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      }
    }
    expect(bends).toBeLessThanOrEqual(baseline.bends);
    expect(length).toBeLessThan(baseline.length * 1.03);
    expect(initial.routes.size).toBe(count === 80 ? 105 : 30);
    expect([...initial.routes.values()].some((r) => r.warning)).toBe(false);
    const degrees = nodes
      .map(
        (n) =>
          [
            n.id,
            links.filter((l) => l.to === n.id || l.from === n.id).length,
          ] as const,
      )
      .sort((a, b) => a[1] - b[1]);
    for (const [id, degree] of [degrees[0], degrees.at(-1)!]) {
      const n = byId.get(id)!;
      // At 165–175 units the moved junction blocks another edge's port.
      // This sweep catches repeated expansion of the same visibility rows.
      for (let offset = 5; offset <= 175; offset += 5) {
        byId.set(id, { ...n, x: n.x + offset, y: n.y + offset });
        const next = routeGraph(byId, links, initial);
        // A release recomputes from the persisted scene. The preview must
        // agree down to every bend, anchor, label and blocked-port warning.
        expect(next.routes).toEqual(routeGraph(byId, links).routes);
        const changed = links.filter(
          (l) => initial.routes.get(l.id) !== next.routes.get(l.id),
        );
        expect(changed.length).toBeGreaterThanOrEqual(degree);
        expect(changed.length).toBeLessThan(links.length);
        for (const l of changed) {
          const route = next.routes.get(l.id)!;
          if (route.warning) expect(route.path).toBe("");
          else expect(route.path).toMatch(/^M/);
        }
      }
      byId.set(id, n);
    }
  },
);
