import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import { canvasBridge } from "../../src/server/canvas-tools";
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
