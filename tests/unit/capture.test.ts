import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { createMap, threadSdk } from "../maps";

const threadId = "thr_map";
const png = "iVBORw0KGgo=";
async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "flux",
    sdk: threadSdk(),
  });
  plugin(bb);
  const { behavior, lifecycle, inspection } = harness;
  const { id: boardId } = await createMap(harness, threadId);
  return {
    boardId,
    watch: (board = boardId) =>
      behavior.experimental_watchRpc("captureQueue", {
        input: { thread: threadId, board },
      }),
    run: (signal?: AbortSignal) =>
      behavior.runCli(["snapshot"], { threadId, signal }),
    tickets: async () =>
      (await behavior.callRpc("captureQueue", {
        thread: threadId,
        board: boardId,
      })) as string[],
    reply: (ticket: string, data: string | null = png, board = boardId) =>
      behavior.callRpc("frame", {
        thread: threadId,
        board,
        ticket,
        png: data,
      }),
    invalidations: inspection.experimental_rpcInvalidations,
    dispose: () => lifecycle.dispose(),
  };
}

test("snapshot requires a visible map in this thread and waits past five seconds", async () => {
  const h = await setup();
  vi.useFakeTimers();
  try {
    h.watch("other");
    expect(await h.run()).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Open the Flux tab"),
    });
    h.watch();
    const pending = h.run();
    const [ticket] = await h.tickets();
    expect(h.invalidations).toContainEqual([
      "capture:" + threadId + ":" + h.boardId,
    ]);
    await expect(h.reply(ticket, png, "other")).rejects.toThrow(/unavailable/);
    await vi.advanceTimersByTimeAsync(60000);
    expect(await h.tickets()).toEqual([ticket]);
    await h.reply(ticket);
    expect(await pending).toMatchObject({ exitCode: 0, stdout: png });
    expect(await h.tickets()).toEqual([]);
  } finally {
    vi.useRealTimers();
    await h.dispose();
  }
});

test("cancel only the caller's ticket and ignore its late frame", async () => {
  const h = await setup();
  try {
    h.watch();
    const caller = new AbortController();
    const first = h.run(caller.signal);
    const second = h.run();
    const [a, b] = await h.tickets();
    caller.abort();
    expect((await first).stderr).toContain("cancelled");
    await h.reply(a);
    expect(await h.tickets()).toEqual([b]);
    await h.reply(b);
    expect((await second).stdout).toBe(png);
    expect((await h.run(caller.signal)).stderr).toContain("cancelled");
    expect(await h.tickets()).toEqual([]);
  } finally {
    await h.dispose();
  }
});

test("closing the last panel or unloading Flux releases every waiting CLI", async () => {
  const h = await setup();
  try {
    const hide = h.watch();
    const pending = [h.run(), h.run()];
    const [ticket] = await h.tickets();
    hide();
    for (const result of await Promise.all(pending))
      expect(result.stderr).toContain("disconnected");
    expect((await h.run()).exitCode).toBe(1);
    h.watch();
    const after = h.run();
    await h.reply(ticket);
    expect(await h.tickets()).toHaveLength(1);
    await h.dispose();
    expect((await after).exitCode).toBe(1);
  } finally {
    await h.dispose();
  }
});

test.each([null, "broken"])(
  "render failure %s reaches the waiting CLI",
  async (data) => {
    const h = await setup();
    try {
      h.watch();
      const pending = h.run();
      const [ticket] = await h.tickets();
      await h.reply(ticket, data);
      expect(await pending).toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining("render"),
      });
      expect(await h.tickets()).toEqual([]);
    } finally {
      await h.dispose();
    }
  },
);
