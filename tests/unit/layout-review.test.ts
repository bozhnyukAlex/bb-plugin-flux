import { expect, test } from "vitest";

import { diagnose } from "../../src/shared/layout/diagnostics";
import { insideBadge, overlaps } from "../../src/shared/layout/geometry";
import { reviewEdit, reviewLayout } from "../../src/shared/layout/review";
import { routeGraph } from "../../src/shared/layout/routing";
import { presentation } from "../../src/shared/presentation";
import {
  apply,
  empty,
  type Item,
  type Scene,
  type WidgetNode,
} from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
import { scenario } from "../widgets";

function card(id: string, x = 0, y = 0, parent?: string): Item {
  return {
    id,
    x,
    y,
    parent,
    title: id,
    color: "ice",
    kind: "vector",
    width: 208,
    height: id === "graph" ? 154 : 135,
    layers: [{ id: "mark", shapes: [{ type: "circle", r: 10 }] }],
  };
}
function edges(text: string) {
  return text.split(" ").map((entry) => {
    const [id, from, to] = entry.split(":");
    return { id, from, to };
  });
}
function delta(a: Scene, b: Scene, parent?: string) {
  return reviewEdit(
    parent ?? null,
    "saved",
    () => mapView(a, parent),
    () => mapView(b, parent),
  );
}
function review(scene: Scene, parent?: string) {
  return reviewLayout(scene, mapView(scene, parent), { subtree: true });
}

test("Flux architecture investigation separates both merged paths without moving any objects", () => {
  // Actual dimensions and connections from the two affected levels. Omit
  // artwork, captions and the six unrelated subgraphs from the recording.
  const row = (names: string[], y: number, parent?: string) =>
    names.map((id, i) => card(id, i * 420, y, parent));
  const first = apply(empty, {
    rev: 0,
    nodes: row(["human", "panel", "voice", "executor"], 0),
    links: edges("ask:human:panel audio:panel:voice delegate:voice:executor"),
  });
  const second = apply(first, {
    rev: 1,
    nodes: [
      card("bridge", 1260, 285),
      card("channel", 840, 285),
      card("scene", 420, 285),
    ],
    links: edges(
      "realtime:voice:bridge live:executor:bridge map_command:bridge:channel view:panel:channel sync:panel:scene write:channel:scene",
    ),
  });
  const third = apply(second, {
    rev: 2,
    nodes: [
      card("main", 0, 285),
      ...row(["native", "worker", "tasks", "memory"], 570),
    ],
    links: edges(
      "chat:human:main dictate:panel:main standard:main:native delegated:worker:native commit:native:scene work:channel:tasks materials:channel:memory launch:tasks:worker publish:worker:tasks save:tasks:memory",
    ),
  });
  for (const [a, b] of [
    [empty, first],
    [first, second],
    [second, third],
  ]) {
    expect(delta(a, b)).toMatchObject({
      status: "clear",
      total: 0,
      changes: [],
    });
  }
  // Same investigation with all explicit placements removed from the
  // three agent calls. Freeze the measured coordinates to isolate routing.
  const automatic = {
    ...third,
    nodes: [
      card("human", -661),
      card("panel", -223),
      card("voice", 206),
      card("executor", 661),
      card("bridge", 641, -199),
      card("channel", 1123, -199),
      card("scene", 1534, -199),
      card("main", -314, 199),
      card("native", 115, 236),
      card("worker", -314, 398),
      card("tasks", 115, 472),
      card("memory", 579, 472),
    ],
    links: third.links.map((l) =>
      l.id === "sync" ? { ...l, label: "Чтение и правки" } : l,
    ),
  };
  const auto = review(automatic);
  expect.assert(auto.status !== "unavailable");
  expect(auto.total).toBe(0);
  expect(auto.crossings).toBeLessThan(16);
  const sync = mapView(automatic, undefined).network.routes.get("sync")!;
  expect(sync.label).toBeDefined();
  expect(sync.label!.leader).toBeUndefined();
  const nested = apply(third, {
    rev: 3,
    nodes: [
      ...row(["dispatch", "marks", "result"], 285, "channel"),
      card("canvasTool", 420, 0, "channel"),
      card("local", 840, 0, "channel"),
      card("graph", 420, 570, "channel"),
      card("shared", 840, 570, "channel"),
    ],
    links: edges(
      "nav:dispatch:canvasTool art:dispatch:marks mutate:dispatch:graph present:canvasTool:local temp:marks:local persist:marks:shared graphPatch:graph:shared info:local:result drawn:shared:result",
    ),
  });
  expect(delta(third, nested, "channel")).toMatchObject({
    level: "channel",
    total: 0,
    changes: [],
  });
  expect(delta(third, nested)).toMatchObject({ total: 0, changes: [] });
  expect(review(nested)).toMatchObject({
    levels: 2,
    total: 0,
    crossings: 0,
    issues: [],
  });
  for (const [level, ids] of [
    [undefined, ["realtime", "view"]],
    ["channel", ["nav", "temp"]],
  ] as const) {
    const { network } = mapView(nested, level);
    expect(network.routes.size).toBe(level ? 9 : 19);
    for (const id of ids)
      expect(network.routes.get(id)?.points).toHaveLength(4);
    for (const { id, x, y } of nested.nodes.filter((n) => n.parent === level)) {
      expect(network.boxes).toContainEqual(
        expect.objectContaining({ id, x, y }),
      );
    }
  }
  const child = mapView(nested, "channel").network.routes;
  // A short interruption in an otherwise straight line looks like a joint.
  expect(
    child.get("temp")!.points[1].y - child.get("nav")!.points[2].y,
  ).toBeGreaterThanOrEqual(8);
  const moved = apply(nested, {
    rev: 4,
    move: [{ id: "voice", x: 862, y: 0 }],
  });
  expect(delta(nested, moved)).toMatchObject({
    total: 0,
    status: "clear",
    changes: [],
  });
  expect(review(moved)).toMatchObject({ total: 0, issues: [] });
  const final = apply(moved, {
    rev: 5,
    move: moved.nodes
      .filter((n) => n.parent === "channel" && n.y)
      .map(({ id, x, y }) => ({ id, x, y: y === 285 ? 265 : 530 })),
  });
  expect(delta(moved, final, "channel")).toMatchObject({
    changes: [],
  });
  expect(review(final)).toMatchObject({
    levels: 2,
    status: "clear",
    total: 0,
    issues: [],
  });
});

test("captions clear the actual nested-level badge during a drag and after release", () => {
  const parent = card("parent", 160, 96);
  const scene = {
    ...empty,
    nodes: [card("a"), card("b", 420), parent],
    links: [{ id: "edge", from: "a", to: "b", label: "Выбор и указатель" }],
  };
  const plain = mapView(scene, undefined);
  const nested = mapView(
    { ...scene, nodes: [...scene.nodes, card("c", 0, 0, "parent")] },
    undefined,
  );
  const badge = insideBadge(parent);
  badge.x += parent.x;
  badge.y += parent.y;
  const label = plain.network.routes.get("edge")!.label!;
  expect(overlaps(label, badge)).toBe(true);
  expect(overlaps(nested.network.routes.get("edge")!.label!, badge)).toBe(
    false,
  );
  const preview = routeGraph(
    plain.nodes,
    scene.links,
    plain.network,
    new Set(["parent"]),
  );
  expect(preview.routes).toEqual(nested.network.routes);
  expect(routeGraph(plain.nodes, scene.links, preview).routes).toEqual(
    plain.network.routes,
  );
});
test("dragging in one area keeps the other area's detours, anchors and labels through undo and reload", () => {
  function area(prefix: string, dy: number) {
    const nodes = [
      card("a", 0, 0),
      card("b", 750, 280),
      card("obstacle", 380, 140),
      card("c", 0, 280),
      card("d", 750, 0),
    ];
    return {
      nodes: nodes.map((n) => ({ ...n, id: prefix + n.id, y: n.y + dy })),
      links: edges("read:a:b write:c:d back:b:a").map((l) => ({
        id: prefix + l.id,
        from: prefix + l.from,
        to: prefix + l.to,
        label: "Длинная подпись для " + l.id,
      })),
    };
  }
  const auth = area("auth", 0),
    cache = area("cache", 2000);
  const scene = {
    ...empty,
    nodes: [...auth.nodes, ...cache.nodes],
    links: [...auth.links, ...cache.links],
  };
  const original = mapView(scene, undefined);
  const moved = apply(scene, {
    rev: 0,
    move: [{ id: "authobstacle", x: 450, y: 560 }],
  });
  const dragged = routeGraph(
    new Map(moved.nodes.map((n) => [n.id, n])),
    moved.links,
    original.network,
  );
  expect(dragged.routes).not.toEqual(original.network.routes);
  for (const { id } of cache.links)
    expect(dragged.routes.get(id)).toBe(original.network.routes.get(id));
  const reloaded = mapView(
    {
      ...moved,
      nodes: [...moved.nodes].reverse(),
      links: [...moved.links].reverse(),
    },
    undefined,
  );
  expect(dragged.routes).toEqual(reloaded.network.routes);
  for (const { id, x, y } of reloaded.describe().links)
    expect(dragged.routes.get(id)).toMatchObject({ x, y });
  const restored = routeGraph(original.nodes, scene.links, dragged);
  expect(restored.routes).toEqual(original.network.routes);
  expect(routeGraph(reloaded.nodes, moved.links, restored).routes).toEqual(
    dragged.routes,
  );
});
test("opposing links separate even in a corridor with less than a full lane free", () => {
  // Reduced from a deterministic sweep of grid edits. Two parallel pairs
  // used to force l5 and l14 to share 44 units of the same vertical line.
  const nodes: Item[] = [
    [0, -8, 39, 225, 90],
    [1, 404, 12, 187, 102],
    [2, 757, 20, 145, 84],
    [4, 48, 341, 214, 83],
    [5, 336, 281, 195, 121],
    [6, 702, 335, 165, 129],
    [7, 1141, 367, 160, 73],
    [8, 10, 662, 170, 76],
    [9, 369, 697, 191, 100],
    [10, 735, 684, 189, 90],
  ].map(([i, x, y, width, height]) => ({
    ...card("n" + i, x, y),
    width,
    height,
  }));
  const links = edges(
    "l2:n4:n7 l5:n2:n8 l8:n4:n7 l9:n0:n9 l10:n8:n2 l12:n9:n1 l13:n6:n8 l14:n4:n6 l17:n1:n9 l18:n10:n0 l19:n6:n4 l20:n1:n10",
  );
  const scene = { ...empty, nodes, links };
  expect(mapView(scene, undefined).network.routes.size).toBe(12);
  expect(review(scene)).toMatchObject({ total: 0, status: "clear" });
});
function paths() {
  const view = mapView(
    {
      ...empty,
      nodes: [card("a", -500), card("b", 500)],
      links: edges("out:a:b back:b:a"),
    },
    undefined,
  );
  const routes = view.network.routes;
  const line = (id: string, ...points: number[][]) => {
    const route = {
      path: "M",
      x: 0,
      y: 0,
      points: points.map(([x, y]) => ({ x, y })),
    };
    routes.set(id, route);
    return routes.get(id)!;
  };
  return { view, line, issues: () => [...diagnose(view).issues.values()] };
}
test("review reports new, worsened, unchanged and resolved segments even if routing cannot separate them", () => {
  function state(rev: number, length: number) {
    const { view, line } = paths();
    line("out", [0, 0], [60, 0]);
    line("back", [120, 0], [60 - length, 0]);
    return { ...view, rev };
  }
  const pair = {
    kind: "shared_segment",
    ids: ["back", "out"],
    severity: "warning",
  };
  const changes = (from: number, to: number) =>
    reviewEdit(
      null,
      "saved",
      () => state(0, from),
      () => state(1, to),
    );
  expect(changes(0, 23)).toMatchObject({
    changes: [{ ...pair, change: "new", length: 23 }],
  });
  expect(changes(23, 34.5)).toMatchObject({
    changes: [{ ...pair, change: "worse", previousLength: 23, length: 34.5 }],
  });
  expect(changes(34.5, 34.5)).toMatchObject({ total: 1, changes: [] });
  expect(changes(34.5, 0)).toMatchObject({
    total: 0,
    changes: [{ ...pair, change: "resolved", length: 34.5 }],
  });
});
test("shared paths count length once per pair and exclude exits, touches and transverse crossings", () => {
  const { view, line, issues } = paths();
  line("out", [0, 0], [20, 0], [50, 0]);
  line("back", [70, 0], [10, 0]);
  expect(issues()).toMatchObject([{ ids: ["back", "out"], length: 40 }]);
  line("back", [50, 0], [50, 10]);
  expect(diagnose(view).crossings).toBe(0);
  expect(issues()).toEqual([]);
  line("back", [40, -10], [40, 10]);
  expect(diagnose(view).crossings).toBe(1);
  expect(issues()).toEqual([]);
  line("out", [0, 0], [12, 0], [12, 20]).exits = [
    { x: 12, y: 0 },
    { x: 12, y: 10 },
  ];
  line("back", [12, -20], [12, 0], [0, 0]).exits = [
    { x: 12, y: -10 },
    { x: 12, y: 0 },
  ];
  expect(issues()).toEqual([]);
  line("back", [19, -20], [19, 0], [0, 0]).exits = [
    { x: 19, y: -10 },
    { x: 12, y: 0 },
  ];
  line("out", [19, 20], [19, 0], [0, 0]).exits = [
    { x: 19, y: 10 },
    { x: 12, y: 0 },
  ];
  expect(issues()).toMatchObject([{ length: 19 }]); // Different endpoint IDs.
  line("out", [0, 0], [19, 0], [19, 20]).exits = [
    { x: 12, y: 0 },
    { x: 19, y: 10 },
  ];
  expect(issues()).toMatchObject([{ length: 7 }]); // Same 12-unit exit.
});
test("labels may cover their own route, blocked routes have no phantom line", () => {
  const { view, line, issues } = paths();
  const label = { x: 0, y: 0, width: 20, height: 20, lines: ["secret"] };
  line("out", [-50, 0], [50, 0]).label = label;
  const back = line("back", [0, -30], [0, 30]);
  back.path = "";
  expect(issues()).toMatchObject([{ kind: "blocked_route", ids: ["back"] }]);
  back.path = "M";
  back.label = label;
  expect(
    issues()
      .map((i) => i.kind)
      .sort(),
  ).toEqual(["label_overlap", "label_route", "label_route"]);
  view.network.boxes.push({ id: "opaque", x: 0, y: 0, width: 10, height: 10 });
  expect(issues()).toContainEqual({
    kind: "label_node",
    severity: "error",
    ids: ["out"],
  });
  expect(issues()).toContainEqual({
    kind: "route_node",
    severity: "error",
    ids: ["back"],
  });
  expect(JSON.stringify(issues())).not.toMatch(/secret|opaque/);
});
test("tree coverage follows scenario visibility without exposing private data", () => {
  const scene = apply(empty, scenario);
  scene.nodes.push(
    card("sibling", 442, 0),
    card("child", 0, 0, "api"),
    card("other", 0, 0, "api"),
    { ...card("hidden"), hidden: true },
    card("invisible", 0, 0, "hidden"),
    {
      id: "browser",
      kind: "browser",
      x: 0,
      y: 0,
      width: 360,
      height: 240,
      url: "https://private.example",
      title: "secret",
      color: "ice",
    },
  );
  const saved = review(scene);
  expect(saved).toMatchObject({ basis: "saved", levels: 2, total: 4 });
  expect.assert(saved.status !== "unavailable");
  expect(saved.issues).toContainEqual({
    level: null,
    kind: "blocked_route",
    ids: ["call"],
    severity: "error",
  });
  const values = (n: WidgetNode) => ({
    ...n.initial,
    show: "false",
    path: "private path",
  });
  const widgets = { ...presentation(scene.nodes, values), values };
  const live = reviewLayout(scene, mapView(scene, undefined, widgets), {
    widgets,
    subtree: true,
  });
  expect(live).toMatchObject({
    basis: "current",
    levels: 1,
    total: 1,
    issues: [{ kind: "node_overlap", ids: ["request"] }],
  });
  expect(JSON.stringify([saved, live])).not.toMatch(
    /hidden|browser|private|secret|orders/,
  );
});
test("bounded results report the true count and failures never look like clearance", () => {
  const dense = {
    ...empty,
    rev: 1,
    nodes: Array.from({ length: 10 }, (_, i) => card("n" + i)),
  };
  expect(review(dense)).toMatchObject({ total: 45, truncated: true });
  expect(delta(empty, dense)).toHaveProperty("changes.length", 20);
  expect(delta(empty, { ...dense, rev: 2 }).status).toBe("unavailable");
  const invalid = mapView(empty, undefined);
  invalid.links.set("missing", { id: "missing", from: "a", to: "b" });
  expect(reviewLayout(empty, invalid, { subtree: true }).status).toBe(
    "unavailable",
  );
  expect(
    reviewEdit(
      null,
      "current",
      () => invalid,
      () => mapView(dense, undefined),
    ).status,
  ).toBe("unavailable");
});

test("review follows a node between levels and ignores removed subtrees", () => {
  const initial = apply(empty, {
    rev: 0,
    nodes: [
      card("root"),
      card("inner", 0, 0, "root"),
      card("other", 0, 0, "root"),
    ],
  });
  expect(review(initial)).toMatchObject({
    levels: 2,
    issues: [{ level: "root", ids: ["inner", "other"] }],
  });
  const moved = apply(initial, { rev: 1, nodes: [card("other")] });
  expect(review(moved)).toMatchObject({
    levels: 2,
    issues: [{ level: null, ids: ["other", "root"] }],
  });
  expect(review(moved, "root")).toMatchObject({ total: 0 });
  expect(
    reviewLayout(moved, mapView(initial, undefined), { subtree: true }),
  ).toMatchObject({ status: "unavailable" });
  const removed = apply(moved, { rev: 2, drop: ["root"] });
  expect(delta(moved, removed)).toMatchObject({
    changes: [{ change: "resolved", ids: ["other", "root"] }],
  });
  expect(review(removed)).toMatchObject({ levels: 1, total: 0 });
});
