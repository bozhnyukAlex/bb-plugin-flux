import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { workspace } from "../../src/shared/work";
import { createMap, threadSdk } from "../maps";

const entry = {
  title: "Price",
  body: "Возврат к модели",
  source: "Recovery sample",
  targets: ["model"],
};
test("materials are scoped, pageable, versioned and cleaned with their map", async () => {
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  plugin(bb);
  try {
    const thread = "map";
    const { id: board } = await createMap(h, thread);
    const { id: otherBoard } = await createMap(h, "other-thread");
    await h.behavior.callRpc("patch", {
      thread,
      board,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "model",
            kind: "service",
            title: "Model",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const body = "я".repeat(17000) + " запрос";
    const result = await h.behavior.runCli(
      ["remember", board, JSON.stringify({ ...entry, body })],
      { threadId: thread },
    );
    const { id } = JSON.parse(result.stdout!);
    expect(JSON.parse(result.stdout!).boardId).toBe(board);
    const memory = (command: object, b = board, caller = thread) =>
      h.behavior.callRpc("memory", { thread: caller, board: b, command });
    const first = (await memory({ action: "read", id })) as {
      body: string;
      next: number;
    };
    const rest = (await memory({ action: "read", id, offset: first.next })) as {
      body: string;
    };
    expect(first.body + rest.body).toBe(body);
    expect(await memory({ action: "search", query: "ЗАПРОС" })).toMatchObject({
      boardId: board,
      items: [{ id, origin: "agent" }],
    });
    await expect(memory({ action: "read", id }, otherBoard)).rejects.toThrow(
      /unavailable/,
    );
    const second = (await memory({
      action: "remember",
      entry: { ...entry, previous: id },
    })) as { id: string };
    expect(await memory({ action: "search" })).toMatchObject({
      items: [{ id: second.id, origin: "voice" }],
    });
    await expect(
      memory({ action: "remember", entry: { ...entry, previous: id } }),
    ).rejects.toThrow(/already revised/);
    await h.behavior.callRpc("forget", { thread, board, id: second.id });
    await expect(memory({ action: "read", id })).rejects.toThrow(/unavailable/);
    await memory({ action: "remember", entry });
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: thread }),
    });
    // Deleting the thread keeps the map and its materials; only the binding goes.
    expect(
      ((await memory({ action: "search" })) as { items: unknown[] }).items,
    ).toHaveLength(1);
    expect(await h.behavior.callRpc("boardFor", thread)).toBeNull();
    // An explicit Delete of the map erases its materials.
    await h.behavior.callRpc("deleteBoard", {
      thread: "other-thread",
      board,
    });
    await expect(
      memory({ action: "search" }, board, "other-thread"),
    ).rejects.toThrow(/unavailable/);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("watching follows runtime, user input, failure and resumption without map edits", async () => {
  const worker = makeThreadResponse({ id: "worker" });
  const row = { ...worker, hasPendingInteraction: false };
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(
      {},
      {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId }),
        list: async () => [row],
      },
    ),
  });
  plugin(bb);
  try {
    const thread = "map";
    const { id: board } = await createMap(h, thread);
    const read = async () =>
      workspace.parse(await h.behavior.callRpc("workspace", { thread, board }))
        .tasks;
    const watch = (watch: boolean) =>
      h.behavior.callRpc("watch", {
        thread,
        board,
        worker: worker.id,
        watch,
        targets: entry.targets,
      });
    await watch(true);
    for (const status of ["active", "error", "active", "idle"] as const) {
      row.runtime.displayStatus = status;
      await h.behavior.emitThreadEvent("experimental_thread.events", {
        thread: worker,
        sequence: 1,
      });
      expect(h.inspection.realtimeSignals.at(-1)).toMatchObject({
        channel: "work:" + board,
      });
      expect(await read()).toMatchObject([{ id: worker.id, status }]);
    }
    row.hasPendingInteraction = true;
    expect(await read()).toMatchObject([{ status: "needs input" }]);
    await watch(false);
    expect(await read()).toEqual([]);
    expect(await h.behavior.callRpc("read", { thread, board })).toMatchObject({
      rev: 0,
      boardId: board,
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("recover a lost spawn acknowledgement once, isolate run publications and reject late results", async () => {
  const thread = "map";
  const worker = makeThreadResponse({
    id: "agent",
    originPluginId: "flux",
    parentThreadId: thread,
  });
  let spawns = 0,
    stops = 0,
    sends = 0,
    metadata: Record<string, string> = {};
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk(
      {},
      {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId }),
        list: async (
          args: { threadIds?: string[]; parentThreadId?: string } = {},
        ) => {
          if (args.threadIds)
            return args.threadIds.includes(worker.id) ? [worker] : [];
          return args.parentThreadId === thread ? [worker] : [];
        },
        spawn: async (args: {
          parentThreadId?: string;
          parentNotifications?: string;
          pluginMetadata?: Record<string, string>;
        }) => {
          expect(args).toMatchObject({
            parentThreadId: thread,
            parentNotifications: "off",
          });
          spawns++;
          metadata = args.pluginMetadata as Record<string, string>;
          throw Error("Connection lost after accept");
        },
        getPluginMetadata: async () => metadata,
        send: async ({ threadId }: { threadId: string }) => {
          expect(threadId).toBe(worker.id);
          sends++;
          return { ok: true, delivery: "sent" as const, messageSequence: 42 };
        },
        stop: async ({ threadId }: { threadId: string }) => {
          expect(threadId).toBe(worker.id);
          stops++;
          return { ok: true as const };
        },
      },
    ),
  });
  plugin(bb);
  try {
    const { id: board } = await createMap(h, thread);
    await h.behavior.callRpc("patch", {
      thread,
      board,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "model",
            kind: "service",
            title: "Model",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const { id: otherBoard } = await createMap(h, "other-thread");
    const ask = async (
      request: string,
      command: object,
      b = board,
      caller = thread,
    ) =>
      (await h.behavior.callRpc("tasks", {
        thread: caller,
        board: b,
        request,
        command,
      })) as { run: string };
    const read = async () =>
      workspace.parse(await h.behavior.callRpc("workspace", { thread, board }));
    const publish = (
      run: string,
      final = false,
      threadId = worker.id,
      projectId = worker.projectId,
      boardId = board,
    ) =>
      h.behavior.callAgentTool(
        "flux_publish",
        { run, boardId, entry, final },
        { threadId, projectId },
      );
    const start = { action: "start", prompt: "Compute", targets: ["model"] };
    const a = await ask("original", start);
    expect(metadata.fluxRun).toBe(a.run);
    // No panel refresh between the lost reply and the first publication.
    await publish(a.run);
    expect((await read()).tasks).toMatchObject([
      {
        run: a.run,
        id: worker.id,
        outcome: "no final result",
        initiator: thread,
      },
    ]);
    expect((await ask("original", start)).run).toBe(a.run);
    expect(spawns).toBe(1);
    await expect(publish(a.run, false, "different")).rejects.toThrow(
      /not open/,
    );
    await expect(publish(a.run, false, worker.id, "different")).rejects.toThrow(
      /not open/,
    );
    expect((await read()).materials).toMatchObject([
      { run: a.run, author: worker.id, final: false },
    ]);
    const partial = await read();
    expect(partial.tasks[0].materialId).toBe(partial.materials[0].id);
    const results = await h.behavior.callRpc("memory", {
      thread,
      board,
      command: {
        action: "search",
        query: "Отзывы возврат к модели цена",
        run: a.run,
      },
    });
    expect(results).toMatchObject({
      items: [{ id: partial.tasks[0].materialId }],
    });
    const follow = { action: "send_message", prompt: "Recheck", run: a.run };
    await expect(
      ask("cross", follow, otherBoard, "other-thread"),
    ).rejects.toThrow(/latest run/);
    const b = await ask("next", follow);
    expect((await read()).tasks[0].materialId).toBeUndefined();
    expect(sends).toBe(1);
    expect((await ask("next", follow)).run).toBe(b.run);
    expect(sends).toBe(1);
    await expect(publish(a.run, true)).rejects.toThrow(/not open/);
    await expect(
      ask("stop-old", { action: "stop", run: a.run }),
    ).rejects.toThrow(/latest run/);
    await ask("stop", { action: "stop", run: b.run });
    await expect(publish(b.run, true)).rejects.toThrow(/not open/);
    expect(stops).toBe(1);
    expect((await read()).tasks).toMatchObject([
      { outcome: "stopped", run: b.run },
    ]);
    expect((await read()).materials).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("materials validate targets on the target map while allowing shared IDs and empty targets", async () => {
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  plugin(bb);
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    const seed = async (board: string, nodes: string[]) =>
      h.behavior.callRpc("patch", {
        thread: "t1",
        board,
        edit: {
          rev: 0,
          nodes: nodes.map((id) => ({
            id,
            kind: "service",
            title: id,
            color: "ice",
            x: 0,
            y: 0,
          })),
        },
      });
    await seed(A.id, ["shared", "onlyA"]);
    await seed(B.id, ["shared", "onlyB"]);
    const entry = (targets: string[]) => ({
      title: "Memory " + targets.join(","),
      body: "Sourced body",
      source: "synthetic",
      targets,
    });
    const materials = async (board: string, caller: string) =>
      (await h.behavior.callRpc("memory", {
        thread: caller,
        board,
        command: { action: "search" },
      })) as { items: unknown[] };
    // Missing and other-map-only targets fail before any material is stored.
    const missing = await h.behavior.runCli(
      ["remember", A.id, JSON.stringify(entry(["missing"]))],
      { threadId: "t1" },
    );
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toMatch(/targets must be existing/);
    const foreign = await h.behavior.runCli(
      ["remember", A.id, JSON.stringify(entry(["onlyB"]))],
      { threadId: "t1" },
    );
    expect(foreign.exitCode).toBe(1);
    expect(foreign.stderr).toMatch(/targets must be existing/);
    await expect(
      h.behavior.callRpc("memory", {
        thread: "t1",
        board: A.id,
        command: { action: "remember", entry: entry(["onlyB"]) },
      }),
    ).rejects.toThrow(/targets must be existing/);
    await expect(
      h.behavior.callRpc("memory", {
        thread: "t1",
        board: A.id,
        command: { action: "remember", entry: entry(["missing"]) },
      }),
    ).rejects.toThrow(/targets must be existing/);
    expect((await materials(A.id, "t1")).items).toEqual([]);
    // The same object ID is valid on either map, and empty targets are valid.
    const sharedA = await h.behavior.runCli(
      ["remember", A.id, JSON.stringify(entry(["shared"]))],
      { threadId: "t1" },
    );
    expect(sharedA.exitCode).toBe(0);
    for (const board of [A.id, B.id]) {
      await expect(
        h.behavior.callRpc("memory", {
          thread: "t1",
          board,
          command: {
            action: "remember",
            entry: entry(
              board === A.id ? ["shared", "onlyA"] : ["shared", "onlyB"],
            ),
          },
        }),
      ).resolves.toMatchObject({ boardId: board });
    }
    const empty = await h.behavior.callRpc("memory", {
      thread: "t1",
      board: B.id,
      command: { action: "remember", entry: entry([]) },
    });
    expect(empty).toMatchObject({ boardId: B.id });
  } finally {
    await h.lifecycle.dispose();
  }
});
