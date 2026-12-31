import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { createMap, threadSdk } from "../maps";

function setup(projects: Record<string, string>, spawnError = false) {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  let spawns = 0;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        }),
      list: async (args: {
        threadIds?: string[];
        parentThreadId?: string;
        includeHidden?: boolean;
      }) => {
        if (args.threadIds)
          return args.threadIds.map((id) =>
            makeThreadResponse({
              id,
              projectId: projects[id] ?? "p1",
            }),
          );
        if (args.parentThreadId) return children;
        return Object.entries(projects)
          .filter(
            ([, p]) => p === (projects[args.parentThreadId ?? ""] ?? "p1"),
          )
          .map(([id, projectId]) => makeThreadResponse({ id, projectId }));
      },
      spawn: async (args: { parentThreadId?: string }) => {
        spawns++;
        if (spawnError) throw Error("Connection lost");
        const child = makeThreadResponse({
          id: "worker" + children.length,
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push(child);
        return child;
      },
      getPluginMetadata: async () => ({}),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  return {
    ...host,
    spawns: () => spawns,
    children,
  };
}

test("maps are independent project entities with New/Open/Rename, autosave and metadata isolation", async () => {
  const projects = {
    t1: "p1",
    t2: "p1",
    t3: "p1",
    other: "p2",
  };
  const { bb, harness: h } = setup(projects);
  const rpc = h.behavior.callRpc;
  try {
    expect(await rpc("boards", "t1")).toEqual([]);
    expect(await rpc("boardFor", "t1")).toBeNull();
    // A new thread without selection cannot inspect map content.
    await expect(
      h.behavior.callAgentTool(
        "flux_canvas",
        { action: "inspect" },
        { threadId: "t2", projectId: "p1" },
      ),
    ).rejects.toThrow(/Choose or create a map/);
    const listEmpty = JSON.parse(
      String(
        await h.behavior.callAgentTool(
          "flux_canvas",
          { action: "list" },
          { threadId: "t2", projectId: "p1" },
        ),
      ),
    );
    expect(listEmpty.boards).toEqual([]);

    const first = await createMap(h, "t1");
    expect(first).toMatchObject({
      name: "Untitled map",
      archived: false,
      selected: true,
    });
    expect(first.id).not.toBe("t1");
    expect(await rpc("boardFor", "t1")).toBe(first.id);
    expect(await rpc("boardFor", "t2")).toBeNull();

    // Explicit board access works for an ordinary same-project thread, but the
    // selected map stays with its own thread.
    const saved = board.parse(
      await rpc("patch", {
        thread: "t2",
        board: first.id,
        edit: {
          rev: 0,
          nodes: [
            { id: "n1", kind: "service", x: 0, y: 0, title: "A", color: "ice" },
          ],
        },
      }),
    );
    expect(saved.rev).toBe(1);
    expect(await rpc("boardFor", "t2")).toBeNull();
    const listedT1 = (await rpc("boards", "t1")) as {
      id: string;
      selected: boolean;
    }[];
    expect(listedT1).toEqual([
      expect.objectContaining({ id: first.id, selected: true }),
    ]);

    // Rename is map metadata and does not add scene history or change rev.
    await rpc("renameBoard", {
      thread: "t1",
      board: first.id,
      name: "Authorization",
    });
    expect(
      board.parse(await rpc("read", { thread: "t1", board: first.id })),
    ).toMatchObject({ rev: 1, boardId: first.id });
    expect(
      (await rpc("changes", { thread: "t1", board: first.id })) as unknown[],
    ).toHaveLength(1);

    const second = await createMap(h, "t2", "Second");
    expect(second.selected).toBe(true);
    expect(await rpc("boardFor", "t2")).toBe(second.id);
    expect(await rpc("boardFor", "t1")).toBe(first.id);

    // List metadata includes IDs, names, archives and the duplicate-name flag.
    const third = await createMap(h, "t3", "Second");
    const db = bb.storage.database();
    db.prepare("UPDATE boards SET archived=1 WHERE id=?").run(first.id);
    const listed = (await rpc("boards", "t1")) as {
      id: string;
      name: string;
      archived: boolean;
      selected: boolean;
    }[];
    expect(listed).toHaveLength(3);
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: first.id,
          name: "Authorization",
          archived: true,
          selected: true,
        }),
        expect.objectContaining({
          id: second.id,
          name: "Second",
          archived: false,
          selected: false,
        }),
        expect.objectContaining({
          id: third.id,
          name: "Second",
          archived: false,
          selected: false,
        }),
      ]),
    );
    // Opening an archived map does not restore it or lose its content.
    await rpc("openBoard", { thread: "t3", board: first.id });
    expect(await rpc("boardFor", "t3")).toBe(first.id);
    const reopened = (await rpc("boards", "t3")) as {
      id: string;
      archived: boolean;
      selected: boolean;
    }[];
    expect(reopened.find((b) => b.id === first.id)).toMatchObject({
      archived: true,
      selected: true,
    });
    const edited = board.parse(
      await rpc("patch", {
        thread: "t3",
        board: first.id,
        edit: { rev: 1, title: "Archived but editable" },
      }),
    );
    expect(edited.rev).toBe(2);

    // Native edit requires an explicit boardId; list/read from the agent use it.
    await expect(
      h.behavior.callAgentTool(
        "flux_edit_graph",
        { rev: 2, nodes: [{ id: "x", template: "service" }] },
        { threadId: "t1", projectId: "p1" },
      ),
    ).rejects.toThrow(/boardId|target map/i);
    const inspected = JSON.parse(
      String(
        await h.behavior.callAgentTool(
          "flux_canvas",
          { action: "inspect", boardId: first.id },
          { threadId: "t2", projectId: "p1" },
        ),
      ),
    );
    expect(inspected).toMatchObject({
      boardId: first.id,
      rev: 2,
    });
    expect(
      board.parse(await rpc("read", { thread: "t2", board: first.id })),
    ).toMatchObject({ title: "Archived but editable" });
    const listAgent = JSON.parse(
      String(
        await h.behavior.callAgentTool(
          "flux_canvas",
          { action: "list" },
          { threadId: "t2", projectId: "p1" },
        ),
      ),
    );
    expect(listAgent.boards).toHaveLength(3);
    expect(
      listAgent.boards.find((b: { id: string }) => b.id === second.id),
    ).toMatchObject({ selected: true });

    // Another project sees neither the list nor explicit content.
    expect(await rpc("boards", "other")).toEqual([]);
    await expect(
      rpc("read", { thread: "other", board: first.id }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      rpc("openBoard", { thread: "other", board: first.id }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      h.behavior.callAgentTool(
        "flux_canvas",
        { action: "inspect", boardId: first.id },
        { threadId: "other", projectId: "p2" },
      ),
    ).rejects.toThrow(/unavailable/);
    const other = await createMap(h, "other");
    expect(await rpc("boards", "other")).toEqual([
      expect.objectContaining({ id: other.id, selected: true }),
    ]);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("equal local IDs and revisions on two maps stay isolated; A→B→A writes A and conflicts reconcile", async () => {
  const projects = { a: "p1", b: "p1", c: "p1" };
  const { harness: h } = setup(projects);
  const rpc = h.behavior.callRpc;
  const tool = async (
    name: string,
    args: object,
    threadId = "a",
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
  try {
    const A = await createMap(h, "a", "A");
    const B = await createMap(h, "b", "B");
    await rpc("openBoard", { thread: "a", board: A.id });
    const inspectA = await tool("canvas", {
      action: "inspect",
      boardId: A.id,
    });
    const inspectB = await tool("canvas", {
      action: "inspect",
      boardId: B.id,
    });
    expect(inspectA.rev).toBe(0);
    expect(inspectB.rev).toBe(0);
    await tool("edit_graph", {
      boardId: A.id,
      rev: 0,
      nodes: [{ id: "shared", template: "service", title: "A node" }],
    });
    await tool("edit_graph", {
      boardId: B.id,
      rev: 0,
      nodes: [{ id: "shared", template: "service", title: "B node" }],
    });
    expect(
      board.parse(await rpc("read", { thread: "a", board: A.id })).nodes[0],
    ).toMatchObject({ title: "A node" });
    expect(
      board.parse(await rpc("read", { thread: "b", board: B.id })).nodes[0],
    ).toMatchObject({ title: "B node" });
    // The UI switch on another thread does not redirect edits addressed to A.
    await rpc("openBoard", { thread: "a", board: B.id });
    expect(await rpc("boardFor", "a")).toBe(B.id);
    const afterSwitch = await tool("edit_graph", {
      boardId: A.id,
      rev: 1,
      nodes: [{ id: "second", template: "service", title: "A second" }],
    });
    expect(afterSwitch).toMatchObject({ boardId: A.id, rev: 2 });
    expect(
      board.parse(await rpc("read", { thread: "a", board: B.id })).rev,
    ).toBe(1);
    expect(
      board.parse(await rpc("read", { thread: "a", board: A.id })).rev,
    ).toBe(2);
    // Switching back A→B→A and the CLI edit still address A explicitly.
    await rpc("openBoard", { thread: "a", board: A.id });
    expect(await rpc("boardFor", "a")).toBe(A.id);
    const cli = await h.behavior.runCli(
      ["patch", A.id, '{"rev":2,"title":"CLI A"}'],
      { threadId: "a" },
    );
    expect(cli).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(cli.stdout!)).toMatchObject({ boardId: A.id, rev: 3 });
    expect(
      board.parse(await rpc("read", { thread: "a", board: B.id })).rev,
    ).toBe(1);
    // A base revision conflict reconciles compatible changes on the right map.
    await rpc("patch", {
      thread: "a",
      board: A.id,
      edit: {
        rev: 3,
        nodes: [
          {
            id: "manual",
            kind: "service",
            x: 10,
            y: 10,
            title: "M",
            color: "ice",
          },
        ],
      },
    });
    const reconciled = await tool("edit_graph", {
      boardId: A.id,
      rev: 3,
      nodes: [{ id: "late", template: "service", title: "Late" }],
    });
    expect(reconciled.rev).toBe(5);
    const sceneA = board.parse(await rpc("read", { thread: "a", board: A.id }));
    expect(sceneA.nodes.map((n) => n.title)).toEqual(
      expect.arrayContaining(["A node", "A second", "M", "Late"]),
    );
    await expect(
      tool("canvas", { action: "inspect", boardId: "missing" }),
    ).rejects.toThrow(/unavailable/);
    // Partial outcomes A success, B conflict, C success stay separate per map.
    const C = await createMap(h, "c", "C");
    await tool("edit_graph", {
      boardId: C.id,
      rev: 0,
      nodes: [{ id: "shared", template: "service", title: "C node" }],
    });
    const bId = board.parse(await rpc("read", { thread: "b", board: B.id }))
      .nodes[0].id;
    await tool("update_objects", {
      boardId: B.id,
      rev: 1,
      objects: [{ id: bId, title: "B manual" }],
    });
    const beforeA = board.parse(
      await rpc("read", { thread: "a", board: A.id }),
    );
    const sceneC = board.parse(await rpc("read", { thread: "c", board: C.id }));
    const cId = sceneC.nodes[0].id;
    const aOk = await tool("update_objects", {
      boardId: A.id,
      rev: beforeA.rev,
      objects: [{ id: "manual", title: "A partial" }],
    });
    expect(aOk).toMatchObject({ boardId: A.id, rev: beforeA.rev + 1 });
    await expect(
      tool("update_objects", {
        boardId: B.id,
        rev: 1,
        objects: [{ id: bId, title: "B stale" }],
      }),
    ).rejects.toThrow(/changed|Conflict/);
    const cOk = await tool("update_objects", {
      boardId: C.id,
      rev: sceneC.rev,
      objects: [{ id: cId, title: "C partial" }],
    });
    expect(cOk).toMatchObject({ boardId: C.id, rev: sceneC.rev + 1 });
    expect(
      board.parse(await rpc("read", { thread: "b", board: B.id })).nodes[0],
    ).toMatchObject({ title: "B manual" });
    expect(
      board.parse(await rpc("read", { thread: "a", board: A.id })).nodes,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "manual", title: "A partial" }),
      ]),
    );
    expect(
      board.parse(await rpc("read", { thread: "c", board: C.id })).nodes[0],
    ).toMatchObject({ title: "C partial" });
    // After Delete, reads and edits are refused without guessing another map.
    await rpc("deleteBoard", { thread: "c", board: B.id });
    await expect(rpc("read", { thread: "b", board: B.id })).rejects.toThrow(
      /unavailable/,
    );
    await expect(
      tool("edit_graph", {
        boardId: B.id,
        rev: 1,
        nodes: [{ id: "x", template: "service" }],
      }),
    ).rejects.toThrow(/unavailable/);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("manual board selection keeps the latest generation when replies arrive out of order", async () => {
  const projects = { t1: "p1" };
  const { harness: h } = setup(projects);
  const rpc = h.behavior.callRpc;
  try {
    await createMap(h, "t1", "A");
    const B = await createMap(h, "t1", "B");
    const C = await createMap(h, "t1", "C");
    const selectedC = await rpc("openBoard", {
      thread: "t1",
      board: C.id,
      generation: 2,
    });
    expect(selectedC).toMatchObject({ id: C.id, selected: true });
    // An older request finishing later cannot override the newer selection.
    const staleB = await rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
    });
    expect(staleB).toMatchObject({ id: B.id, selected: false });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    const next = await rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 3,
    });
    expect(next).toMatchObject({ id: B.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    // A stale create does not create an unreachable board or change selection.
    const count = ((await rpc("boards", "t1")) as unknown[]).length;
    await expect(
      rpc("createBoard", { thread: "t1", generation: 2 }),
    ).rejects.toThrow(/stale/);
    expect(((await rpc("boards", "t1")) as unknown[]).length).toBe(count);
    expect(await rpc("boardFor", "t1")).toBe(B.id);
  } finally {
    await h.lifecycle.dispose();
  }
});

function gatedSetup(
  projects: Record<string, string> = { t1: "p1", t2: "p1", t3: "p1" },
) {
  const pending: {
    mark: () => void;
    released: Promise<void>;
  }[] = [];
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        const gate = pending.shift();
        if (gate) {
          gate.mark();
          await gate.released;
        }
        return makeThreadResponse({
          id: threadId,
          projectId: projects[threadId] ?? "p1",
        });
      },
      list: async (args: { threadIds?: string[] } = {}) =>
        (args.threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: projects[id] ?? "p1" }),
        ),
      getPluginMetadata: async () => ({}),
    }),
  });
  plugin(host.bb);
  function arm() {
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    pending.push({
      mark: () => enteredResolve(),
      released,
    });
    return { entered, release: () => releaseResolve() };
  }
  async function panelFor(thread: string) {
    const id = crypto.randomUUID();
    const state = (await host.harness.behavior.callRpc("boardState", {
      thread,
      panel: id,
    })) as { lease: number };
    await host.harness.behavior.callRpc("confirmPanel", {
      thread,
      panel: id,
      lease: state.lease,
    });
    return id;
  }
  return { ...host, arm, panelFor };
}

test.each(["open", "new"] as const)(
  "a duplicate %s RPC with a consumed ticket never cancels the owner's attempt",
  async (action) => {
    for (const order of ["duplicate-first", "owner-first"] as const) {
      const ctx = gatedSetup();
      const h = ctx.harness;
      const rpc = h.behavior.callRpc;
      try {
        const A = (await createMap(h, "t1", "A")) as { id: string };
        const B = (await createMap(h, "t2", "B")) as { id: string };
        const panel = await ctx.panelFor("t1");
        const reservation = (await rpc("reserveBoardSwitch", {
          thread: "t1",
          panel,
          generation: 1,
        })) as { ticket: number | null };
        expect(reservation.ticket).not.toBeNull();
        const input =
          action === "open"
            ? {
                thread: "t1",
                board: B.id,
                generation: 1,
                panel,
                ticket: reservation.ticket,
              }
            : {
                thread: "t1",
                name: "Created",
                generation: 1,
                panel,
                ticket: reservation.ticket,
              };
        const method = action === "open" ? "openBoard" : "createBoard";
        const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
        const firstGate = ctx.arm();
        const owner = rpc(method, input);
        await firstGate.entered;
        const duplicateGate = ctx.arm();
        const duplicate = rpc(method, input);
        await duplicateGate.entered;
        let ownerId = "";
        const settleDuplicate = async (
          expectedBoard: string,
          expectedCount: number,
        ) => {
          if (action === "open") {
            expect(await duplicate).toMatchObject({
              id: B.id,
              selected: false,
            });
          } else await expect(duplicate).rejects.toThrow(/stale/i);
          expect(await rpc("boardFor", "t1")).toBe(expectedBoard);
          expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
            expectedCount,
          );
        };
        const settleOwner = async () => {
          const result = (await owner) as {
            id: string;
            selected: boolean;
            name?: string;
          };
          ownerId = result.id;
          expect(result).toMatchObject({
            id: action === "open" ? B.id : result.id,
            selected: true,
          });
          if (action === "new") expect(result.name).toBe("Created");
          expect(await rpc("boardFor", "t1")).toBe(result.id);
          const after = ((await rpc("boards", "t1")) as { id: string }[])
            .length;
          expect(after).toBe(action === "new" ? before + 1 : before);
          expect(
            await rpc("boardState", { thread: "t1", panel }),
          ).toMatchObject({ board: result.id, generation: 1 });
        };
        if (order === "duplicate-first") {
          duplicateGate.release();
          await settleDuplicate(A.id, before);
          firstGate.release();
          await settleOwner();
        } else {
          firstGate.release();
          await settleOwner();
          duplicateGate.release();
          await settleDuplicate(
            ownerId,
            action === "new" ? before + 1 : before,
          );
        }
        expect(await rpc("boardFor", "t1")).toBe(ownerId);
        expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
          action === "new" ? before + 1 : before,
        );
        // A later redelivery cannot apply or revoke anything again.
        if (action === "open") {
          expect(await rpc("openBoard", input)).toMatchObject({
            id: B.id,
            selected: false,
          });
        } else {
          await expect(rpc("createBoard", input)).rejects.toThrow(/stale/i);
        }
        expect(await rpc("boardFor", "t1")).toBe(ownerId);
        expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
          action === "new" ? before + 1 : before,
        );
      } finally {
        await ctx.harness.lifecycle.dispose();
      }
    }
  },
);

test.each(["before-owner", "during-owner"] as const)(
  "a foreign panel cannot revoke the owner's ticket (%s)",
  async (timing) => {
    const ctx = gatedSetup();
    const h = ctx.harness;
    const rpc = h.behavior.callRpc;
    try {
      const A = (await createMap(h, "t1", "A")) as { id: string };
      const B = (await createMap(h, "t2", "B")) as { id: string };
      const panel = await ctx.panelFor("t1");
      const foreignPanel = await ctx.panelFor("t1");
      const reservation = (await rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 1,
      })) as { ticket: number | null };
      expect(reservation.ticket).not.toBeNull();
      const open = {
        thread: "t1",
        board: B.id,
        generation: 1,
        panel,
        ticket: reservation.ticket,
      };
      const foreign = {
        ...open,
        panel: foreignPanel,
      };
      if (timing === "before-owner") {
        expect(await rpc("openBoard", foreign)).toMatchObject({
          selected: false,
        });
        expect(await rpc("boardFor", "t1")).toBe(A.id);
      }
      const gate = ctx.arm();
      const owner = rpc("openBoard", open);
      await gate.entered;
      if (timing === "during-owner")
        expect(await rpc("openBoard", foreign)).toMatchObject({
          selected: false,
        });
      expect(await rpc("boardFor", "t1")).toBe(A.id);
      gate.release();
      expect(await owner).toMatchObject({ id: B.id, selected: true });
      expect(await rpc("boardFor", "t1")).toBe(B.id);
      expect(await rpc("openBoard", open)).toMatchObject({
        id: B.id,
        selected: false,
      });
    } finally {
      await ctx.harness.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "a newer manual %s reservation supersedes the delayed owner exactly once",
  async (action) => {
    const ctx = gatedSetup();
    const h = ctx.harness;
    const rpc = h.behavior.callRpc;
    try {
      const A = (await createMap(h, "t1", "A")) as { id: string };
      const B = (await createMap(h, "t2", "B")) as { id: string };
      const C = (await createMap(h, "t3", "C")) as { id: string };
      const panel = await ctx.panelFor("t1");
      const first = (await rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 1,
      })) as { ticket: number | null };
      expect(first.ticket).not.toBeNull();
      const before = ((await rpc("boards", "t1")) as { id: string }[]).length;
      const gate = ctx.arm();
      const old = rpc(action === "open" ? "openBoard" : "createBoard", {
        thread: "t1",
        ...(action === "open" ? { board: B.id } : { name: "Old" }),
        generation: 1,
        panel,
        ticket: first.ticket,
      });
      await gate.entered;
      expect(await rpc("boardFor", "t1")).toBe(A.id);
      const second = (await rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 2,
      })) as { ticket: number | null };
      expect(second.ticket).not.toBeNull();
      const newer = (await rpc("openBoard", {
        thread: "t1",
        board: C.id,
        generation: 2,
        panel,
        ticket: second.ticket,
      })) as { id: string; selected: boolean };
      expect(newer).toMatchObject({ id: C.id, selected: true });
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      gate.release();
      if (action === "open")
        expect(await old).toMatchObject({ id: B.id, selected: false });
      else await expect(old).rejects.toThrow(/stale/i);
      expect(await rpc("boardFor", "t1")).toBe(C.id);
      expect(await rpc("boardState", { thread: "t1", panel })).toMatchObject({
        board: C.id,
        generation: 1,
      });
      expect(((await rpc("boards", "t1")) as { id: string }[]).length).toBe(
        action === "new" ? before : before,
      );
    } finally {
      await ctx.harness.lifecycle.dispose();
    }
  },
);

test("explicit owner cancellation revokes its ticket and keeps the next reservation usable", async () => {
  const ctx = gatedSetup();
  const h = ctx.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = (await createMap(h, "t1", "A")) as { id: string };
    const B = (await createMap(h, "t2", "B")) as { id: string };
    const C = (await createMap(h, "t3", "C")) as { id: string };
    const panel = await ctx.panelFor("t1");
    const reservation = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 1,
    })) as { ticket: number | null };
    expect(reservation.ticket).not.toBeNull();
    const open = {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel,
      ticket: reservation.ticket,
    };
    const gate = ctx.arm();
    const owner = rpc("openBoard", open);
    await gate.entered;
    await rpc("cancelBoardSwitch", { thread: "t1", panel, generation: 1 });
    gate.release();
    expect(await owner).toMatchObject({ id: B.id, selected: false });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    expect(await rpc("openBoard", open)).toMatchObject({
      id: B.id,
      selected: false,
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const next = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 2,
    })) as { ticket: number | null };
    expect(next.ticket).not.toBeNull();
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: C.id,
        generation: 2,
        panel,
        ticket: next.ticket,
      }),
    ).toMatchObject({ id: C.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
  } finally {
    await ctx.harness.lifecycle.dispose();
  }
});

test("a failed owner completion releases its reservation without touching the ticket holder", async () => {
  const ctx = gatedSetup();
  const h = ctx.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = (await createMap(h, "t1", "A")) as { id: string };
    const B = (await createMap(h, "t2", "B")) as { id: string };
    const C = (await createMap(h, "t3", "C")) as { id: string };
    const panel = await ctx.panelFor("t1");
    const reservation = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 1,
    })) as { ticket: number | null };
    expect(reservation.ticket).not.toBeNull();
    const gate = ctx.arm();
    const owner = rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel,
      ticket: reservation.ticket,
    });
    await gate.entered;
    await rpc("deleteBoard", { thread: "t1", board: B.id });
    gate.release();
    await expect(owner).rejects.toThrow(/unavailable/i);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    await expect(
      rpc("openBoard", {
        thread: "t1",
        board: B.id,
        generation: 1,
        panel,
        ticket: reservation.ticket,
      }),
    ).rejects.toThrow(/unavailable/i);
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    const next = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 2,
    })) as { ticket: number | null };
    expect(next.ticket).not.toBeNull();
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: C.id,
        generation: 2,
        panel,
        ticket: next.ticket,
      }),
    ).toMatchObject({ id: C.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
  } finally {
    await ctx.harness.lifecycle.dispose();
  }
});

test("a late or older cancellation never releases a newer manual reservation and blocks a late reservation", async () => {
  const ctx = gatedSetup();
  const h = ctx.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = (await createMap(h, "t1", "A")) as { id: string };
    const B = (await createMap(h, "t2", "B")) as { id: string };
    const C = (await createMap(h, "t3", "C")) as { id: string };
    const panel = await ctx.panelFor("t1");
    const first = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 1,
    })) as { ticket: number | null };
    expect(first.ticket).not.toBeNull();
    const second = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 2,
    })) as { ticket: number | null };
    expect(second.ticket).not.toBeNull();
    // A late cancellation of the superseded attempt leaves the newer owner.
    await rpc("cancelBoardSwitch", { thread: "t1", panel, generation: 1 });
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: C.id,
        generation: 2,
        panel,
        ticket: second.ticket,
      }),
    ).toMatchObject({ id: C.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
    // A late reservation for an already completed attempt is refused.
    expect(
      await rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 1,
      }),
    ).toMatchObject({ ticket: null });
    const next = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 3,
    })) as { ticket: number | null };
    expect(next.ticket).not.toBeNull();
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: B.id,
        generation: 3,
        panel,
        ticket: next.ticket,
      }),
    ).toMatchObject({ id: B.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    expect(A.id).not.toBe(C.id);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("an explicit completed attempt releases only its own pending ticket", async () => {
  const ctx = gatedSetup();
  const h = ctx.harness;
  const rpc = h.behavior.callRpc;
  try {
    const A = (await createMap(h, "t1", "A")) as { id: string };
    const B = (await createMap(h, "t2", "B")) as { id: string };
    const C = (await createMap(h, "t3", "C")) as { id: string };
    const panel = await ctx.panelFor("t1");
    // Cancellation before the reservation arrives still blocks that attempt.
    await rpc("cancelBoardSwitch", { thread: "t1", panel, generation: 1 });
    expect(
      await rpc("reserveBoardSwitch", {
        thread: "t1",
        panel,
        generation: 1,
      }),
    ).toMatchObject({ ticket: null });
    const reserved = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 2,
    })) as { ticket: number | null };
    expect(reserved.ticket).not.toBeNull();
    // The completed attempt marker revokes exactly that reservation.
    await rpc("boardState", { thread: "t1", panel, generation: 2 });
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: B.id,
        generation: 2,
        panel,
        ticket: reserved.ticket,
      }),
    ).toMatchObject({ id: B.id, selected: false });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    // A newer attempt remains valid when only the older one completes.
    const newer = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 3,
    })) as { ticket: number | null };
    expect(newer.ticket).not.toBeNull();
    const newerOwner = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel,
      generation: 4,
    })) as { ticket: number | null };
    expect(newerOwner.ticket).not.toBeNull();
    await rpc("boardState", { thread: "t1", panel, generation: 3 });
    expect(
      await rpc("openBoard", {
        thread: "t1",
        board: C.id,
        generation: 4,
        panel,
        ticket: newerOwner.ticket,
      }),
    ).toMatchObject({ id: C.id, selected: true });
    expect(await rpc("boardFor", "t1")).toBe(C.id);
  } finally {
    await h.lifecycle.dispose();
  }
});
