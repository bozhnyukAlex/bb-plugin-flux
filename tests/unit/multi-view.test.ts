import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

import { CanvasChannel } from "../../src/app/live/channel";
import { useScene } from "../../src/app/use-scene";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { recording, traceRow } from "../../src/shared/trace";
import { workspace } from "../../src/shared/work";
import { installDom } from "../dom";
import { createMap, threadSdk } from "../maps";

const hoisted = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => hoisted.rpc,
  useRealtime: () => {},
  useRealtimeConnectionState: () => "connected",
  experimental_useRpcQuery: () => ({ data: undefined }),
}));

installDom();

function setup(
  projects: Record<string, string>,
  getGate?: (threadId: string) => Promise<void>,
) {
  const workers: ReturnType<typeof makeThreadResponse>[] = [];
  let sequence = 0;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        await getGate?.(threadId);
        return makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        });
      },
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
      getPluginMetadata: async ({ threadId }: { threadId: string }) => {
        await getGate?.(threadId);
        return {};
      },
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

async function activate(
  rpc: (method: string, input: unknown) => Promise<unknown>,
  thread: string,
  panel: string,
) {
  const snapshot = (await rpc("boardState", { thread, panel })) as {
    lease: number;
  };
  return (await rpc("confirmPanel", {
    thread,
    panel,
    lease: snapshot.lease,
  })) as {
    board: string | null;
    generation: number;
    lease: number;
  };
}

async function openWithPanel(
  rpc: (method: string, input: unknown) => Promise<unknown>,
  thread: string,
  panel: string,
  board: string,
  generation: number,
) {
  const result = (await rpc("openBoard", {
    thread,
    board,
    generation,
    panel,
  })) as { id: string; selected: boolean; generation: number };
  const confirmed = await activate(rpc, thread, panel);
  return { result, confirmed };
}

function selection(state: unknown) {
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
    const panel3 = crypto.randomUUID();
    // A second thread/panel also opens the same map A.
    await rpc("openBoard", { thread: "t3", board: A.id });
    expect(await activate(rpc, "t1", panel1)).toMatchObject({ board: A.id });
    expect(await activate(rpc, "t2", panel2)).toMatchObject({ board: B.id });
    expect(await activate(rpc, "t3", panel3)).toMatchObject({ board: A.id });
    // Live panel switching changes selection and generation through real protocol.
    const toB = await openWithPanel(rpc, "t1", panel1, B.id, 1);
    expect(toB.result).toMatchObject({ id: B.id, selected: true });
    expect(toB.confirmed).toMatchObject({ board: B.id, generation: 1 });
    const backA = await openWithPanel(rpc, "t1", panel1, A.id, 2);
    expect(backA.result).toMatchObject({ id: A.id, selected: true });
    expect(backA.confirmed).toMatchObject({ board: A.id, generation: 2 });
    // The other live panel stays selected on B.
    expect(await activate(rpc, "t2", panel2)).toMatchObject({ board: B.id });
    const state1 = await rpc("boardState", { thread: "t1", panel: panel1 });
    const state2 = await rpc("boardState", { thread: "t2", panel: panel2 });
    expect(state1).toMatchObject({ board: A.id, generation: 2 });
    expect(state2).toMatchObject({ board: B.id });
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
    expect(await activate(rpc, "t1", panel1)).toMatchObject({ board: A.id });
    expect(await activate(rpc, "t2", panel2)).toMatchObject({ board: A.id });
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
    expect(await activate(rpc, "t1", panel1)).toMatchObject({ board: A.id });
    expect(await activate(rpc, "t2", panel2)).toMatchObject({ board: B.id });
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
    // The active run and its (run, B) pair keep both maps busy for Delete.
    await expect(
      rpc("deleteBoard", { thread: "owner", board: A.id }),
    ).rejects.toThrow(/Stop active tasks/);
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).rejects.toThrow(/Stop active tasks/);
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
    // The superseded run is no longer latest and cannot publish a duplicate.
    await expect(
      tool(
        "publish",
        {
          run,
          boardId: A.id,
          final: true,
          entry: {
            title: "Stale duplicate",
            body: "must not write",
            source: "synthetic",
            targets: [],
          },
        },
        workerId,
      ),
    ).rejects.toThrow(/not open|originating map|active run/);
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .materials,
    ).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("reverse responses, partial outcomes, lost replies and refusals stay separate with active panels", async () => {
  const entered = new Map<string, () => void>();
  const enteredAt = new Map<string, Promise<void>>();
  const release = new Map<string, () => void>();
  const released = new Map<string, Promise<void>>();
  for (const thread of ["t1", "t2"]) {
    enteredAt.set(
      thread,
      new Promise<void>((resolve) => entered.set(thread, resolve)),
    );
    released.set(
      thread,
      new Promise<void>((resolve) => release.set(thread, resolve)),
    );
  }
  let hold = false;
  const { h, rpc, tool } = setup(
    { t1: "p1", t2: "p1", t3: "p1", foreign: "p2" },
    async (thread) => {
      if (hold && released.has(thread)) {
        entered.get(thread)!();
        await released.get(thread);
      }
    },
  );
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    const C = await createMap(h, "t3", "C");
    const panel1 = crypto.randomUUID();
    const panel2 = crypto.randomUUID();
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("openBoard", { thread: "t2", board: B.id });
    expect(await activate(rpc, "t1", panel1)).toMatchObject({ board: A.id });
    expect(await activate(rpc, "t2", panel2)).toMatchObject({ board: B.id });
    const before = {
      p1: selection(await rpc("boardState", { thread: "t1", panel: panel1 })),
      p2: selection(await rpc("boardState", { thread: "t2", panel: panel2 })),
    };
    // Equal revisions on A and B: hold the actually called metadata lookup,
    // confirm both barriers are reached, then release responses in reverse.
    hold = true;
    const completed: string[] = [];
    const first = tool(
      "canvas",
      { action: "inspect", boardId: A.id },
      "t1",
    ).then((value) => {
      completed.push("A");
      return value;
    });
    const second = tool(
      "canvas",
      { action: "inspect", boardId: B.id },
      "t2",
    ).then((value) => {
      completed.push("B");
      return value;
    });
    await Promise.all([enteredAt.get("t1"), enteredAt.get("t2")]);
    expect(completed).toEqual([]);
    release.get("t2")!();
    const inspectedB = await second;
    expect(completed).toEqual(["B"]);
    release.get("t1")!();
    const inspectedA = await first;
    hold = false;
    expect(completed).toEqual(["B", "A"]);
    expect(inspectedA).toMatchObject({ boardId: A.id, rev: 0 });
    expect(inspectedB).toMatchObject({ boardId: B.id, rev: 0 });
    expect(
      selection(await rpc("boardState", { thread: "t1", panel: panel1 })),
    ).toEqual(before.p1);
    expect(
      selection(await rpc("boardState", { thread: "t2", panel: panel2 })),
    ).toEqual(before.p2);
    // Seed equal IDs on A, B and C, then edit A/C and leave B conflicting.
    for (const [thread, boardId] of [
      ["t1", A.id],
      ["t2", B.id],
      ["t3", C.id],
    ])
      await rpc("patch", {
        thread,
        board: boardId,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "shared",
              kind: "service",
              title: "Seed",
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      });
    await rpc("patch", {
      thread: "t2",
      board: B.id,
      edit: {
        rev: 1,
        nodes: [
          {
            id: "shared",
            kind: "service",
            title: "Manual B",
            color: "ice",
            x: 0,
            y: 0,
          },
        ],
      },
    });
    const aOk = await tool(
      "update_objects",
      {
        boardId: A.id,
        rev: 1,
        objects: [{ id: "shared", title: "A partial" }],
      },
      "t1",
    );
    const bConflict = tool(
      "update_objects",
      {
        boardId: B.id,
        rev: 1,
        objects: [{ id: "shared", title: "B stale" }],
      },
      "t2",
    );
    const cOk = await tool(
      "update_objects",
      {
        boardId: C.id,
        rev: 1,
        objects: [{ id: "shared", title: "C partial" }],
      },
      "t3",
    );
    await expect(bConflict).rejects.toThrow(/changed|Conflict/);
    expect(aOk).toMatchObject({ boardId: A.id, rev: 2 });
    expect(cOk).toMatchObject({ boardId: C.id, rev: 2 });
    const sceneB = board.parse(
      await rpc("read", { thread: "t2", board: B.id }),
    );
    expect(sceneB.rev).toBe(2);
    expect(sceneB.nodes[0]).toMatchObject({ title: "Manual B" });
    // A reply lost at the working client boundary after commit is verified by
    // the real client's own re-read by boardId, without resending the edit.
    let patches = 0;
    hoisted.rpc.call = vi.fn(async (method: string, input: unknown) => {
      if (method === "patch" && (input as { board?: string }).board === A.id) {
        // Count every attempt before the server sees it so a replay cannot hide
        // behind a duplicate-ID conflict response.
        patches++;
        const value = await rpc(method, input);
        if (patches === 1) throw Error("Network reply lost");
        return value;
      }
      return rpc(method, input);
    });
    let hook: ReturnType<typeof useScene> | undefined;
    const report = () => {};
    function Client() {
      const svg = useRef<null>(null);
      hook = useScene({
        threadId: "t1",
        board: A.id,
        panel: panel1,
        generation: 0,
        visible: true,
        svg: svg as never,
        report,
      });
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(createElement(Client));
    });
    await vi.waitFor(() => expect(hook?.scene?.rev).toBe(2));
    const lostPatch = {
      rev: 2,
      nodes: [
        {
          id: "after-loss",
          kind: "service" as const,
          title: "After loss",
          color: "mint" as const,
          x: 50,
          y: 50,
        },
      ],
    };
    let recovered: unknown;
    await act(async () => {
      recovered = await hook!.send(lostPatch);
    });
    expect(patches).toBe(1);
    expect(
      hoisted.rpc.call.mock.calls.filter(
        ([method, input]) =>
          method === "patch" && (input as { board?: string }).board === A.id,
      ),
    ).toHaveLength(1);
    expect(recovered).toMatchObject({ boardId: A.id, rev: 3 });
    const reread = board.parse(
      await rpc("read", { thread: "t1", board: A.id }),
    );
    expect(reread.rev).toBe(3);
    expect(reread.nodes.find((n) => n.id === "after-loss")).toBeTruthy();
    expect(
      (await rpc("changes", { thread: "t1", board: A.id })) as unknown[],
    ).toHaveLength(3);
    await act(async () => {
      root.unmount();
    });
    // Refusals leave active panel selection and scene versions unchanged.
    await expect(tool("canvas", { action: "inspect" }, "t1")).rejects.toThrow(
      /boardId|target map|Choose or create/i,
    );
    await expect(
      tool("canvas", { action: "inspect", boardId: A.id }, "foreign", "p2"),
    ).rejects.toThrow(/unavailable/);
    await rpc("deleteBoard", { thread: "t1", board: C.id });
    await expect(
      tool("canvas", { action: "inspect", boardId: C.id }, "t1"),
    ).rejects.toThrow(/unavailable/);
    const pin = (state: unknown) => {
      const value = state as {
        board: string | null;
        generation: number;
        lease: number;
      };
      return {
        board: value.board,
        generation: value.generation,
        lease: value.lease,
      };
    };
    expect(
      pin(await rpc("boardState", { thread: "t1", panel: panel1 })),
    ).toEqual(pin(before.p1));
    expect(
      pin(await rpc("boardState", { thread: "t2", panel: panel2 })),
    ).toEqual(pin(before.p2));
  } finally {
    await h.lifecycle.dispose();
  }
});

test("parallel panels keep late callbacks and addressed edits on their own map view", async () => {
  const { h, rpc } = setup({ t1: "p1", t2: "p1" });
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    await rpc("openBoard", { thread: "t1", board: A.id });
    await rpc("openBoard", { thread: "t2", board: B.id });
    const sentA: object[] = [];
    const sentB: object[] = [];
    const executed: string[] = [];
    const work = (thread: string) => ({
      rights: "memory" as const,
      execute: async (
        command: {
          action: string;
          request?: string;
          edit?: unknown;
        },
        boardId: string,
      ) => {
        executed.push(thread + ":" + boardId);
        if (command.action === "memory")
          return rpc("memory", {
            thread,
            board: boardId,
            command: command.edit,
          }) as Promise<object>;
        return rpc("tasks", {
          thread,
          board: boardId,
          request: command.request,
          command: command.edit,
        }) as Promise<object>;
      },
    });
    const channelA = new CanvasChannel(
      (m) => sentA.push(m),
      "map",
      vi.fn(),
      work("t1"),
    );
    const channelB = new CanvasChannel(
      (m) => sentB.push(m),
      "map",
      vi.fn(),
      work("t2"),
    );
    const view = (boardId: string, key: string) => ({
      key,
      context: { boardId, selected: null },
      details: () => ({}),
      run: () => ({}),
      cancelCamera: vi.fn(),
      pause: vi.fn(),
      progress: vi.fn(),
    });
    channelA.bind(view(A.id, "A:root"));
    channelB.bind(view(B.id, "B:root"));
    const beforeA = sentA.length;
    const beforeB = sentB.length;
    await channelA.dispatch({
      type: "command",
      id: "tasks-A",
      version: 1,
      boardId: A.id,
      command: { action: "tasks", request: "r1", edit: { action: "list" } },
    });
    await channelB.dispatch({
      type: "command",
      id: "tasks-B",
      version: 1,
      boardId: B.id,
      command: { action: "tasks", request: "r2", edit: { action: "list" } },
    });
    expect(executed).toEqual(["t1:" + A.id, "t2:" + B.id]);
    const replies = (messages: object[]) =>
      messages.map((m) => JSON.parse((m as { text: string }).text) as object);
    expect(replies(sentA.slice(beforeA))).toContainEqual(
      expect.objectContaining({ ok: true, boardId: A.id }),
    );
    expect(JSON.stringify(sentA.slice(beforeA))).not.toContain(B.id);
    expect(replies(sentB.slice(beforeB))).toContainEqual(
      expect.objectContaining({ ok: true, boardId: B.id }),
    );
    expect(JSON.stringify(sentB.slice(beforeB))).not.toContain(A.id);
    // A stale command on B after switching B to C is rejected before execution.
    channelB.bind(view("C", "C:root"));
    const beforeB2 = sentB.length;
    await channelB.dispatch({
      type: "command",
      id: "old-B",
      version: 1,
      boardId: B.id,
      command: { action: "fit", targets: [], option: "" },
    });
    expect(JSON.parse((sentB.at(-1) as { text: string }).text)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Stale/),
    });
    expect(sentB.length).toBeGreaterThan(beforeB2);
    expect(executed).toHaveLength(2);
    // An addressed work command still uses its explicit board on A only.
    await channelA.dispatch({
      type: "command",
      id: "tasks-A2",
      version: 1,
      boardId: A.id,
      command: { action: "tasks", request: "r3", edit: { action: "list" } },
    });
    expect(executed.at(-1)).toBe("t1:" + A.id);
    // Panel A keeps its view and can still run addressed commands on A.
    await channelA.dispatch({
      type: "command",
      id: "fit-A",
      version: 1,
      boardId: A.id,
      command: { action: "fit", targets: [], option: "" },
    });
    expect(JSON.parse((sentA.at(-1) as { text: string }).text)).toMatchObject({
      ok: true,
    });
    channelA.close();
    channelB.close();
  } finally {
    await h.lifecycle.dispose();
  }
});
