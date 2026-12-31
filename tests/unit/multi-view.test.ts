import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { recording, traceRow } from "../../src/shared/trace";
import { workspace } from "../../src/shared/work";
import { createMap, threadSdk } from "../maps";

function setup(projects: Record<string, string>) {
  const workers: ReturnType<typeof makeThreadResponse>[] = [];
  let sequence = 0;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        }),
      list: async (
        args: {
          threadIds?: string[];
          parentThreadId?: string;
        } = {},
      ) => {
        if (args.threadIds)
          return args.threadIds.map((id) =>
            makeThreadResponse({
              id,
              projectId: projects[id] ?? "p1",
            }),
          );
        if (args.parentThreadId)
          return workers.filter(
            (w) => w.parentThreadId === args.parentThreadId,
          );
        return Object.entries(projects).map(([id, projectId]) =>
          makeThreadResponse({ id, projectId }),
        );
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const thread = makeThreadResponse({
          id: "worker" + sequence++,
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        workers.push(thread);
        return thread;
      },
      getPluginMetadata: async () => ({}),
      send: async () => ({
        ok: true,
        delivery: "sent" as const,
        messageSequence: 1,
      }),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  const tool = async (
    name: string,
    args: Record<string, unknown>,
    threadId = "t1",
    projectId = "p1",
  ) =>
    JSON.parse(
      String(
        await h.behavior.callAgentTool("flux_" + name, args, {
          threadId,
          projectId,
        }),
      ),
    );
  return { ...host, h, rpc, tool, workers };
}

test("two panels on one map share edits and place while keeping independent bindings and archive lists", async () => {
  const { h, rpc, tool, bb } = setup({
    t1: "p1",
    t2: "p1",
    t3: "p1",
    other: "p2",
  });
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    const C = await createMap(h, "t3", "C");
    bb.storage
      .database()
      .prepare("UPDATE boards SET archived=1 WHERE id=?")
      .run(C.id);
    const panel1 = crypto.randomUUID();
    const panel2 = crypto.randomUUID();
    await rpc("openBoard", {
      thread: "t1",
      board: A.id,
      generation: 1,
      panel: panel1,
    });
    await rpc("openBoard", {
      thread: "t2",
      board: B.id,
      generation: 1,
      panel: panel2,
    });
    // A second thread/panel also opens the same map A.
    await rpc("openBoard", { thread: "t3", board: A.id });
    const state1 = await rpc("boardState", { thread: "t1", panel: panel1 });
    const state2 = await rpc("boardState", { thread: "t2", panel: panel2 });
    expect(state1).toMatchObject({ board: A.id });
    expect(state2).toMatchObject({ board: B.id });
    expect(
      (
        state1 as {
          boards: { id: string; archived: boolean; selected: boolean }[];
        }
      ).boards.find((b) => b.id === C.id),
    ).toMatchObject({ archived: true, selected: false });
    // An edit on A is visible from both panels of that map and leaves B/selection.
    const edited = board.parse(
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "api",
              kind: "service",
              title: "API",
              color: "ice",
              x: 300,
              y: 100,
            },
            {
              id: "router",
              kind: "service",
              title: "Router",
              color: "mint",
              x: 10,
              y: 20,
              parent: "api",
            },
          ],
        },
      }),
    );
    expect(edited.rev).toBe(1);
    expect(
      board.parse(await rpc("read", { thread: "t3", board: A.id })).rev,
    ).toBe(1);
    expect(
      board.parse(await rpc("read", { thread: "t2", board: B.id })).rev,
    ).toBe(0);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(await rpc("boardFor", "t3")).toBe(A.id);
    expect(await rpc("boardFor", "t2")).toBe(B.id);
    // The last explicit human movement on the shared map defines the next open.
    await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: ["api"], view: { x: 10, y: 20, k: 1.5 }, at: 100 },
    });
    await rpc("savePlace", {
      thread: "t3",
      board: A.id,
      place: { path: [], view: { x: 0, y: 0, k: 1 }, at: 200 },
    });
    const stale = await rpc("savePlace", {
      thread: "t1",
      board: A.id,
      place: { path: ["api"], view: { x: 99, y: 99, k: 2 }, at: 150 },
    });
    expect(stale).toMatchObject({ path: [], at: 200 });
    expect(await rpc("place", { thread: "t2", board: A.id })).toMatchObject({
      boardId: A.id,
      path: [],
      at: 200,
    });
    // Selective undo from the second thread updates both panels, not the name.
    await rpc("renameBoard", { thread: "t1", board: A.id, name: "Auth" });
    const undone = board.parse(
      await rpc("history", {
        thread: "t3",
        board: A.id,
        edit: { rev: 1, direction: "undo", target: 1 },
      }),
    );
    expect(undone.rev).toBe(2);
    expect(undone.nodes).toEqual([]);
    expect(await rpc("boards", "t1")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: A.id, name: "Auth", archived: false }),
      ]),
    );
    expect(
      (await rpc("changes", { thread: "t1", board: A.id })) as {
        rev: number;
        actor: string;
      }[],
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rev: 1, actor: "bb:t1" }),
        expect.objectContaining({ rev: 2, actor: "bb:t3" }),
      ]),
    );
    // Listing all maps includes the archived map without changing focus.
    const all = await tool("canvas", { action: "list" }, "t1");
    expect(all.boards.map((b: { id: string }) => b.id)).toEqual(
      expect.arrayContaining([A.id, B.id, C.id]),
    );
    expect(all.boards.find((b: { id: string }) => b.id === C.id)).toMatchObject(
      { archived: true },
    );
    expect(all.boards.find((b: { id: string }) => b.id === A.id)).toMatchObject(
      { selected: true },
    );
    // Work on the archived map keeps it archived and does not switch t1.
    await rpc("patch", {
      thread: "t1",
      board: C.id,
      edit: {
        rev: 0,
        nodes: [
          {
            id: "archived-node",
            kind: "service",
            title: "Archived node",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(
      ((await rpc("boards", "t1")) as { id: string; archived: boolean }[]).find(
        (b) => b.id === C.id,
      ),
    ).toMatchObject({ archived: true });
    expect(
      (
        (await rpc("boardState", {
          thread: "t1",
          panel: panel1,
        })) as { board: string | null }
      ).board,
    ).toBe(A.id);
    expect(
      (
        (await rpc("boardState", {
          thread: "t2",
          panel: panel2,
        })) as { board: string | null }
      ).board,
    ).toBe(B.id);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("two visible panels on one map share sessions but keep recording writer, tickets and stale replies apart", async () => {
  const { h, rpc } = setup({ t1: "p1", t2: "p1" });
  try {
    const A = await createMap(h, "t1", "A");
    await rpc("openBoard", { thread: "t2", board: A.id });
    const panel1 = crypto.randomUUID();
    const panel2 = crypto.randomUUID();
    const rec = recording.parse(
      await rpc("startTrace", {
        thread: "t1",
        board: A.id,
        panel: panel1,
      }),
    );
    const png = "iVBORw0KGgo=";
    await rpc("record", {
      thread: "t1",
      ...rec,
      name: "frame",
      order: 1,
      at: 1,
      data: {},
      level: "info",
      png,
    });
    // Another linked panel can read the map's session and PNG.
    expect(await rpc("sessions", { thread: "t2", board: A.id })).toMatchObject([
      { id: rec.session, ended: null },
    ]);
    expect(
      await rpc("traceImage", {
        thread: "t2",
        board: A.id,
        session: rec.session,
        seq: 2,
      }),
    ).toBe(png);
    // A neighbouring panel cannot write into this panel's recording or stop it.
    await rpc("record", {
      thread: "t2",
      ...rec,
      panel: panel2,
      name: "frame",
      order: 2,
      at: 2,
      data: {},
      level: "info",
      png,
    });
    const rows = traceRow
      .array()
      .parse(
        await rpc("trace", { thread: "t2", board: A.id, session: rec.session }),
      );
    expect(rows.map((r) => r.name)).toEqual(["map.initial", "panel.frame"]);
    await expect(
      rpc("stopTrace", {
        thread: "t2",
        board: A.id,
        session: rec.session,
        panel: panel2,
      }),
    ).rejects.toThrow(/another panel/);
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: rec.session,
      panel: panel1,
    });
    // Two visible panels on the same map have separate snapshot queues.
    const hide1 = h.behavior.experimental_watchRpc("captureQueue", {
      input: { thread: "t1", board: A.id, panel: panel1, generation: 0 },
    });
    const hide2 = h.behavior.experimental_watchRpc("captureQueue", {
      input: { thread: "t2", board: A.id, panel: panel2, generation: 0 },
    });
    const pending = h.behavior.runCli(["snapshot"], { threadId: "t1" });
    let ticket: string[] = [];
    await vi.waitFor(async () => {
      ticket = (await rpc("captureQueue", {
        thread: "t1",
        board: A.id,
        panel: panel1,
        generation: 0,
      })) as string[];
      expect(ticket).toHaveLength(1);
    });
    expect(
      await rpc("captureQueue", {
        thread: "t2",
        board: A.id,
        panel: panel2,
        generation: 0,
      }),
    ).toEqual([]);
    // The neighbour cannot answer the ticket.
    await rpc("frame", {
      thread: "t2",
      board: A.id,
      panel: panel2,
      generation: 0,
      ticket: ticket[0],
      png,
    });
    expect(
      await rpc("captureQueue", {
        thread: "t1",
        board: A.id,
        panel: panel1,
        generation: 0,
      }),
    ).toEqual(ticket);
    await rpc("frame", {
      thread: "t1",
      board: A.id,
      panel: panel1,
      generation: 0,
      ticket: ticket[0],
      png,
    });
    expect(await pending).toMatchObject({ exitCode: 0, stdout: png });
    hide1();
    hide2();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("worker access with two panels open leaves both bindings and focus untouched and never leaks B IDs into A", async () => {
  const { h, rpc, tool, workers, bb } = setup({
    owner: "p1",
    other: "p1",
    t1: "p1",
    t2: "p1",
  });
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "other", "B");
    const C = await createMap(h, "t1", "C");
    bb.storage
      .database()
      .prepare("UPDATE boards SET archived=1 WHERE id=?")
      .run(C.id);
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("openBoard", { thread: "t2", board: B.id });
    const panel1 = crypto.randomUUID();
    const panel2 = crypto.randomUUID();
    await rpc("openBoard", {
      thread: "t1",
      board: A.id,
      generation: 2,
      panel: panel1,
    });
    await rpc("openBoard", {
      thread: "t2",
      board: B.id,
      generation: 2,
      panel: panel2,
    });
    const before1 = await rpc("boardState", { thread: "t1", panel: panel1 });
    const before2 = await rpc("boardState", { thread: "t2", panel: panel2 });
    const { run } = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: "worker-multi",
      command: { action: "start", prompt: "Work", targets: [] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === run && t.bound)).toBe(true);
    });
    const workerId = workers[0].id;
    const derived = (name: string, args: object) =>
      tool(name, { run, ...args }, workerId);
    // The worker sees all maps including the archived one; its list does not select.
    const listed = await derived("canvas", { action: "list" });
    expect(listed.boards.map((b: { id: string }) => b.id)).toEqual(
      expect.arrayContaining([A.id, B.id, C.id]),
    );
    expect(
      listed.boards.find((b: { id: string }) => b.id === C.id),
    ).toMatchObject({ archived: true });
    // Worker reads and edits B by request while both panels stay where they are.
    const inspectedB = await derived("canvas", {
      action: "inspect",
      boardId: B.id,
    });
    expect(inspectedB).toMatchObject({ boardId: B.id, rev: 0 });
    const editB = await derived("edit_graph", {
      boardId: B.id,
      rev: 0,
      nodes: [
        {
          id: "same",
          template: "service",
          title: "B only",
          placement: { x: 0, y: 0 },
        },
      ],
    });
    expect(editB).toMatchObject({ boardId: B.id, rev: 1 });
    const publishB = await tool(
      "publish",
      {
        run,
        boardId: B.id,
        final: false,
        entry: {
          title: "B material",
          body: "on B",
          source: "synthetic",
          targets: editB.ids,
        },
      },
      workerId,
    );
    expect(publishB).toMatchObject({ boardId: B.id, final: false });
    await expect(
      tool(
        "publish",
        {
          run,
          boardId: B.id,
          final: true,
          entry: {
            title: "Bad final",
            body: "wrong map",
            source: "synthetic",
            targets: [],
          },
        },
        workerId,
      ),
    ).rejects.toThrow(/originating map/);
    const aWorkspace = workspace.parse(
      await rpc("workspace", { thread: "owner", board: A.id }),
    );
    expect(aWorkspace.tasks[0].targets).not.toEqual(
      expect.arrayContaining(editB.ids),
    );
    expect(aWorkspace.materials).toEqual([]);
    // Native/CLI edits to A and B with the same ID and rev remain isolated.
    const editA = await derived("edit_graph", {
      boardId: A.id,
      rev: 0,
      nodes: [
        {
          id: "same",
          template: "service",
          title: "A only",
          placement: { x: 0, y: 0 },
        },
      ],
    });
    expect(editA).toMatchObject({ boardId: A.id, rev: 1 });
    const cli = await h.behavior.runCli(
      ["patch", A.id, '{"rev":1,"title":"CLI A while B open"}'],
      { threadId: "t1" },
    );
    expect(cli).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(cli.stdout!)).toMatchObject({ boardId: A.id, rev: 2 });
    expect(
      board.parse(await rpc("read", { thread: "owner", board: B.id })).rev,
    ).toBe(1);
    const after1 = await rpc("boardState", { thread: "t1", panel: panel1 });
    const after2 = await rpc("boardState", { thread: "t2", panel: panel2 });
    const selection = (state: unknown) => {
      const value = state as {
        board: string | null;
        generation: number;
        lease: number;
        boards: { id: string; selected: boolean; archived: boolean }[];
      };
      return {
        board: value.board,
        generation: value.generation,
        lease: value.lease,
        boards: value.boards.map((b) => ({
          id: b.id,
          selected: b.selected,
          archived: b.archived,
        })),
      };
    };
    expect(selection(after1)).toEqual(selection(before1));
    expect(selection(after2)).toEqual(selection(before2));
    // Complete the run and verify a follow-up creates a new run without moving panels.
    const finalA = await tool(
      "publish",
      {
        run,
        boardId: A.id,
        final: true,
        entry: {
          title: "Final A",
          body: "done",
          source: "synthetic",
          targets: editA.ids,
        },
      },
      workerId,
    );
    expect(finalA).toMatchObject({ boardId: A.id, final: true });
    const follow = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: "follow-up",
      command: { action: "send_message", run, prompt: "Continue", targets: [] },
    })) as { run: string; state: string };
    expect(follow.run).not.toBe(run);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(await rpc("boardFor", "t2")).toBe(B.id);
    expect(
      (
        (await rpc("boardState", {
          thread: "t1",
          panel: panel1,
        })) as { board: string | null }
      ).board,
    ).toBe(A.id);
    expect(
      (
        (await rpc("boardState", {
          thread: "t2",
          panel: panel2,
        })) as { board: string | null }
      ).board,
    ).toBe(B.id);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("parallel panels keep late callbacks and addressed edits on their own map view", async () => {
  const sentA: object[] = [];
  const sentB: object[] = [];
  const channelA = new CanvasChannel((m) => sentA.push(m), "map", vi.fn(), {
    rights: "memory",
    execute: vi.fn(async (_c, boardId) => ({ boardId })),
  });
  const channelB = new CanvasChannel((m) => sentB.push(m), "map", vi.fn(), {
    rights: "memory",
    execute: vi.fn(async (_c, boardId) => ({ boardId })),
  });
  const view = (boardId: string, key: string) => ({
    key,
    context: { boardId, selected: null },
    details: () => ({}),
    run: () => ({}),
    cancelCamera: vi.fn(),
    pause: vi.fn(),
    progress: vi.fn(),
  });
  channelA.bind(view("A", "A:root"));
  channelB.bind(view("B", "B:root"));
  const beforeA = sentA.length;
  const beforeB = sentB.length;
  await channelA.dispatch({
    type: "command",
    id: "tasks-A",
    version: 1,
    boardId: "A",
    command: { action: "tasks", request: "r1", edit: { action: "list" } },
  });
  await channelB.dispatch({
    type: "command",
    id: "tasks-B",
    version: 1,
    boardId: "B",
    command: { action: "tasks", request: "r2", edit: { action: "list" } },
  });
  const replies = (messages: object[]) =>
    messages.map((m) => JSON.parse((m as { text: string }).text) as object);
  expect(replies(sentA.slice(beforeA))).toContainEqual(
    expect.objectContaining({ ok: true, boardId: "A" }),
  );
  expect(JSON.stringify(sentA.slice(beforeA))).not.toContain('B"');
  expect(replies(sentB.slice(beforeB))).toContainEqual(
    expect.objectContaining({ ok: true, boardId: "B" }),
  );
  expect(JSON.stringify(sentB.slice(beforeB))).not.toContain('A"');
  // A stale command on B after switching B to C is rejected on B only.
  channelB.bind(view("C", "C:root"));
  const beforeB2 = sentB.length;
  await channelB.dispatch({
    type: "command",
    id: "old-B",
    version: 1,
    boardId: "B",
    command: { action: "fit", targets: [], option: "" },
  });
  expect(JSON.parse((sentB.at(-1) as { text: string }).text)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/Stale/),
  });
  expect(sentB.length).toBeGreaterThan(beforeB2);
  // Panel A keeps its view and can still run addressed commands on A.
  await channelA.dispatch({
    type: "command",
    id: "fit-A",
    version: 1,
    boardId: "A",
    command: { action: "fit", targets: [], option: "" },
  });
  expect(JSON.parse((sentA.at(-1) as { text: string }).text)).toMatchObject({
    ok: true,
  });
  channelA.close();
  channelB.close();
});
