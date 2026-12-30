import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import { fit, route, zoom } from "../../src/app/canvas/geometry";
import { chartPoints } from "../../src/app/canvas/nodes/chart";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { demo } from "../../src/shared/examples/demo";
import { vectors } from "../../src/shared/examples/vectors";
import { apply, empty, patch, scene } from "../../src/shared/scene";
import { createMap, threadSdk } from "../maps";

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
    [{ ...layer, shapes: [] }],
  ]) {
    expect(
      patch.safeParse({ rev: 0, nodes: [{ ...base, layers }] }).success,
    ).toBe(false);
  }
});

test("large layers, tables and long labels round trip without cutting the content", () => {
  const title = "Подробный заголовок ".repeat(80).trim();
  const id = "relation_".repeat(12);
  const layers = Array.from({ length: 49 }, (_, i) => ({
    id: "layer_" + i,
    shapes: Array(i ? 2 : 161).fill({ type: "text", text: title }),
    animations: Array(7).fill({ type: "rotate", duration: 1, values: [0, 1] }),
  }));
  const columns = Array.from({ length: 101 }, (_, i) => ({
    name: title + i,
    type: title,
  }));
  const edit = patch.parse({
    rev: 0,
    title,
    source: title,
    say: title,
    nodes: [
      { ...vectors[0], id, title, layers },
      { id: "table", kind: "table", x: 0, y: 0, color: "ice", title, columns },
    ],
    links: [
      {
        id: "edge",
        from: id,
        to: "table",
        toColumn: title + 100,
        label: title,
      },
    ],
  });
  const result = apply(empty, edit);
  expect(result).toMatchObject({ title, source: title, say: title });
  expect(result.links[0].label).toBe(title);
  expect(result.nodes[0]).toMatchObject({ id, layers });
  expect(result.nodes[1]).toMatchObject({ columns });
});

test("chart and camera bounds do not depend on the engine argument limit", () => {
  const values = Array<number>(150000).fill(0);
  values[0] = -Number.MAX_VALUE;
  values[values.length - 1] = Number.MAX_VALUE;
  const chart = patch.parse({ rev: 0, nodes: [{ ...first.nodes[4], values }] })
    .nodes![0];
  if (chart.kind !== "chart") throw Error("Expected chart");
  const points = chartPoints(chart.values);
  expect(points[0]).toEqual({ x: -126, y: 49 });
  expect(points.at(-1)).toEqual({ x: 126, y: 2 });
  expect(points[1].y).toBe(25.5);
  const size = { width: 700, height: 500 };
  expect(fit(Array(150000).fill(chart), size)).toEqual(fit([chart], size));
});

test("ten agent patches can be undone and redone individually across a reload", async () => {
  let host = createFakePluginHost({ pluginId: "flux", sdk: threadSdk() });
  const threadId = "thr_drawing";
  try {
    plugin(host.bb);
    const { id: boardId } = await createMap(host.harness, threadId);
    const versions = Array.from({ length: 10 }, (_, i) => ({
      ...vectors[0],
      layers: [{ id: "paint", shapes: [{ type: "circle", r: i + 1 }] }],
    }));
    for (const [rev, node] of versions.entries()) {
      const result = await host.harness.behavior.runCli(
        [
          "patch",
          boardId,
          JSON.stringify({ rev, nodes: [node], say: "Drawing" }),
        ],
        { threadId },
      );
      expect(result.exitCode).toBe(0);
    }
    const step = async (rev: number, direction: "undo" | "redo") =>
      board.parse(
        await host.harness.behavior.callRpc("history", {
          thread: threadId,
          board: boardId,
          edit: { rev, direction },
        }),
      );
    for (let i = 9; i >= 0; i--) {
      const s = await step(19 - i, "undo");
      expect(s.nodes).toEqual(i ? [versions[i - 1]] : []);
      expect(s.canUndo).toBe(i > 0);
      expect(s.canRedo).toBe(true);
      if (i === 5) host = await host.harness.lifecycle.reload(plugin);
    }
    expect((await step(20, "undo")).rev).toBe(20);
    for (let i = 0; i < 10; i++) {
      const s = await step(20 + i, "redo");
      expect(s.nodes).toEqual([versions[i]]);
      expect(s.canRedo).toBe(i !== 9);
    }
    expect(host.harness.inspection.realtimeSignals.at(-1)).toEqual({
      channel: "change:" + boardId,
      payload: { rev: 30, speak: false },
    });
    const other = await createMap(host.harness, "thr_other");
    expect(
      await host.harness.behavior.callRpc("read", {
        thread: "thr_other",
        board: other.id,
      }),
    ).toEqual({ ...empty, boardId: other.id, canUndo: false, canRedo: false });
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: threadId }),
    });
    // The map survives deleting its thread; only the thread binding goes.
    expect(
      await host.harness.behavior.callRpc("read", {
        thread: "thr_other",
        board: boardId,
      }),
    ).toMatchObject({ rev: 30 });
    expect(
      await host.harness.behavior.callRpc("boardFor", threadId),
    ).toBeNull();
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("large maps support bulk creation, movement, deletion and undo", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  try {
    plugin(bb);
    const { id: boardId } = await createMap(harness, "thr_large");
    const command = async (method: string, edit: object) =>
      board.parse(
        await harness.behavior.callRpc(method, {
          thread: "thr_large",
          board: boardId,
          edit,
        }),
      );
    const nodes = Array.from({ length: 128 }, (_, i) => ({
      ...first.nodes[0],
      id: "n" + i,
      x: i * 250,
    }));
    const links = nodes.flatMap(({ id }, i) =>
      [1, 2].map((offset) => ({
        id: id + "_" + offset,
        from: id,
        to: nodes[(i + offset) % nodes.length].id,
      })),
    );
    const created = await command("patch", { rev: 0, nodes, links });
    expect(created.nodes).toEqual(nodes);
    expect(created.links).toEqual(links);
    const move = nodes.map(({ id, x }) => ({ id, x, y: 500 }));
    const moved = await command("patch", { rev: created.rev, move });
    expect(moved.nodes).toEqual(nodes.map((n) => ({ ...n, y: 500 })));
    const drop = [...nodes, ...links].map(({ id }) => id);
    const removed = await command("patch", { rev: moved.rev, drop });
    expect(removed).toMatchObject({ nodes: [], links: [] });
    const restored = await command("history", {
      rev: removed.rev,
      direction: "undo",
    });
    expect(restored.nodes).toEqual(moved.nodes);
    expect(restored.links).toEqual(links);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("undo restores nested nodes, draw order and links after migrating a map", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  const threadId = "thr_old";
  try {
    const db = bb.storage.database();
    bb.storage.migrate(db, [
      "CREATE TABLE scenes (thread TEXT PRIMARY KEY, body TEXT NOT NULL)",
    ]);
    db.prepare("INSERT INTO scenes VALUES(?,?)").run(
      threadId,
      JSON.stringify(inside),
    );
    plugin(bb);
    const boardId = (await harness.behavior.callRpc(
      "boardFor",
      threadId,
    )) as string;
    expect(boardId).toMatch(/^b_/);
    expect(boardId).not.toBe(threadId);
    const command = async (method: string, edit: object) =>
      board.parse(
        await harness.behavior.callRpc(method, {
          thread: threadId,
          board: boardId,
          edit,
        }),
      );
    expect(
      await harness.behavior.callRpc("read", {
        thread: threadId,
        board: boardId,
      }),
    ).toEqual({
      ...inside,
      boardId,
      canUndo: false,
      canRedo: false,
    });
    const removed = await command("patch", {
      rev: inside.rev,
      drop: ["cache"],
      nodes: [windowNode],
      say: "Done",
    });
    expect(removed.nodes.map((n) => n.id)).not.toContain("logs");
    const restored = await command("history", {
      rev: removed.rev,
      direction: "undo",
    });
    expect(restored).toEqual({
      ...inside,
      boardId,
      say: "Done",
      rev: 4,
      canUndo: false,
      canRedo: true,
    });
    const redone = await command("history", {
      rev: restored.rev,
      direction: "redo",
    });
    expect(redone).toEqual({ ...removed, rev: 5, boardId });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("no-ops and conflicts preserve redo until the next edit", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  try {
    plugin(bb);
    const threadId = "thr_branch";
    const { id: boardId } = await createMap(harness, threadId);
    const edit = async (input: object) =>
      board.parse(
        await harness.behavior.callRpc("patch", {
          thread: threadId,
          board: boardId,
          edit: input,
        }),
      );
    const step = async (rev: number, direction: "undo" | "redo") =>
      board.parse(
        await harness.behavior.callRpc("history", {
          thread: threadId,
          board: boardId,
          edit: { rev, direction },
        }),
      );
    const node = vectors[0];
    await edit({ rev: 0, nodes: [node] });
    await edit({ rev: 1, move: [{ id: node.id, x: 54, y: 38 }] });
    const base = await step(2, "undo");
    expect(base.nodes).toEqual([node]);
    await expect(step(2, "undo")).rejects.toThrow(/map has changed/);
    await expect(edit({ rev: 2, drop: [node.id] })).rejects.toThrow(
      /map has changed/,
    );
    await expect(edit({ rev: 3, drop: ["missing"] })).rejects.toThrow();
    const same = await edit({ rev: 3, nodes: [node], say: "Comment" });
    const spoken = await edit({ rev: same.rev, say: "Text only" });
    expect(spoken.canRedo).toBe(true);
    const moved = await step(spoken.rev, "redo");
    expect(moved.nodes).toEqual([{ ...node, x: 54, y: 38 }]);
    expect(moved.say).toBe("Text only");
    const back = await step(moved.rev, "undo");
    const changed = await edit({
      rev: back.rev,
      nodes: [{ ...node, title: "Another version" }],
    });
    expect(changed.canRedo).toBe(false);
    expect(await step(changed.rev, "redo")).toEqual(changed);
    const undo = await step(changed.rev, "undo");
    expect(undo.nodes).toEqual([node]);
    expect((await step(undo.rev, "undo")).nodes).toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
