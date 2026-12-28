import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { workspace } from "../../src/shared/work";

const board = "map";
const entry = {
  title: "Price",
  body: "Возврат к модели",
  source: "Recovery sample",
  targets: ["model"],
};
test("materials are scoped, pageable, versioned and cleaned with their map", async () => {
  const { bb, harness: h } = createFakePluginHost({ pluginId: "flux" });
  plugin(bb);
  try {
    const body = "я".repeat(17000) + " запрос";
    const result = await h.behavior.runCli(
      ["remember", JSON.stringify({ ...entry, body })],
      { threadId: board },
    );
    const { id } = JSON.parse(result.stdout!);
    const memory = (command: object, b = board) =>
      h.behavior.callRpc("memory", { board: b, command });
    const first = (await memory({ action: "read", id })) as {
      body: string;
      next: number;
    };
    const rest = (await memory({ action: "read", id, offset: first.next })) as {
      body: string;
    };
    expect(first.body + rest.body).toBe(body);
    expect(await memory({ action: "search", query: "ЗАПРОС" })).toMatchObject({
      items: [{ id, origin: "agent" }],
    });
    await expect(memory({ action: "read", id }, "other")).rejects.toThrow(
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
    await h.behavior.callRpc("forget", { board, id: second.id });
    await expect(memory({ action: "read", id })).rejects.toThrow(/unavailable/);
    await memory({ action: "remember", entry });
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: board }),
    });
    expect(await memory({ action: "search" })).toEqual({ items: [] });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("watching follows runtime, user input, failure and resumption without map edits", async () => {
  const worker = makeThreadResponse({ id: "worker" });
  const row = { ...worker, hasPendingInteraction: false };
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        list: async () => [row],
      },
    },
  });
  plugin(bb);
  try {
    const read = async () =>
      workspace.parse(await h.behavior.callRpc("workspace", board)).tasks;
    const watch = (watch: boolean) =>
      h.behavior.callRpc("watch", {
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
        channel: "work:map",
      });
      expect(await read()).toMatchObject([{ id: worker.id, status }]);
    }
    row.hasPendingInteraction = true;
    expect(await read()).toMatchObject([{ status: "needs input" }]);
    await watch(false);
    expect(await read()).toEqual([]);
    expect(await h.behavior.callRpc("read", board)).toMatchObject({ rev: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("recover a lost spawn acknowledgement once, isolate run publications and reject late results", async () => {
  const worker = makeThreadResponse({
    id: "agent",
    originPluginId: "flux",
    parentThreadId: board,
  });
  let spawns = 0,
    stops = 0,
    sends = 0,
    metadata: Record<string, string> = {};
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        spawn: async (args) => {
          expect(args).toMatchObject({
            parentThreadId: board,
            parentNotifications: "off",
          });
          spawns++;
          metadata = args.pluginMetadata as Record<string, string>;
          throw Error("Connection lost after accept");
        },
        getPluginMetadata: async () => metadata,
        list: async () => [worker],
        send: async ({ threadId }) => {
          expect(threadId).toBe(worker.id);
          sends++;
          return { ok: true, delivery: "sent", messageSequence: 42 };
        },
        stop: async ({ threadId }) => {
          expect(threadId).toBe(worker.id);
          stops++;
          return { ok: true };
        },
      },
    },
  });
  plugin(bb);
  try {
    const ask = async (request: string, command: object, b = board) =>
      (await h.behavior.callRpc("tasks", { board: b, request, command })) as {
        run: string;
      };
    const read = async () =>
      workspace.parse(await h.behavior.callRpc("workspace", board));
    const publish = (
      run: string,
      final = false,
      threadId = worker.id,
      projectId = worker.projectId,
    ) =>
      h.behavior.callAgentTool(
        "flux_publish",
        { run, entry, final },
        { threadId, projectId },
      );
    const start = { action: "start", prompt: "Compute", targets: ["model"] };
    const a = await ask("original", start);
    expect(metadata.fluxRun).toBe(a.run);
    // No panel refresh between the lost reply and the first publication.
    await publish(a.run);
    expect((await read()).tasks).toMatchObject([
      { run: a.run, id: worker.id, outcome: "no final result" },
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
    await expect(ask("cross", follow, "other")).rejects.toThrow(/latest run/);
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
