import { vectors } from "./vectors";
import { test, expect } from "vitest";
import { demo } from "./demo";
import { apply, empty, patch, scene } from "./scene";
import { zoom, route, fit } from "./geometry";

const first = apply(empty, patch.parse({ ...demo, rev: 0 }));
test("moving a node preserves its data and links", () => {
  const edited = apply(first, {
    rev: first.rev,
    move: [{ id: "client", x: 800, y: 90 }],
  });
  expect(edited.nodes[0]).toEqual({ ...first.nodes[0], x: 800, y: 90 });
  expect(edited.links).toEqual(first.links);
  expect(edited.rev).toBe(2);
  expect(first.nodes[0].x).toBe(112);
  expect(() => apply(edited, { rev: 1, drop: ["client"] })).toThrow(
    /map has changed/,
  );
});
test("replacing a chart preserves the manual layout of nearby nodes", () => {
  const chart = first.nodes.find((n) => n.kind === "chart")!;
  const updated = apply(first, {
    rev: 1,
    nodes: [{ ...chart, values: [0, 1] }],
    say: "Updated p95.",
  });
  expect(updated.nodes.filter((n) => n.kind !== "chart")).toEqual(
    first.nodes.filter((n) => n.kind !== "chart"),
  );
  expect(updated.nodes.find((n) => n.kind === "chart")?.values).toEqual([0, 1]);
  expect(updated.nodes.length).toBe(5);
});
test("deleting a node removes only that node and its links", () => {
  const next = apply(first, { rev: 1, drop: ["cache"] });
  expect(next.nodes).toHaveLength(4);
  expect(next.links.map((e) => e.id)).toEqual(["api", "miss", "metric"]);
});
test("invalid scenes are rejected as a whole", () => {
  expect(() =>
    apply(first, {
      rev: 1,
      drop: ["cache"],
      links: [{ id: "typo", from: "missing", to: "model" }],
    }),
  ).toThrow();
  expect(() =>
    apply(first, { rev: 1, move: [{ id: "bad", x: 0, y: 0 }] }),
  ).toThrow();
  expect(() =>
    scene.parse({ ...first, nodes: [...first.nodes, first.nodes[0]] }),
  ).toThrow();
  expect(() => patch.parse({ rev: 1, script: "alert()" })).toThrow();
  expect(() =>
    patch.parse({ rev: 1, nodes: [{ ...first.nodes[4], values: [0] }] }),
  ).toThrow();
  expect(() => patch.parse({ rev: 1 })).toThrow();
});
test("zoom keeps the point under the pointer fixed", () => {
  const cam = fit(first.nodes, { width: 500, height: 780 });
  const focus = { x: 51, y: 224 };
  const enlarged = zoom(cam, focus, 1.8, cam.k);
  expect((focus.x - cam.x) / cam.k).toBeCloseTo(
    (focus.x - enlarged.x) / enlarged.k,
  );
  expect((focus.y - cam.y) / cam.k).toBeCloseTo(
    (focus.y - enlarged.y) / enlarged.k,
  );
  expect(zoom(cam, focus, 1000, cam.k).k).toBe(4);
});
test("links follow a node while dragging", () => {
  const [a, b] = first.nodes;
  expect(route(a, b).path).not.toEqual(route({ ...a, x: 27 }, b).path);
  expect(route(a, { ...b, x: a.x, y: a.y }).path).not.toMatch(/NaN|Infinity/);
});

const table = {
  id: "logs",
  kind: "table",
  title: "audit",
  x: 0,
  y: 0,
  parent: "cache",
  color: "mint",
  columns: [
    { name: "id", type: "uuid", key: "PK" },
    { name: "ref", type: "uuid", nullable: true },
  ],
} as const;
const inside = apply(
  first,
  patch.parse({
    rev: 1,
    nodes: [table, { ...table, id: "ref", x: 600 }],
    links: [
      {
        id: "lookup",
        from: "logs",
        to: "ref",
        motion: "still",
        fromColumn: "ref",
        toColumn: "id",
      },
    ],
  }),
);

test("nested nodes move independently of their parent", () => {
  const edited = apply(inside, {
    rev: 2,
    move: [{ id: "cache", x: 800, y: 650 }],
  });
  expect(edited.nodes.find((n) => n.id === "logs")).toMatchObject({
    parent: "cache",
    x: 0,
    y: 0,
  });
  const [a, b] = edited.nodes.slice(-2);
  expect(route(a, b, edited.links.at(-1)).path).not.toEqual(route(a, b).path);
  const next = apply(
    edited,
    patch.parse({ rev: 3, nodes: [{ ...table, parent: "logs", id: "deep" }] }),
  );
  const result = apply(next, { rev: 4, drop: ["cache"] });
  expect(result.nodes).toHaveLength(4);
  expect(result.links).toHaveLength(3);
});
test("scenes reject cycles, missing parents and invalid column references", () => {
  for (const edit of [
    { nodes: [{ ...table, parent: "none" }] },
    { nodes: [{ ...first.nodes[2], parent: "logs" }] },
    { links: [{ id: "other", from: "client", to: "logs" }] },
    { links: [{ id: "other", from: "logs", to: "ref", toColumn: "missing" }] },
    { nodes: [{ ...table, columns: [table.columns[0], table.columns[0]] }] },
  ])
    expect(() => apply(inside, patch.parse({ rev: 2, ...edit }))).toThrow();
});
test("zooming out exits a large nested map even below 12% zoom", () => {
  const overview = fit(
    [
      { ...first.nodes[0], x: -5000 },
      { ...first.nodes[1], x: 5000 },
    ],
    { width: 500, height: 700 },
  );
  expect(overview.k).toBeLessThan(0.12);
  const next = zoom(overview, { x: 200, y: 200 }, 0.75, overview.k);
  expect(next.k).toBeLessThan(overview.k * 0.8);
});

const windowNode = {
  id: "latency",
  title: "HTTP",
  color: "gold",
  kind: "browser",
  x: 40,
  y: 20,
  width: 800,
  height: 460,
  url: "https://example.test/d/gw?viewPanel=3",
} as const;
test("fitting the map includes browser windows and one patch can resize and navigate them", () => {
  const s = apply(empty, patch.parse({ rev: 0, nodes: [windowNode] }));
  const cam = fit(s.nodes, { width: 828, height: 488 });
  expect(cam.k).toBe(1);
  expect(cam.x + windowNode.x).toBe(414);
  const expanded = {
    ...windowNode,
    width: 1200,
    url: "https://example.test/other",
  };
  const next = apply(s, patch.parse({ rev: 1, nodes: [expanded] }));
  expect(next.nodes).toEqual([expanded]);
  expect(fit(next.nodes, { width: 828, height: 488 }).k).toBeCloseTo(
    800 / 1200,
  );
  expect(route(expanded, { ...windowNode, x: 1800 }).path).toMatch(/^M640 20 /);
});
test("browser windows require valid dimensions and HTTP(S) URLs without credentials", () => {
  for (const invalid of [
    { url: "file:///etc/hosts" },
    { url: "javascript:alert(1)" },
    { url: "data:text/plain,x" },
    { url: "https://name:password@example.test" },
    { url: "//example.test" },
    { width: 0 },
    { height: 450.1 },
    { width: 9999 },
  ]) {
    expect(
      patch.safeParse({ rev: 0, nodes: [{ ...windowNode, ...invalid }] })
        .success,
    ).toBe(false);
  }
});

test("all vector examples can be edited as data", () => {
  const board = apply(empty, patch.parse({ rev: 0, nodes: vectors }));
  expect(board.nodes).toHaveLength(vectors.length);
  const radar = vectors.find((n) => n.id === "radar")!;
  const next = apply(
    board,
    patch.parse({
      rev: 1,
      nodes: [
        {
          ...radar,
          layers: radar.layers.map((l) =>
            l.id === "sweep"
              ? {
                  ...l,
                  animations: [
                    { type: "rotate", duration: 1, values: [0, 360] },
                  ],
                }
              : l,
          ),
        },
      ],
    }),
  );
  expect(next.nodes.find((n) => n.id === "radar")).not.toEqual(radar);
  expect(next.nodes.slice(1)).toEqual(board.nodes.slice(1));
});
test("custom drawings support their own sizes, connection points and nested nodes", () => {
  const custom = { ...vectors[0], id: "custom", width: 370, height: 124 };
  const s = apply(
    empty,
    patch.parse({
      rev: 0,
      nodes: [custom, { ...vectors[1], parent: "custom" }],
    }),
  );
  expect(route(custom, { ...vectors[2], x: 600 }).path).toMatch(/^M185 0 /);
  expect(fit([custom], { width: 398, height: 152 }).k).toBe(1);
  expect(apply(s, { rev: 1, drop: ["custom"] }).nodes).toHaveLength(0);
});
test("vector layers reject markup, external resources and invalid effects", () => {
  const base = vectors[0],
    circle = { type: "circle", r: 8 };
  const layer = { id: "ring", shapes: [circle] };
  for (const layers of [
    [layer, layer],
    [{ ...layer, id: "" }],
    ...[
      { type: "script" },
      { ...circle, onload: "alert(1)" },
      { ...circle, fill: "url(https://example.org)" },
      { type: "path", d: "M10 10<script/>" },
    ].map((s) => [{ ...layer, shapes: [s] }]),
    ...[
      { type: "rotate", duration: 0, values: [0, 90] },
      { type: "translate", duration: 2, values: [1, 2] },
      { type: "opacity", duration: 2, values: [0, 10] },
    ].map((effect) => [{ ...layer, animations: [effect] }]),
    [
      { ...layer, shapes: Array(160).fill(circle) },
      { ...layer, id: "b", shapes: Array(100).fill(circle) },
    ],
  ]) {
    expect(
      patch.safeParse({ rev: 0, nodes: [{ ...base, layers }] }).success,
    ).toBe(false);
  }
});
