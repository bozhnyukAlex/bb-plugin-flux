import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { canvasBridge } from "../../src/server/canvas-tools";
import { recording, traceRow } from "../../src/shared/trace";
import { createMap, threadSdk } from "../maps";

test("session isolation, revisions, late frames, CLI pagination and cleanup", async () => {
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(bb);
  const thread = "map",
    panel = crypto.randomUUID();
  const { id: board } = await createMap(h, thread);
  const rpc = h.behavior.callRpc;
  const cli = async (...args: string[]) =>
    (await h.behavior.runCli(args, { threadId: thread })).stdout!;
  try {
    expect(JSON.parse(await cli("sessions"))).toEqual([]);
    const r = recording.parse(
      await rpc("startTrace", { thread, board, panel }),
    );
    const key = { thread, board, session: r.session };
    await expect(rpc("startTrace", { thread, board, panel })).rejects.toThrow();
    await expect(rpc("deleteTrace", key)).rejects.toThrow();
    await expect(rpc("trace", { ...key, board: "wrong" })).rejects.toThrow();
    const png = "iVBORw0KGgo=";
    const frame = {
      ...r,
      thread,
      name: "frame",
      order: 1,
      at: 1,
      data: {},
      level: "info",
      png,
    };
    await rpc("record", { ...frame, panel: crypto.randomUUID() });
    await rpc("record", frame);
    const change = {
      thread,
      board,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "page",
            kind: "browser",
            title: "Web",
            url: "https://private.example",
            width: 800,
            height: 640,
            x: 0,
            y: 0,
            color: "ice",
          },
        ],
      },
    };
    await rpc("patch", change);
    await expect(rpc("patch", change)).rejects.toThrow();
    expect(await cli("trace", r.session, "--image", "2")).toBe(png);
    expect(await cli("trace", r.session, "--event", "3")).not.toContain(
      "private.example",
    );
    expect(
      JSON.parse(await cli("trace", r.session, "--errors")).events,
    ).toMatchObject([{ seq: 4, name: "map.rejected" }]);
    for (let order = 2; order <= 100; order++)
      await rpc("record", { ...frame, order, png: undefined });
    const first = JSON.parse(await cli("trace", r.session, "--json"));
    expect(first.next).toBe(100);
    expect(
      JSON.parse(await cli("trace", r.session, "--after", "100")).events,
    ).toHaveLength(3);
    await rpc("stopTrace", key);
    const second = recording.parse(
      await rpc("startTrace", { thread, board, panel }),
    );
    await rpc("record", frame);
    expect(
      await rpc("trace", { thread, board, session: second.session }),
    ).toHaveLength(1);
    await rpc("deleteTrace", key);
    await expect(rpc("traceImage", { ...key, seq: 2 })).rejects.toThrow();
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: thread }),
    });
    // Sessions belong to the map; another unbound thread cannot read them.
    await expect(
      rpc("sessions", { thread: "other-thread", board }),
    ).rejects.toThrow(/Select this map/);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("stopping one map's recording leaves a neighbouring panel recording intact", async () => {
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(),
  });
  plugin(bb);
  try {
    const board = await createMap(h, "t1", "A");
    const neighbour = await createMap(h, "t2", "C");
    const rpc = h.behavior.callRpc;
    const first = recording.parse(
      await rpc("startTrace", {
        thread: "t1",
        board: board.id,
        panel: crypto.randomUUID(),
      }),
    );
    const second = recording.parse(
      await rpc("startTrace", {
        thread: "t2",
        board: neighbour.id,
        panel: crypto.randomUUID(),
      }),
    );
    await rpc("stopTrace", {
      thread: "t1",
      board: board.id,
      session: first.session,
    });
    await rpc("record", {
      thread: "t2",
      ...second,
      name: "frame",
      order: 1,
      at: 1,
      data: { marker: "NEIGHBOUR_OK" },
      level: "info",
    });
    const rows = traceRow.array().parse(
      await rpc("trace", {
        thread: "t2",
        board: neighbour.id,
        session: second.session,
      }),
    );
    expect(rows.map((row) => row.name)).toEqual(["map.initial", "panel.frame"]);
    expect(rows).toHaveLength(2);
    expect(
      await rpc("sessions", { thread: "t1", board: board.id }),
    ).toMatchObject([{ id: first.session, ended: expect.any(Number) }]);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("tool IDs join responses to dispatch and warnings survive a successful result", async () => {
  const rows: object[] = [];
  let id = "";
  const bridge = canvasBridge(
    false,
    "map",
    (m) => {
      if (m.type === "command") id = m.id;
    },
    () => {},
    undefined,
    true,
    undefined,
    (name, data, level) => rows.push({ name, data, level }),
  );
  bridge.view(1, JSON.stringify({ boardId: "map", sceneRevision: 1 }));
  const response = { id: "r", status: "completed" };
  bridge.event({ type: "response.created", response });
  bridge.event({
    type: "response.output_item.done",
    response_id: "r",
    item: {
      type: "function_call",
      name: "canvas",
      call_id: "c",
      arguments: JSON.stringify({
        action: "fit",
        targets: [],
        option: "",
        boardId: "map",
      }),
    },
  });
  bridge.event({ type: "response.done", response });
  expect(id).toBeTruthy();
  bridge.result(id, JSON.stringify({ ok: true, warnings: ["overlap"] }));
  await Promise.resolve();
  expect(rows).toContainEqual(
    expect.objectContaining({
      name: "tool.dispatch",
      data: expect.objectContaining({ response: "r", callId: "c", id }),
    }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({ name: "tool.result", level: "warning" }),
  );
});

test("late BB publications remain discoverable by run without extending a stopped trace", async () => {
  const thread = "map";
  const worker = makeThreadResponse({
    id: "agent",
    parentThreadId: thread,
    originPluginId: "flux",
  });
  let prompt = "";
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        getPluginMetadata: async () => ({}),
        spawn: async (args) => {
          prompt = String(args.prompt);
          return worker;
        },
        events: {
          list: async () =>
            [prompt, "unrelated"].map((text, index) => ({
              seq: index + 1,
              type: "client/turn/requested" as const,
              createdAt: 11 + index,
              id: String(index),
              threadId: worker.id,
              scope: { kind: "thread" as const },
              data: {
                originPluginId: "flux",
                requestId: index ? "other" : "req",
                input: [{ type: "text" as const, text, mentions: [] }],
                direction: "outbound" as const,
                initiator: "user" as const,
                source: "spawn" as const,
                request: { method: "thread/start" as const, params: {} },
                execution: {
                  model: "test",
                  serviceTier: "default",
                  reasoningLevel: "high",
                  permissionMode: "readonly" as const,
                  source: "client/turn/requested" as const,
                },
                senderThreadId: thread,
                target: { kind: "thread-start" as const },
              },
            })),
        },
      },
    },
  });
  plugin(bb);
  try {
    const { id: board } = await createMap(h, thread);
    const { id: otherBoard } = await createMap(h, "other-thread");
    const rpc = h.behavior.callRpc;
    const { session } = recording.parse(
      await rpc("startTrace", { thread, board, panel: crypto.randomUUID() }),
    );
    const { run } = (await rpc("tasks", {
      thread,
      board,
      request: "abc",
      command: { action: "start", prompt: "investigate" },
    })) as { run: string };
    await rpc("stopTrace", { thread, board, session });
    const before = await rpc("trace", { thread, board, session });
    await h.behavior.callAgentTool(
      "flux_publish",
      {
        run,
        boardId: board,
        final: true,
        entry: {
          title: "Final",
          body: "sensitive",
          source: "here",
          targets: [],
        },
      },
      { threadId: worker.id, projectId: worker.projectId },
    );
    expect(await rpc("trace", { thread, board, session })).toEqual(before);
    const result = await h.behavior.runCli(["trace", session, "--run", run], {
      threadId: thread,
    });
    expect(JSON.parse(result.stdout!)).toMatchObject({
      state: "complete",
      worker: "agent",
      requests: [{ seq: 1, requestId: "req" }],
      publications: [{ final: true }],
    });
    expect(result.stdout).not.toContain("sensitive");
    await expect(
      rpc("traceRun", { thread, board: otherBoard, session, run }),
    ).rejects.toThrow();
  } finally {
    await h.lifecycle.dispose();
  }
});
