import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { canvasBridge, drawTool } from "../../src/server/canvas-tools";
import type { FromCanvas } from "../../src/shared/conversation";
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
  const channel = new CanvasChannel((m) => sent.push(m), false);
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
  const channel = new CanvasChannel((m) => sent.push(m), false);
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
});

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
