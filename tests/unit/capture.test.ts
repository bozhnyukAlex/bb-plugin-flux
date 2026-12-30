import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { createMap, threadSdk } from "../maps";

const threadId = "thr_map";
const panel = "11111111-1111-4111-8111-111111111111";
const generation = 0;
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
    watch: (board = boardId, at = generation, forPanel = panel) =>
      behavior.experimental_watchRpc("captureQueue", {
        input: { thread: threadId, board, panel: forPanel, generation: at },
      }),
    run: (signal?: AbortSignal) =>
      behavior.runCli(["snapshot"], { threadId, signal }),
    tickets: async (forPanel = panel, at = generation, board = boardId) =>
      (await behavior.callRpc("captureQueue", {
        thread: threadId,
        board,
        panel: forPanel,
        generation: at,
      })) as string[],
    waitTickets: async (
      count = 1,
      forPanel = panel,
      at = generation,
      board = boardId,
    ) => {
      let list: string[] = [];
      for (let i = 0; i < 50; i++) {
        list = (await behavior.callRpc("captureQueue", {
          thread: threadId,
          board,
          panel: forPanel,
          generation: at,
        })) as string[];
        if (list.length >= count) return list;
        await Promise.resolve();
      }
      return list;
    },
    reply: (
      ticket: string,
      data: string | null = png,
      board = boardId,
      forPanel = panel,
      at = generation,
    ) =>
      behavior.callRpc("frame", {
        thread: threadId,
        board,
        panel: forPanel,
        generation: at,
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
    const [ticket] = await h.waitTickets();
    expect(h.invalidations).toContainEqual([
      "capture:" + threadId + ":" + h.boardId + ":" + panel + ":0",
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
    const [a, b] = await h.waitTickets(2);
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
    const [ticket] = await h.waitTickets();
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
      const [ticket] = await h.waitTickets();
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

test("two visible panels keep separate tickets, cameras and generations", async () => {
  const h = await setup();
  const secondPanel = "44444444-4444-4444-8444-444444444444";
  try {
    h.watch(h.boardId, 0, panel);
    h.watch(h.boardId, 0, secondPanel);
    const first = h.run();
    const second = h.run();
    let ticketA: string[] = [];
    let ticketB: string[] = [];
    await vi.waitFor(async () => {
      ticketA = await h.waitTickets(1, panel);
      ticketB = await h.waitTickets(1, secondPanel);
      expect(ticketA).toHaveLength(1);
      expect(ticketB).toHaveLength(1);
    });
    expect(ticketA[0]).not.toBe(ticketB[0]);
    // A neighbouring panel cannot answer a ticket issued to another instance.
    await h.reply(ticketA[0], png, h.boardId, secondPanel, 0);
    expect(await h.tickets(panel)).toEqual(ticketA);
    await h.reply(ticketA[0], png, h.boardId, panel, 0);
    expect(await first).toMatchObject({ exitCode: 0, stdout: png });
    expect(await h.tickets(secondPanel)).toEqual(ticketB);
    await h.reply(ticketB[0], png, h.boardId, panel, 0);
    expect(await h.tickets(secondPanel)).toEqual(ticketB);
    await h.reply(ticketB[0], png, h.boardId, secondPanel, 0);
    expect(await second).toMatchObject({ exitCode: 0, stdout: png });
  } finally {
    await h.dispose();
  }
});

test("closing one panel keeps another panel's request and stale generation replies fail", async () => {
  const h = await setup();
  const secondPanel = "55555555-5555-4555-8555-555555555555";
  try {
    const hideFirst = h.watch(h.boardId, 0, panel);
    const hideSecond = h.watch(h.boardId, 0, secondPanel);
    const first = h.run();
    const second = h.run();
    let ticketA: string[] = [];
    let ticketB: string[] = [];
    await vi.waitFor(async () => {
      ticketA = await h.waitTickets(1, panel);
      ticketB = await h.waitTickets(1, secondPanel);
      expect(ticketA).toHaveLength(1);
      expect(ticketB).toHaveLength(1);
    });
    hideFirst();
    expect((await first).stderr).toContain("disconnected");
    // The surviving panel still owns and completes its own request.
    expect(await h.tickets(secondPanel)).toEqual(ticketB);
    await expect(
      h.reply(ticketA[0], png, h.boardId, panel, 0),
    ).resolves.toBeNull();
    await h.reply(ticketB[0], png, h.boardId, secondPanel, 0);
    expect(await second).toMatchObject({ exitCode: 0, stdout: png });
    hideSecond();
    // A->B->A changes the view generation; a late ticket from the old view
    // cannot answer the new view's request.
    const hideOld = h.watch(h.boardId, 0, panel);
    const stale = h.run();
    let oldTicket: string[] = [];
    await vi.waitFor(async () => {
      oldTicket = await h.waitTickets(1, panel, 0);
      expect(oldTicket).toHaveLength(1);
    });
    hideOld();
    expect((await stale).stderr).toContain("disconnected");
    h.watch(h.boardId, 2, panel);
    const current = h.run();
    let newTicket: string[] = [];
    await vi.waitFor(async () => {
      newTicket = await h.waitTickets(1, panel, 2);
      expect(newTicket).toHaveLength(1);
    });
    expect(newTicket[0]).not.toBe(oldTicket[0]);
    await h.reply(oldTicket[0], png, h.boardId, panel, 0);
    expect(await h.tickets(panel, 2)).toEqual(newTicket);
    await h.reply(newTicket[0], png, h.boardId, panel, 2);
    expect(await current).toMatchObject({ exitCode: 0, stdout: png });
  } finally {
    await h.dispose();
  }
});
