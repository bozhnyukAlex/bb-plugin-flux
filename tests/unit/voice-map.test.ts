import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import {
  canvasBridge,
  draftTool,
  drawTool,
} from "../../src/server/canvas-tools";
import { motionExamples } from "../../src/server/drawing-guide";
import { drawingCommand, editParts } from "../../src/shared/annotations";
import type { FromCanvas } from "../../src/shared/conversation";
import { traffic } from "../../src/shared/examples/traffic";
import { apply, empty, type WidgetNode } from "../../src/shared/scene";
import { scenario } from "../widgets";

test("the model sees the displayed level, excluding private fields, bound text and browser nodes", () => {
  const scene = apply(empty, scenario);
  scene.nodes.push(
    {
      id: "web",
      kind: "browser",
      title: "private page",
      url: "https://private.example",
      width: 800,
      height: 640,
      x: 0,
      y: 0,
      color: "ice",
    },
    {
      id: "child",
      kind: "service",
      title: "private child",
      parent: "api",
      x: 0,
      y: 0,
      color: "ice",
    },
  );
  scene.source = "private source";
  scene.say = "private announcement";
  const values = (n: WidgetNode) => ({
    ...n.initial,
    path: "private path",
    status: "private status",
    show: "true",
  });
  const widgets = {
    ...presentation(scene.nodes, values),
    values,
    update: vi.fn(),
  };
  expect(widgets.render(scene.nodes[1]).detail).toBe("private path");
  const map = mapView(scene, undefined, widgets);
  const vertex = map.nodes.get("api")!;
  const geometry = {
    id: "api",
    x: vertex.x,
    y: vertex.y,
    width: 212,
    height: 212,
  };
  expect(map.inspect("api")).toMatchObject({ node: geometry });
  expect(map.describe().nodes).toContainEqual(
    expect.objectContaining(geometry),
  );
  expect(map.describe().links).toContainEqual(
    expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
  );
  expect(map.cases).toEqual([]);
  expect(map.nodes.has("web")).toBe(false);
  expect(map.inspect("api")).toMatchObject({
    node: { id: "api", enter: true },
  });
  expect(JSON.stringify([map.describe(), map.inspect("api")])).not.toContain(
    "private",
  );
});

test("command acknowledgements wait for committed presets and stale or duplicate actions cannot execute", async () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "map");
  const run = vi.fn(() => ({ commit: true, navigate: true }));
  const view = {
    key: "price",
    context: { case: "price" },
    details: () => ({}),
    run,
    pause: vi.fn(),
    progress: vi.fn(),
    cancelCamera: vi.fn(),
  };
  channel.bind(view);
  const req = {
    type: "command",
    id: "a",
    version: 1,
    command: { action: "choose", targets: ["picker"], option: "reviews" },
  } as const;
  const command = { ...req, command: { ...req.command, targets: ["picker"] } };
  const first = channel.dispatch(command);
  await channel.dispatch(command);
  expect(sent.map((m) => m.type)).toEqual(["view"]);
  channel.bind({ ...view, key: "reviews", context: { case: "reviews" } });
  await first;
  expect(sent.at(-1)).toMatchObject({
    type: "result",
    advanced: 2,
    text: expect.stringContaining("reviews"),
  });
  await channel.dispatch({ ...command, id: "b" });
  await channel.dispatch({
    ...command,
    id: "c",
    version: 2,
    command: { action: "snapshot", targets: [], option: "" },
  });
  expect(run).toHaveBeenCalledTimes(1);
  channel.close();
});

test("Live cannot continue a previous delegation after an interruption", async () => {
  const send = vi.fn(),
    write = vi.fn();
  const bridge = canvasBridge(true, "map", send, write);
  bridge.view(1, "view");
  bridge.event({ type: "session.delegation.created", delegation: { id: "d" } });
  const call = (id: string) => {
    const event = (event: Parameters<typeof bridge.event>[0]) =>
      bridge.event({ type: "response.event", delegation_id: "d", event });
    event({ type: "response.created", response: { id } });
    event({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        name: "canvas",
        call_id: id,
        arguments: JSON.stringify({
          action: "enter",
          targets: ["api"],
          option: "",
        }),
      },
    });
    event({
      type: "response.completed",
      response: { id, status: "completed" },
    });
  };
  call("one");
  expect(send).toHaveBeenCalledOnce();
  bridge.view(2, "inside");
  bridge.result(send.mock.calls[0][0].id, "ok", undefined, 2);
  await Promise.resolve();
  await Promise.resolve();
  call("two");
  expect(send).toHaveBeenCalledTimes(2);
  bridge.view(3, "");
  bridge.result(send.mock.calls[1][0].id, "interrupted");
  await Promise.resolve();
  await Promise.resolve();
  call("three");
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(write.mock.calls)).toContain(
    "View changed or interrupted",
  );
  bridge.close();
});

test("voice references the specific mark at speech start even after the pointer moves", () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "map");
  channel.bind({
    key: "map",
    context: {},
    details: () => ({}),
    run: () => ({}),
    pause: vi.fn(),
    progress: vi.fn(),
    cancelCamera: vi.fn(),
  });
  channel.point("flowers", 0);
  channel.interrupt();
  channel.point("flowers", 1);
  channel.invalidate();
  expect(sent[1]).toMatchObject({
    type: "view",
    text: expect.stringContaining('"pointedPart":0'),
  });
  expect(sent[2]).toMatchObject({ type: "view", text: "" });
  channel.close();
});

test("Live describes strict objects, coordinate pairs and shape unions in the provider schema", () => {
  const visit = (schema: unknown) => {
    if (!schema || typeof schema !== "object") return;
    if (
      "properties" in schema &&
      schema.properties &&
      typeof schema.properties === "object"
    )
      expect(schema).toMatchObject({
        additionalProperties: false,
        required: Object.keys(schema.properties),
      });
    expect(schema).not.toHaveProperty("oneOf");
    expect(schema).not.toHaveProperty("prefixItems");
    Object.values(schema).forEach(visit);
  };
  visit(drawTool(true).parameters);
  visit(draftTool(true).parameters);
});

const streams = {
  kind: "vector",
  title: "Requests",
  target: "",
  side: "auto",
  mode: "explanation",
  width: 232,
  height: 168,
  layers: [traffic],
} as const;

test("the guide uses a working traffic sample and edits keep the original drawing intact", () => {
  const command = drawingCommand.parse({
    action: "put",
    groups: ["queries"],
    parts: [streams],
  });
  for (const live of [true, false]) {
    expect(drawTool(live).description).toContain(JSON.stringify(traffic));
    expect(drawTool(live).description).toContain(
      JSON.stringify(motionExamples),
    );
  }
  for (const layer of motionExamples) {
    drawingCommand.parse({
      ...command,
      parts: [{ ...streams, layers: [layer] }],
    });
  }
  const path = "0.layers.0.shapes.1.count";
  const changed = editParts(command.parts, [
    { path, value: 4 },
    { path: "0.layers.0.shapes.4.fill.to", value: "#D25333" },
  ]);
  expect(changed[0]).toMatchObject({
    layers: [
      { shapes: [{}, { count: 4 }, {}, {}, { fill: { to: "#D25333" } }] },
    ],
  });
  expect(() => editParts(changed, [{ path, value: 0 }])).toThrow(
    /0\.layers\.0\.shapes\.1\.count/,
  );
  expect(command.parts).toEqual([streams]);
});

test.each([true, false])(
  "invalid tool input returns a field and correction without dispatch (Live = %s)",
  async (live) => {
    const send = vi.fn(),
      write = vi.fn();
    const bridge = canvasBridge(live, "map", send, write);
    bridge.view(1, "map");
    const event = (e: Parameters<typeof bridge.event>[0]) =>
      bridge.event(
        live
          ? { type: "response.event", delegation_id: "d", event: e }
          : { ...e, response_id: "r" },
      );
    const reject = async (args: string, name = "draw") => {
      write.mockClear();
      event({ type: "response.created", response: { id: "r" } });
      event({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          name,
          call_id: "invalid",
          arguments: args,
        },
      });
      event({
        type: live ? "response.completed" : "response.done",
        response: { id: "r", status: "completed" },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(send).not.toHaveBeenCalled();
      return write.mock.calls[0][0].item.output;
    };
    const shape = (s: unknown) =>
      JSON.stringify({
        action: "put",
        groups: ["draft"],
        parts: [{ ...streams, layers: [{ id: "l", shapes: [s] }] }],
      });
    const bad = await reject(
      shape({ type: "flow", d: "M0 0L42 0", count: 0, duration: 0 }),
    );
    expect(bad).toContain("parts.0.layers.0.shapes.0.count");
    expect(bad).toContain("duration");
    const fill = await reject(
      shape({ type: "symbol", name: "database", fill: "url(private-data)" }),
    );
    expect(fill).toContain("parts.0.layers.0.shapes.0.fill");
    expect(fill).toContain("#RRGGBB");
    expect(fill).not.toContain("private-data");
    expect(await reject(shape({ type: "database" }))).toMatch(
      /shapes\.0\.type.*symbol/,
    );
    expect(
      await reject(shape({ type: "symbol", name: "client", markup: "<svg/>" })),
    ).toContain("Remove unsupported fields markup");
    expect(await reject('{"action":')).toContain("Invalid draw JSON");
    expect(await reject('{"action":"fit","targets":[]}', "canvas")).toContain(
      "option",
    );
    bridge.close();
  },
);

test.each([true, false])(
  "draw forwards the same styled mark from either provider (Live = %s)",
  (live) => {
    const send = vi.fn();
    const bridge = canvasBridge(live, "map", send, vi.fn());
    bridge.view(1, "map");
    const event = (e: Parameters<typeof bridge.event>[0]) =>
      bridge.event(
        live
          ? { type: "response.event", delegation_id: "delegation", event: e }
          : { ...e, response_id: "r" },
      );
    const ring = {
      kind: "ring",
      target: "client",
      color: "#FF0000",
      shape: "hand",
      style: { width: 5 },
    };
    const edit = { action: "put", groups: ["red"], parts: [ring] };
    const raw = live
      ? {
          ...edit,
          changes: null,
          parts: [
            {
              ...ring,
              style: { width: 5, opacity: null, glow: null, pattern: null },
            },
          ],
        }
      : edit;
    event({ type: "response.created", response: { id: "r" } });
    event({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        name: "draw",
        call_id: "red",
        arguments: JSON.stringify(raw),
      },
    });
    event({
      type: live ? "response.completed" : "response.done",
      response: { id: "r", status: "completed" },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].command).toStrictEqual({
      action: "draw",
      edit,
    });
    bridge.close();
  },
);

test("uniform resizing keeps the authored coordinates and paths intact", () => {
  const parts = drawingCommand.parse({
    action: "put",
    groups: ["sketch"],
    parts: [streams],
  }).parts;
  const resized = editParts(parts, [
    { path: "0.width", value: 116 },
    { path: "0.height", value: 100 },
  ]);
  expect(resized).toEqual([{ ...streams, scale: 0.5 }]);
  expect(editParts(resized, [{ path: "0.scale", value: 0.8 }])).toEqual([
    { ...streams, scale: 0.8 },
  ]);
  expect(() =>
    editParts(resized, [
      { path: "0.width", value: 500 },
      { path: "0.scale", value: 0.9 },
    ]),
  ).toThrow(/scale or dimensions/);
  expect(parts).toEqual([streams]);
});

test.each([
  ["map", 1, false],
  ["image", 1, false],
  ["after-draw", 0, true],
  ["on-warning", 0, false],
  ["on-warning", 1, true],
  ["on-warning", 1, "failed capture"],
] as const)(
  "snapshot policy %s with %i warnings, outcome %s",
  async (access, count, expected) => {
    const sent: FromCanvas[] = [];
    const channel = new CanvasChannel((m) => sent.push(m), access);
    const image = vi.fn(async () => {
      if (expected === "failed capture")
        throw Error("Cannot capture a hidden map.");
      return "iVBORw0KGgo" + "A".repeat(2400000);
    });
    const warnings = Array.from({ length: count }, () => "clipped");
    const view = {
      key: "test",
      context: {},
      details: () => ({}),
      run: () => ({ commit: true, review: () => warnings, image }),
      pause: vi.fn(),
      progress: vi.fn(),
      cancelCamera: vi.fn(),
    };
    channel.bind(view);
    const done = channel.dispatch({
      type: "command",
      id: "a",
      version: 1,
      command: {
        action: "draw",
        edit: { action: "put", groups: ["a"], parts: [] },
      },
    });
    expect(image).not.toHaveBeenCalled();
    channel.bind(view);
    await done;
    const last = sent.at(-1);
    if (last?.type !== "result") throw Error("Missing draw result");
    expect(JSON.parse(last.text)).toMatchObject({ ok: true, warnings });
    expect(image).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(last.image?.length ?? 0).toBe(expected === true ? 2400011 : 0);
    if (expected === "failed capture")
      expect(JSON.parse(last.text).reviewError).toBe(
        "Cannot capture a hidden map.",
      );
    channel.close();
  },
);

test.each([
  ["map", ["clipped"], false],
  ["image", ["clipped"], false],
  ["on-warning", [], false],
  ["on-warning", ["clipped"], true],
  ["after-draw", [], true],
] as const)(
  "bridge enforces %s on incoming draw images with warnings %j",
  async (access, warnings, expected) => {
    const send = vi.fn(),
      write = vi.fn();
    const bridge = canvasBridge(false, access, send, write);
    bridge.view(1, "map");
    bridge.event({ type: "response.created", response: { id: "r" } });
    bridge.event({
      type: "response.output_item.done",
      response_id: "r",
      item: {
        type: "function_call",
        name: "draw",
        call_id: "c",
        arguments: JSON.stringify({
          action: "put",
          groups: ["traffic"],
          parts: [streams],
        }),
      },
    });
    bridge.event({
      type: "response.done",
      response: { id: "r", status: "completed" },
    });
    bridge.result(
      send.mock.calls[0][0].id,
      JSON.stringify({ ok: true, warnings }),
      "iVBORw0KGgo=",
    );
    await Promise.resolve();
    expect(JSON.stringify(write.mock.calls).includes("input_image")).toBe(
      expected,
    );
    bridge.close();
  },
);

test("interrupting a snapshot drops the frame and distinguishes a changed view from a failed render", async () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "image");
  const view = {
    key: "test",
    context: {},
    details: () => ({}),
    run: () => ({ image: async () => "iVBORw0KGgo=" }),
    pause: vi.fn(),
    progress: vi.fn(),
    cancelCamera: vi.fn(),
  };
  channel.bind(view);
  const done = channel.dispatch({
    type: "command",
    id: "s",
    version: 1,
    command: { action: "snapshot", targets: [], option: "" },
  });
  channel.invalidate();
  await done;
  expect(sent.at(-1)).toMatchObject({
    type: "result",
    text: expect.stringContaining("View changed during snapshot"),
    image: undefined,
  });
  channel.close();
});
