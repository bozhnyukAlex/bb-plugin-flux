import { setImmediate } from "node:timers/promises";

import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { canvasBridge, editorTools } from "../../src/server/canvas-tools";
import {
  type Change,
  lookup,
  mergeChanges,
  prepare,
} from "../../src/server/editor";
import type {
  CanvasRequest,
  FromProvider,
} from "../../src/shared/conversation";
import { builtins } from "../../src/shared/library/catalog";
import {
  defaultPreferences,
  voicePreferences,
} from "../../src/shared/voice-settings";

function op(name: Parameters<typeof prepare>[0], args: object): Change {
  const result = prepare(name, args);
  if (result.action !== "graph" && result.action !== "marks")
    throw Error("Expected an edit");
  return result;
}
const update = (fields: object) =>
  op("update_objects", { objects: [{ id: "guest", ...fields }] });
test("strict and realtime tools expose small template references, excluding old commands and diagrams", () => {
  for (const live of [true, false]) {
    const tools = editorTools(live);
    expect(tools.map((t) => t.name)).toEqual([
      "edit_graph",
      "update_objects",
      "draw_vector",
      "annotate",
      "organize",
    ]);
    expect(JSON.stringify(tools)).not.toContain('"diagram"');
    expect(JSON.stringify(tools[0])).not.toContain('"layers"');
  }
  expect(() =>
    op("draw_vector", {
      action: "put",
      groups: ["x"],
      parts: [{ kind: "diagram" }],
    }),
  ).toThrow();
  expect(() =>
    op("annotate", {
      action: "put",
      groups: ["x"],
      parts: [{ kind: "diagram" }],
    }),
  ).toThrow();
  const result = lookup(builtins, "describe", "hotel");
  expect(result).toMatchObject({
    kind: "vector",
    parameters: expect.arrayContaining(["title", "color", "fields"]),
  });
  expect(JSON.stringify(result)).not.toContain("layers");
  expect(() =>
    op("edit_graph", { nodes: [{ id: "x", template: "missing" }] }),
  ).toThrow(/Unknown template/);
  expect(() =>
    op("edit_graph", { nodes: [{ id: "x", template: "line" }] }),
  ).toThrow(/values/);
  const { voices, model, mode, snapshots } = defaultPreferences;
  expect(voicePreferences.parse({ voices, model, mode, snapshots })).toEqual(
    defaultPreferences,
  );
});
test("a single graph command resolves local references, preserves existing IDs and supports relative placement", () => {
  const args = {
    nodes: [
      { id: "bot", template: "agent" },
      {
        id: "hotel",
        template: "hotel",
        placement: { relativeTo: "bot", side: "right" },
        fields: [{ name: "Звёзды", value: 4 }],
      },
    ],
    links: [
      { id: "a", from: "guest", to: "bot" },
      { id: "b", from: "bot", to: "hotel" },
    ],
    drop: ["old"],
  };
  const command = op("edit_graph", args);
  if (command.action !== "graph") throw Error();
  const [bot, hotel] = command.edit.nodes!;
  expect(command.edit.links).toMatchObject([
    { from: "guest", to: bot.id },
    { from: bot.id, to: hotel.id },
  ]);
  expect(hotel).toMatchObject({
    placement: { relativeTo: bot.id, side: "right" },
    fields: [{ name: "Звёзды", value: 4 }],
  });
  expect(command.edit.drop).toEqual(["old"]);
  expect(bot.id).not.toBe("bot");
});
test("compatible fields coalesce and conflicts reject the whole change with the target ID", () => {
  const a = update({ title: "Другой гость" }),
    b = update({ color: "rose" }),
    c = update({ placement: { x: 50, y: 28 } });
  for (const edits of [
    [a, b, c],
    [c, b, a],
  ]) {
    expect(mergeChanges(edits)).toMatchObject({
      edit: {
        updates: [{ id: "guest", color: "rose", title: "Другой гость" }],
        move: [{ id: "guest", placement: { x: 50, y: 28 } }],
      },
    });
  }
  expect(() => mergeChanges([a, update({ title: "A" })])).toThrow(
    "guest.title",
  );
  expect(() =>
    mergeChanges([a, op("edit_graph", { drop: ["guest"] })]),
  ).toThrow("guest");
  expect(() =>
    op("annotate", { action: "preview_save", groups: [], parts: [] }),
  ).toThrow();
  expect(() =>
    mergeChanges([c, update({ placement: { x: 0, y: 0 } })]),
  ).toThrow("guest");
});
function harness(
  parallel = true,
  live = true,
  library = async () => builtins.slice(0, 0),
  access: "map" | "on-warning" = "map",
) {
  const trace: {
    name: string;
    data?: object;
    level?: string;
    image?: string;
  }[] = [];
  const sent: CanvasRequest[] = [];
  const outputs = new Map<string, string>();
  const events: string[] = [];
  const bridge = canvasBridge(
    live,
    access,
    (m: FromProvider) => {
      if (m.type === "command") sent.push(m);
    },
    (m) => {
      const event = m as {
        type: string;
        item?: { call_id: string; output: string };
      };
      events.push(event.type);
      if (event.item) outputs.set(event.item.call_id, event.item.output);
    },
    "agents",
    parallel,
    library,
    (name, data, level, image) => trace.push({ name, data, level, image }),
  );
  bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
  events.length = 0;
  outputs.clear();
  trace.length = 0;
  function emit(calls: [string, object][]) {
    const event = (type: string, data: object = {}) =>
      bridge.event(
        live
          ? {
              type: "response.event",
              delegation_id: "d",
              event: { type, ...data },
            }
          : { response_id: "r", type, ...data },
      );
    event("response.created");
    const prepared = calls.map(([name, raw]) => {
      const args = raw as Record<string, unknown>;
      if (name === "canvas") return [name, { boardId: "map", ...args }];
      if (name === "tasks" || name === "memory")
        return [name, { boardId: "map", ...args }];
      return [name, { boardId: "map", rev: 1, ...args }];
    });
    for (const [i, [name, args]] of prepared.entries())
      event("response.output_item.done", {
        item: {
          type: "function_call",
          name,
          arguments: JSON.stringify(args),
          call_id: "c" + i,
        },
      });
    const done = () =>
      event(live ? "response.completed" : "response.done", {
        response: { id: "r", status: "completed" },
      });
    done();
    done();
  }
  return { bridge, emit, sent, outputs, events, trace };
}
test.each([true, false])(
  "two writes start together and settle once in either order (Live %s)",
  async (live) => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const { bridge, sent, events, outputs, emit, trace } = harness(
        true,
        live,
      );
      emit([
        ["tasks", { action: "start", prompt: "A" }],
        ["tasks", { action: "start", prompt: "B" }],
      ]);
      expect(sent).toHaveLength(2);
      for (const i of order) bridge.result(sent[i].id, "done" + i);
      await setImmediate();
      expect(
        trace.filter((t) => t.name === "tool.result").map((t) => t.data),
      ).toMatchObject(order.map((i) => ({ callId: "c" + i })));
      expect(
        trace.filter((t) => t.name === "tool.sent").map((t) => t.data),
      ).toMatchObject([{ callId: "c0" }, { callId: "c1" }]);
      expect([...outputs]).toEqual([
        ["c0", "done0"],
        ["c1", "done1"],
      ]);
      expect(events.filter((e) => e === "response.create")).toHaveLength(1);
      expect(events).toHaveLength(3);
      bridge.close();
    }
  },
);
test("sequential mode dispatches the second write only after the first response", async () => {
  const { bridge, sent, emit, outputs } = harness(false);
  emit([
    ["update_objects", { objects: [{ id: "one", color: "gold" }] }],
    ["update_objects", { objects: [{ id: "two", color: "gold" }] }],
  ]);
  expect(sent).toHaveLength(1);
  bridge.result(sent[0].id, "a");
  await setImmediate();
  expect(sent).toHaveLength(2);
  bridge.result(sent[1].id, "b");
  await setImmediate();
  expect([...outputs.values()]).toEqual(["a", "b"]);
  bridge.close();
});
test("shared placement, inspect and a real job start before completion and each caller gets exactly one output", async () => {
  const { bridge, sent, emit, outputs, events } = harness();
  emit([
    ["edit_graph", { nodes: [{ id: "x", template: "person" }] }],
    ["edit_graph", { nodes: [{ id: "x", template: "agent" }] }],
    ["canvas", { action: "inspect", option: "", targets: [] }],
    ["tasks", { action: "start", prompt: "work" }],
  ]);
  await setImmediate();
  expect(sent.map((m) => m.command.action)).toEqual([
    "inspect",
    "tasks",
    "graph",
  ]);
  const graph = sent[2].command;
  if (graph.action !== "graph") throw Error();
  expect(new Set(graph.edit.nodes!.map((n) => n.id)).size).toBe(2);
  bridge.result(sent[1].id, "work");
  bridge.result(sent[0].id, "view");
  bridge.result(sent[2].id, "graph");
  await setImmediate();
  expect([...outputs.values()]).toEqual(["graph", "graph", "view", "work"]);
  expect(events).toHaveLength(5);
  bridge.close();
});
test("conflicting graph calls dispatch nothing while independent jobs report their actual outcome", async () => {
  const { bridge, sent, emit, outputs } = harness();
  emit([
    ["edit_graph", { drop: ["guest"] }],
    ["update_objects", { objects: [{ id: "guest", color: "gold" }] }],
    ["tasks", { action: "start", prompt: "work" }],
  ]);
  await setImmediate();
  expect(sent.map((m) => m.command.action)).toEqual(["tasks"]);
  bridge.result(sent[0].id, "started");
  await setImmediate();
  expect([...outputs.values()]).toEqual([
    expect.stringContaining("guest"),
    expect.stringContaining("guest"),
    "started",
  ]);
  bridge.close();
});
test("barge-in during template lookup prevents a late commit", async () => {
  let resolve!: (items: typeof builtins) => void;
  const latch = new Promise<typeof builtins>((finish) => {
    resolve = finish;
  });
  const { bridge, sent, emit, outputs } = harness(true, true, () => latch);
  emit([["edit_graph", { fragments: [{ id: "a", template: "booking" }] }]]);
  bridge.event({ type: "input_audio_buffer.speech_started" });
  resolve([]);
  await setImmediate();
  expect(sent).toEqual([]);
  expect(outputs.get("c0")).toContain("interrupted");
  bridge.close();
});
test("the panel confirms overlapping operations by request ID in reverse order", async () => {
  const send = vi.fn(),
    commit = vi.fn();
  const channel = new CanvasChannel(send, "map", commit);
  channel.bind({
    key: "x",
    context: { boardId: "A" },
    details: () => ({}),
    run: () => ({ commit: true }),
    pause: vi.fn(),
    progress: vi.fn(),
    cancelCamera: vi.fn(),
  });
  const requests = ["a", "b"].map((id) =>
    channel.dispatch({
      id,
      type: "command",
      version: 1,
      boardId: "A",
      command: { action: "fit", targets: [], option: "" },
    }),
  );
  expect(commit).toHaveBeenCalledTimes(2);
  channel.confirm("b");
  await requests[1];
  channel.confirm("a");
  await requests[0];
  expect(send.mock.calls.slice(1).map(([m]) => m.id)).toEqual(["b", "a"]);
  channel.close();
});
test("catalog search, description and insertion share one snapshot and omit stored artwork from lookup results", async () => {
  const hotel = builtins.find((t) => t.id === "hotel")!;
  const custom = { ...hotel, id: "user_sample", title: "Семейный номер" };
  const read = vi.fn(async () => [custom]);
  const { bridge, sent, emit, outputs } = harness(true, true, read);
  emit([
    ["canvas", { action: "search", option: "семейный", targets: [] }],
    ["canvas", { action: "describe", option: "user_sample", targets: [] }],
    [
      "edit_graph",
      { nodes: [{ id: "room", template: "user_sample", title: "Номер 3" }] },
    ],
  ]);
  await setImmediate();
  expect(read).toHaveBeenCalledOnce();
  expect(sent).toHaveLength(1);
  expect(sent[0].command).toMatchObject({
    action: "graph",
    edit: { nodes: [{ title: "Номер 3" }] },
  });
  expect(outputs.get("c0")).toContain("user_sample");
  expect(outputs.get("c1")).toContain("parameters");
  expect(outputs.get("c1")).not.toContain("layers");
  bridge.close();
});
test("a blocked catalog read cannot block an independent job, an invalid proposal changes no objects", async () => {
  let release!: () => void;
  const read = () =>
    new Promise<typeof builtins>((resolve) => {
      release = () => resolve([]);
    });
  const { bridge, sent, emit, outputs } = harness(true, true, read);
  emit([
    ["edit_graph", { nodes: [{ id: "lost", template: "missing" }] }],
    ["tasks", { action: "start", prompt: "work" }],
    ["update_objects", { objects: [{ id: "guest", title: "Guest" }] }],
  ]);
  expect(sent.map((m) => m.command.action)).toEqual(["tasks"]);
  bridge.result(sent[0].id, "started");
  release();
  await setImmediate();
  expect(sent).toHaveLength(1);
  expect([...outputs.values()]).toEqual([
    expect.stringContaining("Unknown template"),
    "started",
    expect.stringContaining("Unknown template"),
  ]);
  bridge.close();
});

test("parallel edits keep both tool IDs, one panel command and one review image in the trace", async () => {
  const { bridge, sent, emit, trace } = harness(
    true,
    true,
    undefined,
    "on-warning",
  );
  emit([
    [
      "edit_graph",
      {
        nodes: [
          {
            id: "field",
            template: "input",
            inputs: [{ name: "v", value: "private value" }],
          },
        ],
      },
    ],
    ["update_objects", { objects: [{ id: "guest", title: "Guest" }] }],
  ]);
  await setImmediate();
  expect(sent).toHaveLength(1);
  const { id } = sent[0];
  const image = "iVBORw0KGgo=";
  bridge.result(id, JSON.stringify({ ok: true, warnings: ["overlap"] }), image);
  await setImmediate();
  const data = (event: string) =>
    trace.filter((t) => t.name === event).map((t) => t.data);
  const calls = ["c0", "c1"].map((callId) => ({ callId, id, delegation: "d" }));
  expect(data("tool.dispatch")).toMatchObject(calls);
  expect(data("tool.result")).toMatchObject(calls);
  expect(data("tool.sent")).toMatchObject([
    { callId: "c0", image: true },
    { callId: "c1", image: false },
  ]);
  expect(trace.filter((t) => t.image === image)).toHaveLength(1);
  expect(JSON.stringify(trace)).not.toContain("private value");
  bridge.close();
});
