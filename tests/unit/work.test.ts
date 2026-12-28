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
