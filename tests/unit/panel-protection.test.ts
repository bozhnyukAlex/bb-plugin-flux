import { expect, test, vi } from "vitest";

import {
  assertDictationTarget,
  switchPanelBoard,
} from "../../src/app/live/board-switch";
import { CanvasChannel } from "../../src/app/live/channel";
import type { FromCanvas } from "../../src/shared/conversation";

test("a map switch finishes the local recording before opening and applying the next map", async () => {
  const order: string[] = [];
  let finishStop!: () => void;
  const stop = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  const open = vi.fn(async () => {
    order.push("open");
    return "B";
  });
  const apply = vi.fn(() => order.push("apply"));
  const switching = switchPanelBoard({
    stopOwn: async () => {
      order.push("stop-start");
      await stop;
      order.push("stop-done");
    },
    open,
    apply,
  });
  await Promise.resolve();
  expect(order).toEqual(["stop-start"]);
  expect(open).not.toHaveBeenCalled();
  finishStop();
  await expect(switching).resolves.toBe("B");
  expect(order).toEqual(["stop-start", "stop-done", "open", "apply"]);
});

test("a failed recording stop or open leaves the current panel unchanged", async () => {
  const apply = vi.fn();
  const open = vi.fn(async () => "B");
  await expect(
    switchPanelBoard({
      stopOwn: async () => {
        throw Error("stop failed");
      },
      open,
      apply,
    }),
  ).rejects.toThrow(/stop failed/);
  expect(open).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  await expect(
    switchPanelBoard({
      stopOwn: async () => {},
      open: async () => {
        throw Error("open failed");
      },
      apply,
    }),
  ).rejects.toThrow(/open failed/);
  expect(apply).not.toHaveBeenCalled();
});

test("stale dictation is rejected before sending while the captured map stays valid", () => {
  expect(() => assertDictationTarget("A", "A")).not.toThrow();
  expect(() => assertDictationTarget("B", "A")).toThrow(/Map changed/);
});

test("late replies, snapshots and commands from a switched panel map are rejected", async () => {
  const sent: FromCanvas[] = [];
  const channel = new CanvasChannel((m) => sent.push(m), "on-warning", vi.fn());
  let resolveRun!: (value: { commit?: boolean }) => void;
  let resolveImage!: (value: string) => void;
  const run = vi.fn(
    (command: { action: string }) =>
      new Promise<{ commit?: boolean }>((resolve) => {
        if (command.action === "snapshot") resolve({});
        else resolveRun = resolve;
      }),
  );
  const cancelA = vi.fn();
  channel.bind({
    key: "A:root",
    context: { boardId: "A", sceneRevision: 1 },
    details: () => ({}),
    run,
    cancelCamera: cancelA,
    pause: vi.fn(),
    progress: vi.fn(),
  });
  const pending = channel.dispatch({
    type: "command",
    id: "edit-A",
    version: 1,
    boardId: "A",
    command: {
      action: "graph",
      edit: { action: "update", nodes: [], links: [], groups: [] },
    },
  });
  const cancelB = vi.fn();
  channel.bind({
    key: "B:root",
    context: { boardId: "B", sceneRevision: 1 },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: cancelB,
    pause: vi.fn(),
    progress: vi.fn(),
  });
  expect(cancelA).toHaveBeenCalled();
  resolveRun({});
  await pending;
  const lastReply = sent.at(-1) as { text?: string };
  expect(JSON.parse(lastReply.text ?? "{}")).toMatchObject({
    ok: false,
    error: expect.stringMatching(/Map changed/),
  });
  // Old-version commands from the provider are stale after the switch.
  await channel.dispatch({
    type: "command",
    id: "old-B",
    version: 1,
    boardId: "B",
    command: { action: "fit", targets: [], option: "" },
  });
  expect(JSON.parse((sent.at(-1) as { text: string }).text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/Stale action/),
  });
  // A snapshot started on A cannot deliver an image after switching to B.
  channel.bind({
    key: "A:snapshot",
    context: { boardId: "A", sceneRevision: 1 },
    details: () => ({}),
    run: () => ({
      image: () =>
        new Promise<string>((resolve) => {
          resolveImage = resolve;
        }),
    }),
    cancelCamera: cancelA,
    pause: vi.fn(),
    progress: vi.fn(),
  });
  const snap = channel.dispatch({
    type: "command",
    id: "snap-A",
    version: 3,
    boardId: "A",
    command: { action: "snapshot", targets: [], option: "" },
  });
  await vi.waitFor(() => expect(resolveImage).toBeDefined());
  channel.bind({
    key: "B:root",
    context: { boardId: "B", sceneRevision: 1 },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: cancelB,
    pause: vi.fn(),
    progress: vi.fn(),
  });
  resolveImage("iVBORw0KGgo=");
  await snap;
  const last = sent.at(-1) as { image?: string; text: string };
  expect(last.image).toBeUndefined();
  expect(JSON.parse(last.text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/View changed during snapshot/),
  });
  channel.close();
});

test("content commands execute on the fixed command board, not a later panel board", async () => {
  const sent: FromCanvas[] = [];
  const execute = vi.fn(async () => ({ boardId: "A", tasks: [] }));
  const channel = new CanvasChannel((m) => sent.push(m), "map", vi.fn(), {
    rights: "memory",
    execute,
  });
  channel.bind({
    key: "A:root",
    context: { boardId: "A", sceneRevision: 1 },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: vi.fn(),
    pause: vi.fn(),
    progress: vi.fn(),
  });
  await channel.dispatch({
    type: "command",
    id: "tasks-A",
    version: 1,
    boardId: "A",
    command: {
      action: "tasks",
      request: "req",
      edit: { action: "list" },
    },
  });
  expect(execute).toHaveBeenCalledWith(
    {
      action: "tasks",
      request: "req",
      edit: { action: "list" },
    },
    "A",
  );
  expect(JSON.parse((sent.at(-1) as { text: string }).text)).toMatchObject({
    ok: true,
    boardId: "A",
  });
  await channel.dispatch({
    type: "command",
    id: "tasks-bad",
    version: 1,
    boardId: "B",
    command: {
      action: "tasks",
      request: "req2",
      edit: { action: "list" },
    },
  });
  expect(JSON.parse((sent.at(-1) as { text: string }).text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/Stale action/),
  });
  expect(execute).toHaveBeenCalledTimes(1);
  channel.close();
});
