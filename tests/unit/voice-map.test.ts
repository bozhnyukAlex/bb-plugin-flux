import { setImmediate } from "node:timers/promises";

import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { canvasBridge, editorTools } from "../../src/server/canvas-tools";
import { motionExamples } from "../../src/server/drawing-guide";
import { drawingCommand, editParts } from "../../src/shared/annotations";
import type { FromCanvas } from "../../src/shared/conversation";
import { demo } from "../../src/shared/examples/demo";
import { traffic } from "../../src/shared/examples/traffic";
import { presentation } from "../../src/shared/presentation";
import { apply, empty, type WidgetNode } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";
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

test("inspect keeps geometry, chart facts and the tail of a long vector on large maps", () => {
  const values = (n: WidgetNode) => n.initial;
  const text = "длинная подпись ".repeat(500) + "конец";
  const large = apply(empty, {
    rev: 0,
    ...demo,
    nodes: [
      ...demo.nodes!,
      ...Array.from({ length: 600 }, (_, i) => ({
        ...demo.nodes![0],
        id: "copy_" + i,
      })),
      {
        kind: "vector",
        id: "art",
        title: "Art",
        color: "mint",
        x: 0,
        y: 0,
        width: 400,
        height: 400,
        layers: [{ id: "l", shapes: [{ type: "text", text }] }],
      },
    ],
  });
  const map = mapView(large, undefined, {
    ...presentation(large.nodes, values),
    values,
  });
  const view = map.describe("p95");
  expect(JSON.stringify(view).length).toBeGreaterThan(56000);
  expect(view.nodes[0]).toMatchObject({ kind: "client", x: 112 });
  expect(view.notes).toContainEqual(
    expect.objectContaining({ id: "p95", values: expect.any(Array) }),
  );
  expect(map.inspect("art")).toMatchObject({ text });
});

test.each([true, false])(
  "selection and pointing survive many tasks and long titles (Live = %s)",
  async (live) => {
    const write = vi.fn();
    const bridge = canvasBridge(live, "map", vi.fn(), write, "memory");
    const results: string[] = [];
    let version = 0;
    const channel = new CanvasChannel(
      (frame) => {
        if (frame.type === "view") {
          version = frame.version;
          bridge.view(version, frame.text);
        }
        if (frame.type === "result") results.push(frame.text);
      },
      "map",
      vi.fn(),
      { rights: "memory", execute: vi.fn() },
    );
    const title = "😺 Проверка ".repeat(300);
    const details = vi.fn(() => ({ nodes: [{ id: "gateway", title }] }));
    const view = {
      key: "root",
      context: { boardId: "map", selected: null },
      details,
      run: () => ({}),
      cancelCamera: vi.fn(),
      pause: vi.fn(),
      progress: vi.fn(),
    };
    channel.bind(view);
    channel.point("cache");
    channel.setWorkspace({
      event: 0,
      tasks: Array.from({ length: 6 }, (_, i) => ({
        id: "worker" + i,
        title: "unrelated task " + i + " " + title,
        targets: ["model"],
        updatedAt: i,
        status: "idle",
        step: "private",
      })),
      materials: Array.from({ length: 12 }, (_, i) => ({
        id: crypto.randomUUID(),
        origin: "agent",
        title: "material " + i,
        targets: ["gateway"],
        time: i,
        author: "agent",
        source: "source",
      })),
    });
    channel.bind({
      ...view,
      context: {
        boardId: "map",
        selected: "gateway",
        selectedTitle: title,
      },
    });
    channel.interrupt();
    const update = write.mock.calls.at(-1)![0];
    const content: string = live ? update.content : update.item.content[0].text;
    if (live) expect(Buffer.byteLength(content)).toBeLessThanOrEqual(500);
    expect(content).not.toContain("unrelated task");
    const summary = JSON.parse(content.substring(content.indexOf("{")));
    expect(summary).toMatchObject({
      pointing: "cache",
      selected: "gateway",
      tasks: { total: 6, related: 0 },
      memory: { count: 12, related: 12 },
    });
    if (live) expect(summary).toHaveProperty("inspect", true);
    else expect(summary.selectedTitle).toBe(title);
    expect(details).not.toHaveBeenCalled();
    await channel.dispatch({
      type: "command",
      id: "inspect",
      version,
      boardId: "map",
      command: { action: "inspect", targets: [], option: "" },
    });
    expect(JSON.parse(results[0])).toMatchObject({
      selected: "gateway",
      nodes: [{ id: "gateway", title }],
    });
    channel.close();
    bridge.close();
  },
);

test("Canvas accepts large target lists but cannot start agents in memory mode", async () => {
  const send = vi.fn(),
    write = vi.fn();
  const bridge = canvasBridge(false, "map", send, write, "memory");
  const targets = Array.from({ length: 33 }, (_, i) => "node" + i);
  bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
  write.mockClear();
  bridge.event({ type: "response.created", response: { id: "r" } });
  for (const [name, args] of [
    ["tasks", { action: "start", prompt: "run", boardId: "map" }],
    ["canvas", { action: "highlight", targets, option: "", boardId: "map" }],
  ] as const) {
    bridge.event({
      type: "response.output_item.done",
      response_id: "r",
      item: {
        type: "function_call",
        name,
        call_id: name,
        arguments: JSON.stringify(args),
      },
    });
  }
  bridge.event({
    type: "response.done",
    response: { id: "r", status: "completed" },
  });
  await Promise.resolve();
  expect(write.mock.calls[0][0].item.output).toBe("Permission denied.");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].command).toEqual({
    action: "highlight",
    targets,
    option: "",
  });
  bridge.close();
});

test("voice can quote across pages it actually read, even out of order", async () => {
  const id = crypto.randomUUID();
  const quote = "Текст".repeat(300);
  const body = "a".repeat(11999) + quote + "b".repeat(12000);
  const channel = new CanvasChannel(vi.fn(), "map", vi.fn(), {
    rights: "memory",
    execute: async (c) => {
      if (c.action !== "memory") throw Error("Unexpected command");
      const start = c.edit.offset ?? 0;
      return { body: body.slice(start, start + 12000) };
    },
  });
  channel.bind({
    key: "map",
    context: { boardId: "map" },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: vi.fn(),
    pause: vi.fn(),
    progress: vi.fn(),
  });
  const read = (offset: number) =>
    channel.dispatch({
      type: "command",
      id: String(offset),
      version: 1,
      boardId: "map",
      command: { action: "memory", edit: { action: "read", id, offset } },
    });
  await read(24000);
  await read(0);
  expect(channel.canQuote("memory:" + id, "Тb")).toBe(false);
  await read(12000);
  expect(channel.canQuote("memory:" + id, quote)).toBe(true);
  expect(
    drawingCommand.safeParse({
      action: "put",
      groups: ["quote"],
      parts: [
        {
          kind: "note",
          title: "Long quote",
          target: "api",
          text: quote,
          side: "auto",
          source: "memory:" + id,
          quote,
        },
      ],
    }).success,
  ).toBe(true);
  channel.close();
});

test("command acknowledgements wait for committed presets and stale or duplicate actions cannot execute", async () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "map", vi.fn());
  const run = vi.fn(() => ({ commit: true, navigate: true }));
  const view = {
    key: "price",
    context: { boardId: "map", case: "price" },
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
    boardId: "map",
    command: { action: "choose", targets: ["picker"], option: "reviews" },
  } as const;
  const command = { ...req, command: { ...req.command, targets: ["picker"] } };
  const first = channel.dispatch(command);
  await channel.dispatch(command);
  expect(sent.map((m) => m.type)).toEqual(["view"]);
  channel.bind({
    ...view,
    key: "reviews",
    context: { boardId: "map", case: "reviews" },
  });
  channel.confirm("a");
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
    boardId: "map",
    command: { action: "snapshot", targets: [], option: "" },
  });
  expect(run).toHaveBeenCalledTimes(1);
  channel.close();
});

test.each(["reply", "interrupt", "close"])(
  "a slow canvas command waits for %s",
  async (end) => {
    vi.useFakeTimers();
    const write = vi.fn();
    const send = vi.fn();
    const bridge = canvasBridge(false, "map", send, write);
    const channel = new CanvasChannel(
      (m) => {
        if (m.type === "view") bridge.view(m.version, m.text);
        if (m.type === "result") bridge.result(m.id, m.text);
      },
      "map",
      vi.fn(),
    );
    try {
      const view = {
        key: "map",
        context: { boardId: "map" },
        details: () => ({}),
        run: () => ({ commit: true }),
        cancelCamera: vi.fn(),
        pause: vi.fn(),
        progress: vi.fn(),
      };
      channel.bind(view);
      write.mockClear();
      bridge.event({ type: "response.created", response: { id: "r" } });
      bridge.event({
        type: "response.output_item.done",
        response_id: "r",
        item: {
          type: "function_call",
          name: "canvas",
          call_id: "call",
          arguments: JSON.stringify({
            action: "fit",
            targets: [],
            option: "",
            boardId: "map",
          }),
        },
      });
      bridge.event({
        type: "response.done",
        response: { id: "r", status: "completed" },
      });
      const request = send.mock.calls[0][0];
      const done = channel.dispatch(request);
      channel.bind(view);
      channel.confirm("unrelated");
      await vi.advanceTimersByTimeAsync(60000);
      expect(write).not.toHaveBeenCalled();
      if (end === "close") {
        bridge.close();
        channel.close();
      } else if (end === "interrupt") {
        bridge.event({ type: "input_audio_buffer.speech_started" });
        channel.interrupt();
      } else {
        channel.bind({
          ...view,
          context: { boardId: "map", sceneRevision: 7 },
        });
        channel.confirm(request.id);
      }
      await done;
      bridge.result(request.id, "late");
      if (end === "close") expect(write).not.toHaveBeenCalled();
      else {
        const output = write.mock.calls[0][0].item.output;
        if (end === "reply") {
          expect(JSON.parse(output)).toMatchObject({
            ok: true,
            sceneRevision: 7,
          });
          expect(write).toHaveBeenCalledTimes(2);
        } else {
          expect(output).toContain("Outcome unknown");
          expect(write).toHaveBeenCalledTimes(1);
        }
      }
    } finally {
      bridge.close();
      channel.close();
      vi.useRealTimers();
    }
  },
);

test("Live cannot continue a previous delegation after an interruption", async () => {
  const send = vi.fn(),
    write = vi.fn();
  const bridge = canvasBridge(true, "map", send, write);
  bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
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
          boardId: "map",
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
  bridge.view(2, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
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
  const channel = new CanvasChannel((m) => sent.push(m), "map", vi.fn());
  channel.bind({
    key: "map",
    context: { boardId: "map" },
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
  for (const tool of editorTools(true)) visit(tool.parameters);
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
    expect(
      editorTools(live).find((t) => t.name === "draw_vector")!.description,
    ).toContain(JSON.stringify(traffic));
    expect(
      editorTools(live).find((t) => t.name === "draw_vector")!.description,
    ).toContain(JSON.stringify(motionExamples));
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
    bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
    const event = (e: Parameters<typeof bridge.event>[0]) =>
      bridge.event(
        live
          ? { type: "response.event", delegation_id: "d", event: e }
          : { ...e, response_id: "r" },
      );
    const reject = async (args: string, name = "draw_vector") => {
      write.mockClear();
      event({ type: "response.created", response: { id: "r" } });
      event({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          name,
          call_id: crypto.randomUUID(),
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
        groups: ["sample"],
        boardId: "map",
        rev: 1,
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
    expect(await reject('{"action":')).toContain("Invalid draw_vector JSON");
    expect(
      await reject('{"action":"fit","targets":[],"boardId":"map"}', "canvas"),
    ).toContain("option");
    bridge.close();
  },
);

test.each([true, false])(
  "draw forwards the same styled mark from either provider (Live = %s)",
  (live) => {
    const send = vi.fn();
    const bridge = canvasBridge(live, "map", send, vi.fn());
    bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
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
        name: "annotate",
        call_id: "red",
        arguments: JSON.stringify({ ...raw, boardId: "map", rev: 1 }),
      },
    });
    event({
      type: live ? "response.completed" : "response.done",
      response: { id: "r", status: "completed" },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].command).toStrictEqual({
      action: "marks",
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
  ["on-warning", 0, false],
  ["on-warning", 1, true],
  ["on-warning", 1, "failed capture"],
] as const)(
  "snapshot policy %s with %i warnings, outcome %s",
  async (access, count, expected) => {
    const sent: FromCanvas[] = [];
    const channel = new CanvasChannel((m) => sent.push(m), access, vi.fn());
    const image = vi.fn(async () => {
      if (expected === "failed capture")
        throw Error("Cannot capture a hidden map.");
      return "iVBORw0KGgo" + "A".repeat(2400000);
    });
    const warnings = Array.from({ length: count }, () => "clipped");
    const view = {
      key: "test",
      context: { boardId: "map" },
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
      boardId: "map",
      command: {
        action: "marks",
        edit: { action: "put", groups: ["a"], parts: [] },
      },
    });
    expect(image).not.toHaveBeenCalled();
    channel.bind(view);
    channel.confirm("a");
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
  ["on-warning", [], false],
  ["on-warning", ["clipped"], true],
] as const)(
  "bridge enforces %s on incoming draw images with warnings %j",
  async (access, warnings, expected) => {
    const send = vi.fn(),
      write = vi.fn();
    const bridge = canvasBridge(false, access, send, write);
    bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
    bridge.event({ type: "response.created", response: { id: "r" } });
    bridge.event({
      type: "response.output_item.done",
      response_id: "r",
      item: {
        type: "function_call",
        name: "draw_vector",
        call_id: "c",
        arguments: JSON.stringify({
          action: "put",
          groups: ["traffic"],
          parts: [streams],
          boardId: "map",
          rev: 1,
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
  const channel = new CanvasChannel((m) => sent.push(m), "on-warning", vi.fn());
  const view = {
    key: "test",
    context: { boardId: "map" },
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
    boardId: "map",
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

test("canvas review reaches the voice trace with its revision and no image permission", async () => {
  const send = vi.fn(),
    write = vi.fn(),
    emit = vi.fn();
  const bridge = canvasBridge(
    false,
    "map",
    send,
    write,
    undefined,
    true,
    undefined,
    emit,
  );
  try {
    bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
    bridge.event({ type: "response.created", response: { id: "r" } });
    const command = { action: "review", targets: ["api"], option: "subtree" };
    bridge.event({
      type: "response.output_item.done",
      response_id: "r",
      item: {
        type: "function_call",
        name: "canvas",
        call_id: "c",
        arguments: JSON.stringify({ ...command, boardId: "map" }),
      },
    });
    bridge.event({
      type: "response.done",
      response: { id: "r", status: "completed" },
    });
    const request = send.mock.calls[0][0];
    expect(request.command).toEqual(command);
    const output = {
      ok: true,
      sceneRevision: 7,
      layout: {
        level: "api",
        rev: 7,
        status: "issues",
        basis: "current",
        total: 1,
        issues: [{ kind: "shared_segment", ids: ["a", "b"], length: 23 }],
      },
    };
    bridge.result(request.id, JSON.stringify(output));
    await Promise.resolve();
    expect(emit).toHaveBeenCalledWith(
      "tool.result",
      expect.objectContaining({
        callId: "c",
        id: request.id,
        rev: 7,
        output,
        message: "layout 1",
      }),
      "warning",
      undefined,
    );
  } finally {
    bridge.close();
  }
});

test.each([
  ["memory", false],
  ["agents", true],
] as const)(
  "saved task listing enforces %s session rights and returns the target boardId",
  async (work, keepsInternalStep) => {
    const send = vi.fn(),
      write = vi.fn();
    const marker = "SECRET_PENDING_TODO_7131";
    const saved = {
      list: vi.fn(),
      canvas: vi.fn(),
      change: vi.fn(),
      memory: vi.fn(),
      tasks: vi.fn(async (boardId: string) => ({
        boardId,
        tasks: [
          {
            id: "worker-thread",
            title: "Hidden task",
            status: "needs input",
            step: marker,
            run: "66666666-6666-4666-8666-666666666666",
            bound: true,
            outcome: "running",
            initiator: "t1",
            updatedAt: 123,
            targets: ["node"],
          },
        ],
      })),
    };
    const bridge = canvasBridge(
      false,
      "map",
      send,
      write,
      work,
      true,
      undefined,
      undefined,
      saved,
    );
    bridge.view(
      1,
      JSON.stringify({ boardId: "A", sceneRevision: 1, generation: 0 }),
    );
    bridge.event({ type: "response.created", response: { id: "r" } });
    bridge.event({
      type: "response.output_item.done",
      response_id: "r",
      item: {
        type: "function_call",
        name: "tasks",
        call_id: "tasks-list",
        arguments: JSON.stringify({ action: "list", boardId: "B" }),
      },
    });
    bridge.event({
      type: "response.done",
      response: { id: "r", status: "completed" },
    });
    await setImmediate();
    const output = write.mock.calls
      .map(([message]) => message as { item?: { output?: string } })
      .find((message) => message.item?.output)?.item?.output;
    expect(output).toBeTruthy();
    const parsed = JSON.parse(output!);
    expect(parsed).toMatchObject({ ok: true, boardId: "B" });
    expect(parsed.tasks[0]).toMatchObject({
      run: "66666666-6666-4666-8666-666666666666",
      title: "Hidden task",
      status: "needs input",
      targets: ["node"],
    });
    expect(saved.tasks).toHaveBeenCalledWith("B", "tasks-list", {
      action: "list",
    });
    if (keepsInternalStep) expect(parsed.tasks[0].step).toBe(marker);
    else {
      expect(JSON.stringify(parsed)).not.toContain(marker);
      expect(parsed.tasks[0]).not.toHaveProperty("id");
      expect(parsed.tasks[0]).not.toHaveProperty("step");
      expect(parsed.tasks[0]).not.toHaveProperty("updatedAt");
    }
    expect(send).not.toHaveBeenCalled();
    bridge.close();
  },
);

test.each([true, false])(
  "content tools require a valid boardId and late A commands stay on A while B loads (Live = %s)",
  async (live) => {
    const send = vi.fn(),
      write = vi.fn();
    const saved = {
      list: vi.fn(async () => ({ boards: [] })),
      canvas: vi.fn(async (boardId: string) => ({ boardId, rev: 1 })),
      change: vi.fn(async (boardId: string, _change: object, rev: number) => ({
        boardId,
        rev: rev + 1,
        ids: ["node"],
      })),
      memory: vi.fn(async (boardId: string) => ({ boardId, id: "m1" })),
      tasks: vi.fn(async (boardId: string) => ({
        boardId,
        run: "77777777-7777-4777-8777-777777777777",
        state: "starting",
      })),
    };
    const bridge = canvasBridge(
      live,
      "map",
      send,
      write,
      "agents",
      true,
      undefined,
      undefined,
      saved,
    );
    bridge.view(
      1,
      JSON.stringify({ boardId: "A", sceneRevision: 1, generation: 0 }),
    );
    let seq = 0;
    const call = async (name: string, args: object) => {
      const id = "r" + ++seq;
      write.mockClear();
      const event = (event: Parameters<typeof bridge.event>[0]) =>
        bridge.event(
          live
            ? { type: "response.event", delegation_id: "d" + id, event }
            : { ...event, response_id: id },
        );
      event({ type: "response.created", response: { id } });
      event({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          name,
          call_id: "c" + seq,
          arguments: JSON.stringify(args),
        },
      });
      event({
        type: live ? "response.completed" : "response.done",
        response: { id, status: "completed" },
      });
      await setImmediate();
      return write.mock.calls
        .map(([message]) => message as { item?: { output?: string } })
        .find((message) => message.item?.output)?.item?.output;
    };
    const edit = {
      action: "put",
      groups: ["mark"],
      parts: [
        {
          kind: "ring",
          target: "node",
          color: "#FF0000",
          shape: "hand",
          style: { width: 5 },
        },
      ],
    };
    for (const args of [
      { ...edit, rev: 1 },
      { ...edit, boardId: null, rev: 1 },
      { ...edit, boardId: "", rev: 1 },
      { ...edit, boardId: "../bad", rev: 1 },
    ]) {
      const output = await call("annotate", args);
      expect(output).toMatch(/boardId/);
    }
    for (const [name, args] of [
      ["memory", { action: "search", query: "x" }],
      ["tasks", { action: "list" }],
      ["tasks", { action: "start", prompt: "x", boardId: null }],
    ] as const) {
      const output = await call(name, args);
      expect(output).toMatch(/boardId/);
    }
    expect(saved.change).not.toHaveBeenCalled();
    expect(saved.memory).not.toHaveBeenCalled();
    expect(saved.tasks).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // A response started on A; B starts loading (new view generation) before
    // its commands complete. Addressed edits still apply to A, not B.
    const id = "r" + ++seq;
    write.mockClear();
    const event = (event: Parameters<typeof bridge.event>[0]) =>
      bridge.event(
        live
          ? { type: "response.event", delegation_id: "d" + id, event }
          : { ...event, response_id: id },
      );
    event({ type: "response.created", response: { id } });
    const calls = [
      ["annotate", { ...edit, boardId: "A", rev: 1 }],
      [
        "memory",
        {
          action: "remember",
          boardId: "A",
          entry: {
            title: "T",
            body: "B",
            source: "s",
            targets: [],
          },
        },
      ],
      ["tasks", { action: "start", prompt: "Work", boardId: "A" }],
    ] as const;
    for (const [i, [name, args]] of calls.entries())
      event({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          name,
          call_id: "late" + i,
          arguments: JSON.stringify(args),
        },
      });
    bridge.view(2, JSON.stringify({ available: false, boardId: "B" }));
    event({
      type: live ? "response.completed" : "response.done",
      response: { id, status: "completed" },
    });
    await setImmediate();
    expect(saved.change).toHaveBeenCalledWith(
      "A",
      expect.objectContaining({ action: "marks" }),
      1,
    );
    expect(saved.memory).toHaveBeenCalledWith(
      "A",
      expect.objectContaining({
        action: "remember",
      }),
    );
    expect(saved.tasks).toHaveBeenCalledWith("A", "late2", {
      action: "start",
      prompt: "Work",
    });
    expect(send).not.toHaveBeenCalled();
    const outputs = write.mock.calls
      .map(([message]) => message as { item?: { output?: string } })
      .map((message) => message.item?.output)
      .filter((output): output is string => !!output)
      .map((output) => JSON.parse(output));
    expect(outputs).toHaveLength(3);
    expect(outputs.every((output) => output.ok === true)).toBe(true);
    expect(outputs.map((output) => output.boardId)).toEqual(["A", "A", "A"]);
    bridge.close();
  },
);

test("map switch waits for an operation-bound ready view and cancels on failure, supersede or close", async () => {
  const sent: FromCanvas[] = [];
  const events: string[] = [];
  const calls: {
    board: string;
    guard: { id: string; from: string; generation: number; call: string };
    signal?: AbortSignal;
  }[] = [];
  let outcome: (
    board: string,
    signal?: AbortSignal,
  ) => Promise<{
    ok: boolean;
    error?: string;
    archived?: boolean;
    name?: string;
    generation?: number;
  }> = async () => ({
    ok: true,
    archived: true,
    name: "B",
    generation: 1,
  });
  const channel = new CanvasChannel(
    (message) => sent.push(message),
    "map",
    vi.fn(),
    undefined,
    (name) => events.push(name),
    async (board, guard, signal) => {
      calls.push({ board, guard, signal });
      return outcome(board, signal);
    },
  );
  const view = (boardId: string, extra: object = {}, generation = 0) => ({
    key: boardId + ":root:" + generation,
    context: { boardId, sceneRevision: 2, generation, ...extra },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: vi.fn(),
    pause: vi.fn(),
    progress: vi.fn(),
  });
  const results = () =>
    sent.filter(
      (message): message is Extract<FromCanvas, { type: "result" }> =>
        message.type === "result",
    );
  const switchRequest = (
    id: string,
    boardId: string,
    fromBoard: string,
    fromGeneration: number,
    callId = "call-1",
  ) => ({
    type: "command" as const,
    id,
    version: 1,
    boardId,
    fromBoard,
    fromGeneration,
    callId,
    command: { action: "switch" as const, targets: [], option: "" },
  });
  channel.bind(view("A", {}, 0));
  const switching = channel.dispatch(switchRequest("switch-1", "B", "A", 0));
  await Promise.resolve();
  expect(calls).toEqual([
    {
      board: "B",
      guard: { id: "switch-1", from: "A", generation: 0, call: "call-1" },
      signal: calls[0].signal,
    },
  ]);
  // Loading placeholder for the new map is not readiness yet.
  channel.bind(view("B", { available: false }, 1));
  await Promise.resolve();
  expect(results()).toHaveLength(0);
  channel.bind(view("B", { sceneRevision: 7, selected: "node" }, 1));
  await switching;
  expect(JSON.parse(results()[0].text)).toMatchObject({
    ok: true,
    boardId: "B",
    ready: true,
    archived: true,
    name: "B",
    generation: 1,
    rev: 7,
    selected: "node",
  });
  // Duplicate command IDs are ignored without trace events or switcher calls.
  await channel.dispatch(switchRequest("switch-1", "B", "A", 0));
  expect(calls).toHaveLength(1);
  expect(events).not.toContain("ignored");
  // A switch from another source view is stale, as is a failed outcome.
  const count = results().length;
  await channel.dispatch(switchRequest("switch-2", "C", "A", 0));
  expect(calls).toHaveLength(1);
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/view changed/),
  });
  expect(results().length).toBe(count + 1);
  outcome = async () => ({ ok: false, error: "Map unavailable." });
  await channel.dispatch(switchRequest("switch-3", "C", "B", 1, "call-2"));
  expect(calls).toHaveLength(2);
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: false,
    error: "Map unavailable.",
  });
  outcome = async () => {
    throw Error("switcher failed");
  };
  await channel.dispatch(switchRequest("switch-throw", "C", "B", 1, "call-2"));
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: false,
    error: "switcher failed",
  });
  // A failed place after commit settles the wait and aborts the operation even
  // while the switcher promise is still pending.
  let releaseOutcome!: (value: { ok: boolean }) => void;
  outcome = () =>
    new Promise((resolve) => {
      releaseOutcome = resolve;
    });
  const failed = channel.dispatch(
    switchRequest("switch-failed", "C", "B", 1, "call-3"),
  );
  await Promise.resolve();
  channel.bind(view("C", { available: false, failed: true }, 2));
  await failed;
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/map is unavailable/i),
  });
  expect(calls.at(-1)!.signal?.aborted).toBe(true);
  releaseOutcome({ ok: true });
  await Promise.resolve();
  // Returning to A during B loading rejects the old operation; a later
  // independent B open must not confirm it.
  channel.bind(view("A", {}, 0));
  const beforeReturn = results().length;
  const returning = channel.dispatch(
    switchRequest("switch-return", "B", "A", 0, "call-4"),
  );
  await Promise.resolve();
  channel.bind(view("B", { available: false }, 1));
  channel.bind(view("A", {}, 3));
  await returning;
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/interrupted/i),
  });
  const afterReturn = results().length;
  expect(afterReturn).toBe(beforeReturn + 1);
  channel.bind(view("B", {}, 1));
  await Promise.resolve();
  expect(results().length).toBe(afterReturn);
  releaseOutcome({ ok: true });
  // A second command supersedes the first and finishes the first request.
  let releaseFirst!: (value: { ok: boolean }) => void;
  outcome = (board) =>
    board === "B"
      ? new Promise((resolve) => {
          releaseFirst = resolve;
        })
      : Promise.resolve({ ok: true, archived: false, name: "C" });
  channel.bind(view("A", {}, 0));
  const first = channel.dispatch(
    switchRequest("switch-old", "B", "A", 0, "call-5"),
  );
  await Promise.resolve();
  const second = channel.dispatch(
    switchRequest("switch-new", "C", "A", 0, "call-6"),
  );
  await Promise.resolve();
  channel.bind(view("C", {}, 1));
  await first;
  await second;
  expect(JSON.parse(results().at(-2)!.text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/superseded/i),
  });
  expect(JSON.parse(results().at(-1)!.text)).toMatchObject({
    ok: true,
    boardId: "C",
  });
  expect(calls.at(-2)!.signal?.aborted).toBe(true);
  releaseFirst({ ok: true });
  // Closing the channel settles a pending wait and aborts its signal.
  channel.bind(view("A", {}, 0));
  outcome = () =>
    new Promise((resolve) => {
      releaseFirst = resolve;
    });
  const closing = channel.dispatch(
    switchRequest("switch-close", "B", "A", 0, "call-7"),
  );
  await Promise.resolve();
  const closedCount = results().length;
  channel.close();
  await closing;
  expect(results().length).toBe(closedCount);
  expect(calls.at(-1)!.signal?.aborted).toBe(true);
  releaseFirst({ ok: true });
  await Promise.resolve();
});

test.each([true, false])(
  "bridge switch uses the utterance generation, survives invalidate and refuses a late view (Live = %s)",
  async (live) => {
    const send = vi.fn();
    const write = vi.fn();
    const checks: object[] = [];
    let binding = 0;
    const saved = {
      list: vi.fn(),
      canvas: vi.fn(),
      change: vi.fn(),
      memory: vi.fn(),
      tasks: vi.fn(),
      switchMap: vi.fn(async (input: object) => {
        checks.push(input);
        return { ok: true, already: false, board: "B", name: "B" };
      }),
    };
    const bridge = canvasBridge(
      live,
      "map",
      send,
      write,
      "memory",
      true,
      undefined,
      undefined,
      saved,
      undefined,
      "panel-1",
      () => binding,
      "call-1",
    );
    let turn = 0;
    const event = (type: string, fields: object = {}, delegation = "d") => {
      const e = { type, ...fields };
      if (live)
        bridge.event({
          type: "response.event",
          delegation_id: delegation,
          event: e,
        });
      else bridge.event({ ...e, response_id: "r" + turn });
    };
    const call = (callId: string, delegation = "d") =>
      event(
        "response.output_item.done",
        {
          item: {
            type: "function_call",
            name: "canvas",
            call_id: callId,
            arguments: JSON.stringify({
              action: "switch",
              boardId: "B",
              targets: [],
              option: "",
            }),
          },
        },
        delegation,
      );
    const complete = (delegation = "d") =>
      event(
        live ? "response.completed" : "response.done",
        { response: { id: "r" + turn, status: "completed" } },
        delegation,
      );
    bridge.view(
      1,
      JSON.stringify({
        boardId: "A",
        sceneRevision: 1,
        generation: 0,
        opening: 0,
      }),
    );
    bridge.event({ type: "input_audio_buffer.speech_started" });
    if (live)
      bridge.event({
        type: "session.delegation.created",
        delegation: { id: "delegation" },
      });
    turn = 1;
    event("response.created", { response: { id: "r1" } }, "delegation");
    call("switch", "delegation");
    complete("delegation");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(checks).toEqual([
      {
        boardId: "B",
        source: "A",
        generation: 0,
        opening: 0,
        panel: "panel-1",
        viewBoard: "A",
        viewReady: true,
        call: "call-1",
      },
    ]);
    expect(send.mock.calls[0][0]).toMatchObject({
      type: "command",
      boardId: "B",
      version: 1,
      fromBoard: "A",
      fromGeneration: 0,
      fromOpening: 0,
      callId: "call-1",
      command: { action: "switch", targets: [], option: "" },
    });
    binding = 1;
    bridge.view(
      2,
      JSON.stringify({
        boardId: "B",
        sceneRevision: 1,
        generation: 1,
        opening: 0,
      }),
    );
    bridge.result(
      send.mock.calls[0][0].id,
      JSON.stringify({ ok: true, boardId: "B", ready: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(write.mock.calls.at(-1)![0]).toMatchObject({
      type: "response.create",
    });

    // A delayed command from the old utterance cannot switch after A -> C -> A,
    // even when an empty invalidate view arrives before the response.
    turn = 2;
    binding = 2;
    bridge.view(
      3,
      JSON.stringify({
        boardId: "C",
        sceneRevision: 1,
        generation: 2,
        opening: 1,
      }),
    );
    binding = 3;
    bridge.view(
      4,
      JSON.stringify({
        boardId: "A",
        sceneRevision: 1,
        generation: 3,
        opening: 2,
      }),
    );
    bridge.view(5, "");
    event("response.created", { response: { id: "r2" } }, "delegation");
    call("late", "delegation");
    complete("delegation");
    await vi.waitFor(() =>
      expect(JSON.stringify(write.mock.calls)).toMatch(
        /view changed|interrupted/i,
      ),
    );
    expect(send).toHaveBeenCalledOnce();

    // A new utterance on the current A generation can switch.
    bridge.event({ type: "input_audio_buffer.speech_started" });
    if (live)
      bridge.event({
        type: "session.delegation.created",
        delegation: { id: "new-delegation" },
      });
    turn = 3;
    event("response.created", { response: { id: "r3" } }, "new-delegation");
    call("switch-again", "new-delegation");
    complete("new-delegation");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(checks[1]).toMatchObject({
      boardId: "B",
      source: "A",
      generation: 3,
      opening: 2,
      call: "call-1",
    });
    bridge.close();
  },
);

test.each([true, false])(
  "bridge switch rechecks interruption after the server check including already (Live = %s)",
  async (live) => {
    for (const already of [false, true]) {
      const send = vi.fn();
      const write = vi.fn();
      let release!: (value: object) => void;
      let checking!: () => void;
      const entered = new Promise<void>((resolve) => (checking = resolve));
      const saved = {
        list: vi.fn(),
        canvas: vi.fn(),
        change: vi.fn(),
        memory: vi.fn(),
        tasks: vi.fn(),
        switchMap: vi.fn(
          () =>
            new Promise<{
              ok: boolean;
              already?: boolean;
              board?: string;
              name?: string;
            }>((resolve) => {
              checking();
              release = (value) => resolve(value as { ok: boolean });
            }),
        ),
      };
      const bridge = canvasBridge(
        live,
        "map",
        send,
        write,
        "memory",
        true,
        undefined,
        undefined,
        saved,
        undefined,
        "panel-1",
        () => 0,
        "call-1",
      );
      const event = (type: string, fields: object = {}) => {
        const e = { type, ...fields };
        if (live)
          bridge.event({
            type: "response.event",
            delegation_id: "d",
            event: e,
          });
        else bridge.event({ ...e, response_id: "r" });
      };
      bridge.view(
        1,
        JSON.stringify({
          boardId: "A",
          sceneRevision: 1,
          generation: 0,
          opening: 0,
        }),
      );
      bridge.event({ type: "input_audio_buffer.speech_started" });
      if (live)
        bridge.event({
          type: "session.delegation.created",
          delegation: { id: "d" },
        });
      event("response.created", { response: { id: "r" } });
      event("response.output_item.done", {
        item: {
          type: "function_call",
          name: "canvas",
          call_id: "c",
          arguments: JSON.stringify({
            action: "switch",
            boardId: "B",
            targets: [],
            option: "",
          }),
        },
      });
      event(live ? "response.completed" : "response.done", {
        response: { id: "r", status: "completed" },
      });
      await entered;
      bridge.event({ type: "input_audio_buffer.speech_started" });
      release({
        ok: true,
        already,
        board: "B",
        name: "B",
      });
      await vi.waitFor(() =>
        expect(JSON.stringify(write.mock.calls)).toMatch(
          /Interrupted|View changed/,
        ),
      );
      expect(send).not.toHaveBeenCalled();
      expect(JSON.stringify(write.mock.calls)).not.toContain('"already":true');
      bridge.close();
    }
  },
);

test("a displaced generation of the same target map ends the wait once", async () => {
  for (const order of ["outcome-first", "ready-first"] as const) {
    const sent: FromCanvas[] = [];
    const calls: { signal?: AbortSignal }[] = [];
    let release!: (value: object) => void;
    const channel = new CanvasChannel(
      (message) => sent.push(message),
      "map",
      vi.fn(),
      undefined,
      undefined,
      (_board, _guard, signal) => {
        calls.push({ signal });
        return new Promise((resolve) => {
          release = (value) => resolve(value as { ok: boolean });
        });
      },
    );
    const view = (boardId: string, generation: number) => ({
      key: boardId + ":root:" + generation,
      context: { boardId, sceneRevision: 2, generation },
      details: () => ({}),
      run: () => ({}),
      cancelCamera: vi.fn(),
      pause: vi.fn(),
      progress: vi.fn(),
    });
    const results = () =>
      sent.filter(
        (message): message is Extract<FromCanvas, { type: "result" }> =>
          message.type === "result",
      );
    channel.bind(view("A", 0));
    const switching = channel.dispatch({
      type: "command",
      id: "switch-displaced-" + order,
      version: 1,
      boardId: "B",
      fromBoard: "A",
      fromGeneration: 0,
      callId: "call-1",
      command: { action: "switch", targets: [], option: "" },
    });
    await Promise.resolve();
    if (order === "outcome-first") {
      release({ ok: true, archived: false, name: "B", generation: 1 });
      await Promise.resolve();
      await Promise.resolve();
      expect(results()).toHaveLength(0);
      // Only the final B/3 view is delivered; B/1 never becomes ready.
      channel.bind(view("B", 3));
    } else {
      channel.bind(view("B", 3));
      await Promise.resolve();
      expect(results()).toHaveLength(0);
      release({ ok: true, archived: false, name: "B", generation: 1 });
    }
    await switching;
    expect(results()).toHaveLength(1);
    expect(JSON.parse(results()[0].text)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/interrupted|view changed/i),
    });
    expect(calls[0].signal?.aborted).toBe(true);
    await Promise.resolve();
    expect(results()).toHaveLength(1);
  }
});

test.each([true, false])(
  "bridge verifies a positive result against the concrete operation and finishes once (Live = %s)",
  async (live) => {
    const send = vi.fn();
    const write = vi.fn();
    type Status = {
      status: "applied" | "failed" | "unknown" | "reserved";
      board?: string;
      from?: string;
      sourceGeneration?: number;
      generation?: number;
      currentBoard?: string | null;
      currentGeneration?: number;
      archived?: boolean;
      name?: string;
      error?: string;
    };
    let statusCall = 0;
    let resolveStatus!: (value: Status) => void;
    const saved = {
      list: vi.fn(),
      canvas: vi.fn(),
      change: vi.fn(),
      memory: vi.fn(),
      tasks: vi.fn(),
      switchMap: vi.fn(async () => ({
        ok: true,
        already: false,
        board: "B",
        name: "B",
      })),
      switchStatus: vi.fn(() => {
        statusCall++;
        return new Promise<Status>((resolve) => {
          resolveStatus = resolve;
        });
      }),
      switchBegin: vi.fn(),
      switchFail: vi.fn(),
      watchSwitch: vi.fn(() => () => {}),
      switchLive: vi.fn(() => true),
    };
    const bridge = canvasBridge(
      live,
      "map",
      send,
      write,
      "memory",
      true,
      undefined,
      undefined,
      saved,
      undefined,
      "panel-1",
      () => 1,
      "call-1",
    );
    bridge.view(1, JSON.stringify({ boardId: "A", generation: 0, opening: 0 }));
    bridge.event({ type: "input_audio_buffer.speech_started" });
    if (live)
      bridge.event({
        type: "session.delegation.created",
        delegation: { id: "delegation" },
      });
    const event = (type: string, fields: object = {}) => {
      const e = { type, ...fields };
      if (live)
        bridge.event({
          type: "response.event",
          delegation_id: "delegation",
          event: e,
        });
      else bridge.event({ ...e, response_id: "r" });
    };
    event("response.created", { response: { id: "r" } });
    event("response.output_item.done", {
      item: {
        type: "function_call",
        name: "canvas",
        call_id: "c",
        arguments: JSON.stringify({
          action: "switch",
          boardId: "B",
          targets: [],
          option: "",
        }),
      },
    });
    event(live ? "response.completed" : "response.done", {
      response: { id: "r", status: "completed" },
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const command = send.mock.calls[0][0] as { id: string };
    expect(statusCall).toBeGreaterThan(0);
    // The ready view and positive result arrive while the status RPC is pending.
    bridge.view(2, JSON.stringify({ boardId: "B", generation: 1, opening: 0 }));
    bridge.result(
      command.id,
      JSON.stringify({
        ok: true,
        boardId: "B",
        ready: true,
        generation: 1,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    resolveStatus({
      status: "applied",
      board: "B",
      from: "A",
      sourceGeneration: 0,
      generation: 1,
      currentBoard: "B",
      currentGeneration: 1,
      archived: false,
      name: "B",
    });
    await vi.waitFor(() =>
      expect(JSON.stringify(write.mock.calls)).toContain(
        '"type":"response.create"',
      ),
    );
    expect(
      write.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "response.create",
      ),
    ).toHaveLength(1);
    // A repeated result after completion changes nothing.
    bridge.result(
      command.id,
      JSON.stringify({
        ok: true,
        boardId: "B",
        ready: true,
        generation: 1,
      }),
    );
    await Promise.resolve();
    expect(
      write.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "response.create",
      ),
    ).toHaveLength(1);
    expect(
      JSON.stringify(write.mock.calls).match(/function_call_output/g) ?? [],
    ).toHaveLength(1);
    bridge.close();
  },
);
