import { expect, test, vi } from "vitest";

import { fit } from "../../src/app/canvas/geometry";
import { CanvasChannel } from "../../src/app/live/channel";
import { reviewLayout } from "../../src/app/live/map-draft";
import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import type { FromCanvas } from "../../src/shared/conversation";
import { propose } from "../../src/shared/draft";
import {
  bounds,
  caption,
  labelSize,
  overlaps,
} from "../../src/shared/layout/geometry";
import { place } from "../../src/shared/layout/place";
import { layoutPlan, plan, positions } from "../../src/shared/layout/plan";
import { intersects, routeGraph } from "../../src/shared/layout/routing";
import {
  apply,
  draftCommand,
  empty,
  type Item,
  type Link,
  type Scene,
  type WidgetNode,
} from "../../src/shared/scene";
import { booking } from "../booking";

function view(scene: Scene) {
  const values = (w: WidgetNode) => w.initial;
  return mapView(scene, undefined, {
    ...presentation(scene.nodes, values),
    values,
    update: vi.fn(),
  });
}
function update(scene: Scene, changes: object) {
  const edit = draftCommand.parse({ action: "update", ...changes });
  const v = view(scene);
  const p = plan.parse(layoutPlan(v, edit));
  const locations = positions.parse(place(p));
  const proposal = propose(scene, scene, v, undefined, edit, locations);
  expect(apply(scene, proposal.patch)).toEqual({
    ...proposal.scene,
    rev: scene.rev + 1,
  });
  return proposal;
}
function item(id: string, x = 0, y = 0): Item {
  return { kind: "service", title: id, color: "ice", id, x, y };
}
function verify(scene: Scene) {
  const { network, describe } = view(scene);
  const { routes, boxes } = network;
  expect(routes.size).toBe(scene.links.length);
  const objects = [...boxes];
  for (const link of scene.links) {
    const edge = routes.get(link.id)!;
    expect(edge.warning).toBeUndefined();
    expect(describe().links.find((l) => l.id === link.id)).toMatchObject({
      x: edge.x,
      y: edge.y,
    });
    expect(edge.path).not.toMatch(/NaN|Infinity/);
    if (link.label) {
      expect(edge.label!.lines.join(" ")).toBe(link.label);
      objects.push({ id: link.id, ...edge.label! });
    }
  }
  for (const a of objects) {
    for (const b of objects)
      if (a !== b)
        expect(overlaps(a, b), a.id + " touches " + b.id).toBe(false);
    for (const l of scene.links) {
      if ([l.id, l.from, l.to].includes(a.id)) continue;
      const path = routes.get(l.id)!.points;
      expect(
        path.some((p, i) => i > 0 && intersects(path[i - 1], p, a)),
        l.id + " crosses " + a.id,
      ).toBe(false);
    }
  }
  for (const size of [
    { width: 1280, height: 760 },
    { width: 375, height: 720 },
  ]) {
    const cam = fit(scene.nodes, size, routes);
    for (const b of objects) {
      expect(
        Math.abs(cam.x + b.x * cam.k - size.width / 2) + (b.width / 2) * cam.k,
      ).toBeLessThan(size.width / 2);
      expect(
        Math.abs(cam.y + b.y * cam.k - size.height / 2) +
          (b.height / 2) * cam.k,
      ).toBeLessThan(size.height / 2);
    }
  }
  return network;
}

test("booking is reproducible and labels stay clear on opposing and parallel paths", () => {
  const a = update(empty, booking);
  expect(update(empty, booking)).toEqual(a);
  const network = verify(a.scene);
  expect(a.scene.nodes).toHaveLength(4);
  expect(booking.nodes!.map((n) => n.id)).toEqual(
    a.scene.nodes.map((n) => n.id),
  );
  const search = network.routes.get("search")!,
    prices = network.routes.get("prices")!;
  expect(search.points[0]).not.toEqual(prices.points.at(-1));
  expect(search.points.at(-1)).not.toEqual(prices.points[0]);
  const b = update(a.scene, {
    links: [
      {
        id: "extra",
        from: "agent",
        to: "hotels",
        label:
          "запрос подробной информации о свободных номерах на указанные даты",
      },
    ],
  });
  const next = verify(b.scene);
  expect(next.routes.get("extra")!.label!.lines.length).toBeGreaterThan(1);
  expect(next.routes.get("extra")!.points[0]).not.toEqual(
    next.routes.get("search")!.points[0],
  );
});
test("chain, branch, cycle, disconnected groups and arbitrary IDs", () => {
  const nodes = ["a", "b", "c", "d", "constructor", "__proto__"].map((id) => ({
    ...item(id),
    x: undefined,
    y: undefined,
  }));
  const links = [
    { id: "ab", from: "a", to: "b" },
    { id: "bc", from: "b", to: "c" },
  ];
  const chain = update(empty, { nodes, links }).scene;
  expect(chain.nodes[0].x).toBeLessThan(chain.nodes[1].x);
  expect(chain.nodes[1].x).toBeLessThan(chain.nodes[2].x);
  verify(chain);
  verify(
    update(empty, {
      nodes,
      links: [
        ...links,
        { id: "ca", from: "c", to: "a" },
        { id: "bd", from: "b", to: "d" },
      ],
    }).scene,
  );
});
test("manual positions survive insertion, caption edits, moves and removal", () => {
  const original = update(empty, booking).scene;
  const moved = update(original, {
    move: [{ id: "booking", placement: { x: 1200, y: 420 } }],
  }).scene;
  const added = update(moved, {
    nodes: [{ ...booking.nodes![0], id: "pay" }],
    links: [{ id: "p", from: "booking", to: "pay" }],
  }).scene;
  expect(added.nodes.slice(0, 4)).toEqual(moved.nodes);
  expect(added.nodes[4].x).toBeGreaterThan(1200);
  const edited = update(added, {
    nodes: [{ ...booking.nodes![3], title: "Новая бронь" }],
    drop: ["pay"],
  }).scene;
  expect(edited.nodes[3]).toMatchObject({
    x: 1200,
    y: 420,
    title: "Новая бронь",
  });
  expect(edited.links).toEqual(moved.links);
});
test.each(["above", "below", "left", "right"])(
  "relative %s resolves references in reverse order and finds space",
  (side) => {
    const near = { relativeTo: "anchor", side };
    const { scene } = update(empty, {
      nodes: [
        { ...booking.nodes![0], id: "a", placement: near },
        { ...booking.nodes![0], id: "b", placement: near },
        item("anchor", 180, 340),
      ],
    });
    const [a, b, anchor] = scene.nodes;
    for (const n of [a, b]) {
      const axis = side === "above" || side === "below" ? "y" : "x";
      expect(
        (n[axis] - anchor[axis]) *
          (side === "above" || side === "left" ? -1 : 1),
      ).toBeGreaterThan(0);
    }
    verify(scene);
  },
);
test("absolute overlap warns without moving nodes, malformed placements and cycles reject the batch", () => {
  const { scene, patch } = update(empty, { nodes: [item("a"), item("b")] });
  expect(reviewLayout(view(scene), patch).join()).toMatch(/a overlaps b/);
  expect(scene.nodes[1]).toMatchObject({ x: 0, y: 0 });
  for (const n of [
    { x: 2 },
    { y: 2 },
    { placement: { x: 2 } },
    { x: 1, y: 2, placement: { relativeTo: "a", side: "below" } },
  ])
    expect(() =>
      draftCommand.parse({
        action: "update",
        nodes: [{ ...booking.nodes![0], ...n }],
      }),
    ).toThrow();
  const relative = (id: string, relativeTo: string) => ({
    ...booking.nodes![0],
    id,
    placement: { relativeTo, side: "right" },
  });
  expect(() =>
    update(empty, { nodes: [relative("a", "b"), relative("b", "a")] }),
  ).toThrow(/a → b/);
  expect(() => update(empty, { nodes: [relative("a", "missing")] })).toThrow(
    /missing/,
  );
  expect(() =>
    update(empty, { nodes: [item("x", 49999), relative("a", "x")] }),
  ).toThrow(/a/);
});
test("only incident and obstructed paths change while dragging an unrelated object", () => {
  const nodes = new Map(
    ["a", "b", "x", "y", "c"].map((id, i) => [
      id,
      item(id, (i % 2) * 900, i < 2 ? 0 : i < 4 ? 800 : 1400),
    ]),
  );
  const links: Link[] = [
    { id: "ab", from: "a", to: "b" },
    { id: "xy", from: "x", to: "y", label: "направление" },
  ];
  const before = routeGraph(nodes, links);
  nodes.set("c", item("c", 450, 0));
  const during = routeGraph(nodes, links, before);
  expect(during.routes.get("ab")!.points.length).toBeGreaterThan(2);
  expect(during.routes.get("xy")).toBe(before.routes.get("xy"));
  verify({ ...empty, nodes: [...nodes.values()], links });
  nodes.delete("c");
  expect(routeGraph(nodes, links, during).routes.get("ab")).toEqual(
    before.routes.get("ab"),
  );
});
test("long captions wrap without truncating, table column ports keep their row", () => {
  const n = { ...item("x"), title: "Описание отеля и информация о тарифе" };
  expect(caption(n).title.join(" ")).toBe(n.title);
  expect(bounds(n).height).toBeGreaterThan(bounds(item("x")).height);
  expect(labelSize("Гость").width).toBeGreaterThan(40);
  const table: Item = {
    ...item("t"),
    kind: "table",
    columns: [
      { name: "id", type: "int" },
      { name: "amount", type: "real" },
    ],
  };
  const links = [{ id: "pay", from: "t", fromColumn: "amount", to: "client" }];
  const r = verify({
    ...empty,
    nodes: [table, item("client", 620)],
    links,
  }).routes.get("pay")!;
  expect(r.points[0]).toEqual({ x: 199, y: 38.5 });
});
test("a late layout response cannot overwrite a more recent local draft", async () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "map", vi.fn());
  let finish!: () => void;
  const deferred = new Promise<never[]>((resolve) => {
    finish = () => resolve([]);
  });
  const current = {
    key: "map",
    context: { draftVersion: 1 },
    details: () => ({}),
    run: vi.fn(() => ({})),
    place: () => deferred,
    pause: vi.fn(),
    progress: vi.fn(),
    cancelCamera: vi.fn(),
  };
  channel.bind(current);
  const pending = channel.dispatch({
    type: "command",
    id: "a",
    version: 1,
    command: { action: "draft_map", edit: booking },
  });
  channel.bind({ ...current, context: { draftVersion: 2 } });
  finish();
  await pending;
  expect(current.run).not.toHaveBeenCalled();
  expect(sent.at(-1)).toMatchObject({
    type: "result",
    text: expect.stringContaining("Stale layout"),
  });
  channel.close();
});

test("the router sweeps around staggered obstacles even when every simple two-bend path is blocked", () => {
  const scene = {
    ...empty,
    nodes: [
      item("a"),
      item("b", 1200),
      item("top", 280, -95),
      item("bottom", 820, 95),
      item("middle", 550, 0),
    ],
    links: [{ id: "edge", from: "a", to: "b", label: "Запрос" }],
  };
  const n = verify(scene);
  expect(n.routes.get("edge")!.points.length).toBeGreaterThan(4);
});
test("all edits in a mixed command use final sizes and only persist resolved coordinates", () => {
  const a = update(empty, {
    nodes: [
      {
        ...item("first"),
        kind: "vector",
        width: 100,
        height: 90,
        layers: [{ id: "box", shapes: [{ type: "circle", r: 22 }] }],
      },
    ],
  }).scene;
  const b = update(a, {
    updates: [{ id: "first", width: 500 }],
    move: [{ id: "first", x: 150, y: 240 }],
    nodes: [
      {
        ...booking.nodes![1],
        placement: { relativeTo: "first", side: "right" },
      },
    ],
  }).scene;
  expect(b.nodes[0]).toMatchObject({ width: 500, x: 150, y: 240 });
  expect(b.nodes[1].x).toBeGreaterThan(500);
  expect(b.nodes[1]).not.toHaveProperty("placement");
  verify(b);
});

test("private windows reserve space without exposing browser identifiers or content in layout input", () => {
  const browser: Item = {
    ...item("confidential"),
    kind: "browser",
    width: 800,
    height: 480,
    url: "https://example.com/hidden",
  };
  const scene = { ...empty, nodes: [browser] };
  const input = layoutPlan(view(scene), booking);
  expect(JSON.stringify(input)).not.toMatch(/confidential|hidden|https/);
  const added = update(scene, booking).scene;
  for (const n of added.nodes.slice(1))
    expect(overlaps(bounds(browser), bounds(n))).toBe(false);
});
test("an obstructed port explicitly reports the conflict instead of drawing through a fixed box", () => {
  const nodes = new Map(
    [item("start"), item("end", 950), item("block", 200)].map((n) => [n.id, n]),
  );
  const links = [{ id: "edge", from: "start", to: "end" }];
  const result = routeGraph(nodes, links);
  expect(result.routes.get("edge")!.warning).toContain("edge");
  expect(result.routes.get("edge")!.path).toBe("");
  nodes.delete("block");
  expect(
    routeGraph(nodes, links, result).routes.get("edge")!.warning,
  ).toBeUndefined();
});
