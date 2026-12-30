import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { workspace } from "../../src/shared/work";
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
      list: async (args: { threadIds?: string[]; parentThreadId?: string }) => {
        if (args.threadIds)
          return args.threadIds.map((id) =>
            makeThreadResponse({
              id,
              projectId: projects[id] ?? "p1",
            }),
          );
        if (args.parentThreadId) return children;
        return Object.entries(projects).map(([id, projectId]) =>
          makeThreadResponse({ id, projectId }),
        );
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
  const rpc = host.harness.behavior.callRpc;
  const tool = async (
    name: string,
    args: Record<string, unknown>,
    threadId: string,
    projectId = "p1",
  ) =>
    JSON.parse(
      String(
        await host.harness.behavior.callAgentTool("flux_" + name, args, {
          threadId,
          projectId,
        }),
      ),
    );
  const start = async (board: string, prompt = "Work", thread = "owner") =>
    (
      (await rpc("tasks", {
        thread,
        board,
        request: crypto.randomUUID(),
        command: { action: "start", prompt, targets: ["model"] },
      })) as { run: string }
    ).run;
  const bound = async (board: string, thread = "owner") => {
    await vi.waitFor(async () => {
      const w = workspace.parse(await rpc("workspace", { thread, board }));
      expect(w.tasks.some((t) => t.bound || t.status === "unconfirmed")).toBe(
        true,
      );
    });
  };
  return {
    host,
    h: host.harness,
    rpc,
    tool,
    start,
    bound,
    spawns: () => spawns,
  };
}

test("a worker reads and edits B with its active run without leaking B IDs or results into A, and final=true only closes A", async () => {
  const { h, rpc, tool, start, bound } = setup({
    owner: "p1",
    worker0: "p1",
    other: "p1",
  });
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "other", "B");
    const C = await createMap(h, "other", "C");
    const run = await start(A.id);
    await bound(A.id);
    const derived = (name: string, args: object, threadId = "worker0") =>
      tool(name, { run, ...args }, threadId);

    const list = await derived("canvas", { action: "list" });
    expect(list.boards.map((b: { id: string }) => b.id)).toEqual(
      expect.arrayContaining([A.id, B.id, C.id]),
    );
    // Listing C does not reserve it for the run, so Delete is allowed.
    await rpc("deleteBoard", { thread: "owner", board: C.id });
    await expect(
      derived("edit_graph", {
        boardId: C.id,
        rev: 0,
        nodes: [{ id: "x", template: "service" }],
      }),
    ).rejects.toThrow(/unavailable/);

    const inspectB = await derived("canvas", {
      action: "inspect",
      boardId: B.id,
    });
    expect(inspectB).toMatchObject({ boardId: B.id, rev: 0 });
    const editA = await derived("edit_graph", {
      boardId: A.id,
      rev: 0,
      nodes: [{ id: "shared", template: "service", title: "A" }],
    });
    const editB = await derived("edit_graph", {
      boardId: B.id,
      rev: 0,
      nodes: [{ id: "shared", template: "service", title: "B" }],
    });
    expect(editA.boardId).toBe(A.id);
    expect(editB.boardId).toBe(B.id);
    expect(editA.rev).toBe(1);
    expect(editB.rev).toBe(1);
    expect(
      (
        (await rpc("read", { thread: "owner", board: B.id })) as unknown as {
          nodes: { title: string }[];
        }
      ).nodes[0].title,
    ).toBe("B");
    // B IDs and results never enter A targets or progress.
    const aWorkspace = workspace.parse(
      await rpc("workspace", { thread: "owner", board: A.id }),
    );
    expect(aWorkspace.tasks[0].targets).not.toEqual(
      expect.arrayContaining(editB.ids),
    );
    expect(aWorkspace.materials).toEqual([]);

    const entry = {
      title: "Interim B",
      body: "Sourced finding on B",
      source: "synthetic",
      targets: editB.ids,
    };
    const interim = await tool(
      "publish",
      { run, boardId: B.id, entry, final: false },
      "worker0",
    );
    expect(interim).toMatchObject({ boardId: B.id, final: false });
    const bMemory = (await rpc("memory", {
      thread: "owner",
      board: B.id,
      command: { action: "read", id: interim.id },
    })) as { items: { author: string; run: string; final: boolean }[] };
    expect(bMemory.items[0]).toMatchObject({
      run,
      final: false,
      author: "worker0",
    });
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .materials,
    ).toEqual([]);
    // final=true on B fails without writing or closing the run.
    await expect(
      tool(
        "publish",
        {
          run,
          boardId: B.id,
          entry: { ...entry, title: "Wrong final" },
          final: true,
        },
        "worker0",
      ),
    ).rejects.toThrow(/originating map/);
    expect(
      (
        (await rpc("memory", {
          thread: "owner",
          board: B.id,
          command: { action: "search" },
        })) as { items: unknown[] }
      ).items,
    ).toHaveLength(1);
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .tasks[0],
    ).toMatchObject({ run, outcome: "no final result" });

    // While the pair is active, Delete of B is blocked even after listing.
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).rejects.toThrow(/Stop active tasks/);
    await expect(
      rpc("deleteBoard", { thread: "owner", board: A.id }),
    ).rejects.toThrow(/Stop active tasks/);
    // A completes only through final=true on A.
    const final = await tool(
      "publish",
      {
        run,
        boardId: A.id,
        entry: { ...entry, title: "Final A", targets: editA.ids },
        final: true,
      },
      "worker0",
    );
    expect(final).toMatchObject({ boardId: A.id, final: true });
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .tasks[0],
    ).toMatchObject({ outcome: "complete" });
    // Stopped/completed runs cannot write either map.
    await expect(
      derived("edit_graph", {
        boardId: B.id,
        rev: 1,
        nodes: [{ id: "late", template: "service" }],
      }),
    ).rejects.toThrow(/active run/);
    await expect(
      tool("publish", { run, boardId: B.id, entry, final: false }, "worker0"),
    ).rejects.toThrow(/not open/);
    // Completed run releases both maps; worker role and publication records survive.
    await rpc("deleteBoard", { thread: "owner", board: B.id });
    await expect(rpc("read", { thread: "owner", board: B.id })).rejects.toThrow(
      /unavailable/,
    );
    await rpc("deleteBoard", { thread: "owner", board: A.id });
    // Even after the map and runs are gone, the worker cannot act as ordinary.
    const D = await createMap(h, "owner", "D");
    await expect(
      derived("edit_graph", {
        boardId: D.id,
        rev: 0,
        nodes: [{ id: "ordinary", template: "service" }],
      }),
    ).rejects.toThrow(/active run/);
    const cliPatch = await h.behavior.runCli(
      ["patch", D.id, '{"rev":0,"title":"As ordinary"}'],
      { threadId: "worker0" },
    );
    expect(cliPatch).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/CLI patch is not available/),
    });
    const cliRemember = await h.behavior.runCli(
      ["remember", D.id, JSON.stringify(entry)],
      { threadId: "worker0" },
    );
    expect(cliRemember).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/CLI remember is not available/),
    });
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "worker0", projectId: "p1" }),
    });
    const afterThreadDelete = await h.behavior.runCli(
      ["remember", D.id, JSON.stringify(entry)],
      { threadId: "worker0" },
    );
    expect(afterThreadDelete.exitCode).toBe(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("Delete guard covers creation, pairs, stop, restart and Delete-first races", async () => {
  const { host, h, rpc, tool, start, bound } = setup({
    owner: "p1",
    worker0: "p1",
    other: "p1",
  });
  let hostRef = host;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const run = await start(A.id);
    await bound(A.id);
    await rpc("openBoard", { thread: "owner", board: A.id });
    // Pair B is created by the first access, including a read.
    await tool("canvas", { run, boardId: B.id, action: "inspect" }, "worker0");
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).rejects.toThrow(/Stop active tasks/);
    // Restart preserves the active run/pair guard.
    hostRef = await h.lifecycle.reload(plugin);
    await expect(
      hostRef.harness.behavior.callRpc("deleteBoard", {
        thread: "owner",
        board: B.id,
      }),
    ).rejects.toThrow(/Stop active tasks/);
    await expect(
      hostRef.harness.behavior.callRpc("deleteBoard", {
        thread: "owner",
        board: A.id,
      }),
    ).rejects.toThrow(/Stop active tasks/);
    await hostRef.harness.behavior.callRpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run },
    });
    await hostRef.harness.behavior.callRpc("deleteBoard", {
      thread: "owner",
      board: B.id,
    });
    await hostRef.harness.behavior.callRpc("deleteBoard", {
      thread: "owner",
      board: A.id,
    });
    // Delete first rejects later access to that board.
    const E = await createMap(hostRef.harness, "owner", "E");
    const first = hostRef.harness.behavior.callRpc("deleteBoard", {
      thread: "owner",
      board: E.id,
    });
    const access = hostRef.harness.behavior.callRpc("read", {
      thread: "owner",
      board: E.id,
    });
    await first;
    await expect(access).rejects.toThrow(/unavailable/);
  } finally {
    await hostRef.harness.lifecycle.dispose();
  }
});

test("an unconfirmed spawn keeps the map and pair guarded across restart", async () => {
  const { host, h, rpc } = setup({ owner: "p1" }, true);
  let hostRef = host;
  try {
    const A = await createMap(h, "owner", "A");
    const result = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Start then lose reply" },
    })) as { run: string; state: string };
    expect(result.state).toBe("starting");
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      );
      expect(w.tasks[0]?.status).toBe("unconfirmed");
    });
    await expect(
      rpc("deleteBoard", { thread: "owner", board: A.id }),
    ).rejects.toThrow(/Stop active tasks/);
    hostRef = await h.lifecycle.reload(plugin);
    await expect(
      hostRef.harness.behavior.callRpc("deleteBoard", {
        thread: "owner",
        board: A.id,
      }),
    ).rejects.toThrow(/Stop active tasks/);
  } finally {
    await hostRef.harness.lifecycle.dispose();
  }
});

test("a BB thread cascade marks active runs interrupted while keeping completed results and worker role", async () => {
  const { h, rpc, tool, start, bound } = setup({
    owner: "p1",
    worker0: "p1",
  });
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const first = await start(A.id, "Finished work");
    await bound(A.id);
    const entry = {
      title: "Done",
      body: "Verified result",
      source: "synthetic",
      targets: ["model"],
    };
    await tool(
      "publish",
      { run: first, boardId: A.id, entry, final: true },
      "worker0",
    );
    const second = await start(B.id, "Interrupted work");
    await bound(B.id);
    const interim = await tool(
      "publish",
      {
        run: second,
        boardId: B.id,
        entry: { ...entry, title: "Interim" },
        final: false,
      },
      "worker1",
    );
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "worker1", projectId: "p1" }),
    });
    const a = workspace.parse(
      await rpc("workspace", { thread: "owner", board: A.id }),
    );
    expect(a.tasks[0]).toMatchObject({ run: first, outcome: "complete" });
    expect(a.materials).toHaveLength(1);
    const b = workspace.parse(
      await rpc("workspace", { thread: "owner", board: B.id }),
    );
    expect(b.tasks[0]).toMatchObject({ run: second, outcome: "interrupted" });
    expect(b.materials.map((m) => m.id)).toContain(interim.id);
    // Interrupted work no longer writes and releases Delete.
    await expect(
      tool(
        "publish",
        { run: second, boardId: B.id, entry, final: false },
        "worker1",
      ),
    ).rejects.toThrow(/not open/);
    await rpc("deleteBoard", { thread: "owner", board: B.id });
    // Role survives both the worker thread and map deletion.
    const cli = await h.behavior.runCli(
      ["patch", A.id, '{"rev":1,"title":"Not ordinary"}'],
      { threadId: "worker0" },
    );
    expect(cli.exitCode).toBe(1);
  } finally {
    await h.lifecycle.dispose();
  }
});
