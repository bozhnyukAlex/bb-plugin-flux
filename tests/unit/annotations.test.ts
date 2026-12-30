import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import {
  type Annotation,
  describesCase,
  type Diagram,
  drawingCommand,
  editParts,
  type Part,
} from "../../src/shared/annotations";
import { demo } from "../../src/shared/examples/demo";
import { diagramLayout } from "../../src/shared/layout/drawings";
import { apply, empty, patch } from "../../src/shared/scene";
import { createMap, threadSdk } from "../maps";

const base = apply(empty, patch.parse({ ...demo, rev: 0 }));
const note = {
  kind: "note",
  target: "gateway",
  title: "GPU",
  text: "4 replicas",
  source: "model",
  quote: "GPU · 4 replicas",
  side: "auto",
} as const;
const a: Annotation = {
  id: "gpu",
  level: "",
  cases: [],
  parts: [{ kind: "ring", target: "gateway" }, note],
};
const sketch: Diagram = {
  kind: "diagram",
  target: "",
  side: "auto",
  mode: "hypothesis",
  title: "Cache",
  blocks: [
    { id: "cache", label: "Check" },
    { id: "hit", label: "Read" },
    { id: "miss", label: "Compute" },
  ],
  paths: [
    { from: "cache", to: "hit", label: "fresh" },
    { from: "cache", to: "miss", label: "miss" },
  ],
};
test("strict atomic drawings reject invalid targets, executable fields and unsupported numbers", () => {
  const put = (group: Annotation) =>
    apply(base, { rev: base.rev, addAnnotations: [group] });
  expect(() =>
    put({ ...a, parts: [{ ...note, text: "14 replicas" }] }),
  ).toThrow(/Numeric/);
  expect(() => put({ ...a, parts: [{ ...note, title: "40 GPUs" }] })).toThrow(
    /Numeric/,
  );
  expect(() => put({ ...a, parts: [{ ...note, source: "client" }] })).toThrow(
    /Quote/,
  );
  expect(() => put({ ...a, level: "gateway" })).toThrow(/visible/);
  expect(() =>
    put({ ...a, parts: [{ kind: "arrow", target: "gateway", label: "" }] }),
  ).toThrow(/link/);
  expect(() =>
    put({
      ...a,
      parts: [
        { kind: "proposal", from: "client", to: "client", label: "loop" },
      ],
    }),
  ).toThrow();
  expect(() =>
    put({
      ...a,
      parts: [
        { ...sketch, paths: [{ from: "cache", to: "model", label: "" }] },
      ],
    }),
  ).toThrow(/local/);
  expect(() =>
    drawingCommand.parse({
      action: "put",
      groups: ["test"],
      parts: [{ ...note, html: "<svg/>" }],
    }),
  ).toThrow();
  expect(() =>
    drawingCommand.parse({ action: "save", groups: [], parts: [] }),
  ).toThrow();
  expect(put(a).annotations).toEqual([a]);
});
test("standalone sketches do not change the graph and labels do not move blocks", () => {
  const scene = apply(empty, {
    rev: 0,
    addAnnotations: [{ ...a, parts: [sketch] }],
  });
  expect(scene.nodes).toEqual([]);
  expect(scene.links).toEqual([]);
  const layout = diagramLayout(sketch);
  expect(layout.points.get("hit")!.y).toBe(layout.points.get("miss")!.y);
  expect(layout.points.get("cache")!.y).toBeLessThan(
    layout.points.get("hit")!.y,
  );
  expect(
    diagramLayout({
      ...sketch,
      blocks: sketch.blocks.map((b) => ({ ...b, label: "updated" })),
    }),
  ).toEqual(layout);
});
test("case label, level and source are part of the drawing's identity", () => {
  const cases = [{ widget: "choice", label: "Price" }];
  const grouped = { ...a, cases };
  const choice = {
    id: "choice",
    kind: "widget",
    width: 310,
    title: "Scenario",
    x: 0,
    y: 0,
    color: "ice",
    initial: { search: "true" },
    rows: [
      [
        { type: "button", label: "Price", set: { search: "true" } },
        { type: "button", label: "Reviews", set: { search: "false" } },
      ],
    ],
  };
  const scene = apply(
    base,
    patch.parse({ rev: 1, nodes: [choice], addAnnotations: [grouped] }),
  );
  expect(describesCase(grouped, "", cases)).toBe(true);
  expect(describesCase(grouped, "other", cases)).toBe(false);
  expect(
    describesCase(grouped, "", [{ widget: "choice", label: "Reviews" }]),
  ).toBe(false);
  const updated = apply(scene, {
    rev: 2,
    nodes: [
      { ...base.nodes.find((n) => n.id === "model")!, detail: "New capacity" },
    ],
  });
  expect(updated.annotations).toBeUndefined();
  expect(
    apply(
      scene,
      patch.parse({
        rev: 2,
        nodes: [{ ...choice, rows: [choice.rows[0].slice(0, 1)] }],
      }),
    ).annotations,
  ).toBeUndefined();
  expect(
    apply(scene, { rev: 2, move: [{ id: "gateway", x: 100, y: 180 }] })
      .annotations,
  ).toEqual([grouped]);
});
test("one save, delete with anchor, reload and undo/redo keep groups atomic", async () => {
  let host = createFakePluginHost({ pluginId: "flux", sdk: threadSdk() });
  const threadId = "thr_drawings";
  try {
    plugin(host.bb);
    const { id: boardId } = await createMap(host.harness, threadId);
    const send = async (method: string, edit: object) =>
      board.parse(
        await host.harness.behavior.callRpc(method, {
          thread: threadId,
          board: boardId,
          edit,
        }),
      );
    await send("patch", { rev: 0, ...demo });
    const groups: Annotation[] = [
      a,
      {
        ...a,
        id: "path",
        parts: [{ kind: "arrow", target: "miss", label: "" }],
      },
    ];
    const saved = await send("patch", { rev: 1, addAnnotations: groups });
    expect(saved.annotations).toEqual(groups);
    expect(host.harness.inspection.realtimeSignals.at(-1)).toEqual({
      channel: "change:" + boardId,
      payload: { rev: 2, speak: false },
    });
    await expect(
      send("patch", { rev: 1, addAnnotations: groups }),
    ).rejects.toThrow(/changed/);
    await expect(
      send("patch", { rev: 2, addAnnotations: [a] }),
    ).rejects.toThrow();
    expect(
      (await send("patch", { rev: 2, drop: ["model"] })).annotations,
    ).toBeUndefined();
    host = await host.harness.lifecycle.reload(plugin);
    expect(
      (await send("history", { rev: 3, direction: "undo" })).annotations,
    ).toEqual(groups);
    expect(
      (await send("history", { rev: 4, direction: "undo" })).annotations,
    ).toBeUndefined();
    expect(
      (await send("history", { rev: 5, direction: "redo" })).annotations,
    ).toEqual(groups);
    expect(
      (await send("patch", { rev: 6, removeAnnotations: ["gpu"] })).annotations,
    ).toEqual([groups[1]]);
    expect(
      (await send("history", { rev: 7, direction: "undo" })).annotations,
    ).toEqual(groups);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("style and vector edits validate every field together and keep the original", () => {
  const drawing: Part[] = [
    ...a.parts,
    {
      kind: "vector",
      title: "Orbit",
      target: "miss",
      side: "overlay",
      mode: "explanation",
      width: 200,
      height: 200,
      layers: [
        {
          id: "sun",
          shapes: [
            {
              type: "circle",
              r: 12,
              fill: { kind: "radial", from: "#FFFFFF", to: "#FFE255" },
            },
            { type: "line", x1: 0, y1: 16, x2: 0, y2: 30, stroke: "accent" },
          ],
          animations: [{ type: "rotate", duration: 20, values: [0, 360] }],
        },
      ],
    },
  ];
  const { changes } = drawingCommand.parse({
    action: "edit",
    groups: ["gpu"],
    parts: [],
    changes: [
      { path: "0.color", value: "red" },
      { path: "0.style.width", value: 4 },
      { path: "2.layers.0.rotate", value: 20 },
      { path: "2.layers.0.shapes.0.fill.to", value: "#FF0011" },
      { path: "2.layers.0.shapes.1.x1", value: 2 },
    ],
  });
  const result = editParts(drawing, changes!);
  expect(result[0]).toMatchObject({ color: "red", style: { width: 4 } });
  expect(result[1]).toEqual(note);
  expect(result[2]).toMatchObject({
    layers: [
      {
        rotate: 20,
        shapes: [{ fill: { kind: "radial", to: "#FF0011" } }, { x1: 2 }],
        animations: [{ type: "rotate" }],
      },
    ],
  });
  expect(
    apply(base, { rev: base.rev, addAnnotations: [{ ...a, parts: result }] })
      .annotations?.[0].parts,
  ).toEqual(result);
  expect(drawing[0]).toEqual({ kind: "ring", target: "gateway" });
  expect(drawing[2]).toMatchObject({
    layers: [{ shapes: [{ fill: { to: "#FFE255" } }, { x1: 0 }] }],
  });
  for (const path of [
    "0.color",
    "0.style.opacity",
    "2.layers.0.shapes.1.stroke",
    "2.layers.0.shapes.3.fill",
    "0.__proto__.color",
    "0.constructor.prototype",
    "2.layers.length",
    "1.innerHTML",
  ]) {
    expect(() =>
      editParts(drawing, [
        ...changes!,
        { path, value: "url(https://example.org)" },
      ]),
    ).toThrow();
  }
  expect(drawing[0]).toEqual(a.parts[0]);
  const invalid = editParts(drawing, [{ path: "2.target", value: "absent" }]);
  expect(() =>
    apply(base, { rev: base.rev, addAnnotations: [{ ...a, parts: invalid }] }),
  ).toThrow(/visible/);
});
