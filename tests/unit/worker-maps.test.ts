import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { workspace } from "../../src/shared/work";
import { createMap, threadSdk } from "../maps";

function setup(projects: Record<string, string>, spawnError = false) {
  const children: {
    parent: string | undefined;
    thread: ReturnType<typeof makeThreadResponse>;
  }[] = [];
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
        if (args.parentThreadId)
          return children
            .filter((child) => child.parent === args.parentThreadId)
            .map((child) => child.thread);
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
        children.push({ parent: args.parentThreadId, thread: child });
        return child;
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
    // Targets must belong to the target map before any material/status change.
    await expect(
      tool(
        "publish",
        {
          run,
          boardId: A.id,
          entry: { ...entry, targets: editB.ids },
          final: true,
        },
        "worker0",
      ),
    ).rejects.toThrow(/targets must be existing/);
    await expect(
      tool(
        "publish",
        {
          run,
          boardId: B.id,
          entry: { ...entry, targets: editA.ids },
          final: false,
        },
        "worker0",
      ),
    ).rejects.toThrow(/targets must be existing/);
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .materials,
    ).toEqual([]);
    expect(
      (
        (await rpc("memory", {
          thread: "owner",
          board: B.id,
          command: { action: "search" },
        })) as { items: unknown[] }
      ).items,
    ).toEqual([]);
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .tasks[0],
    ).toMatchObject({ run, outcome: "no final result" });
    // The same object ID on A and B is valid on either map.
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
    // Unwatch only hides pending work; it does not remove execution protection.
    await rpc("watch", {
      thread: "owner",
      board: A.id,
      worker: result.run,
      watch: false,
      targets: [],
    });
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .tasks,
    ).toEqual([]);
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
      targets: [],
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

test("a lost spawn reply still identifies the worker once, even after dismissal and restart", async () => {
  const children: {
    parent: string | undefined;
    thread: ReturnType<typeof makeThreadResponse>;
  }[] = [];
  const metadata = new Map<string, Record<string, string>>();
  let spawns = 0;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async (
        args: {
          threadIds?: string[];
          parentThreadId?: string;
          includeHidden?: boolean;
        } = {},
      ) => {
        if (args.threadIds)
          return children
            .filter((child) => args.threadIds!.includes(child.thread.id))
            .map((child) => child.thread);
        if (args.parentThreadId)
          return children
            .filter((child) => child.parent === args.parentThreadId)
            .map((child) => child.thread);
        return children.map((child) => child.thread);
      },
      spawn: async (args: {
        parentThreadId?: string;
        pluginMetadata?: Record<string, string>;
      }) => {
        spawns++;
        const child = makeThreadResponse({
          id: "worker" + children.length,
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push({ parent: args.parentThreadId, thread: child });
        metadata.set(child.id, args.pluginMetadata ?? {});
        throw Error("Connection lost after accept");
      },
      getPluginMetadata: async ({ threadId }: { threadId: string }) =>
        metadata.get(threadId) ?? {},
      send: async () => ({
        ok: true,
        delivery: "sent" as const,
        messageSequence: 1,
      }),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  let current = host;
  try {
    const rpc = host.harness.behavior.callRpc;
    const A = await createMap(host.harness, "owner", "A");
    const first = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Lost reply task" },
    })) as { run: string };
    expect(spawns).toBe(1);
    // The worker acts before any UI reconciliation or spawn confirmation.
    const inspected = await host.harness.behavior.callAgentTool(
      "flux_canvas",
      { action: "inspect", run: first.run, boardId: A.id },
      { threadId: "worker0", projectId: "p1" },
    );
    expect(String(inspected)).toContain(A.id);
    expect(spawns).toBe(1);
    const workspaceNow = workspace.parse(
      await rpc("workspace", { thread: "owner", board: A.id }),
    );
    expect(workspaceNow.tasks[0]).toMatchObject({
      id: "worker0",
      run: first.run,
      bound: true,
    });
    const forbidden = await host.harness.behavior.runCli(
      ["patch", A.id, '{"rev":0,"title":"Worker ordinary write"}'],
      { threadId: "worker0" },
    );
    expect(forbidden).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/CLI patch is not available/),
    });

    const second = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Lost again" },
    })) as { run: string };
    expect(spawns).toBe(2);
    await rpc("watch", {
      thread: "owner",
      board: A.id,
      worker: second.run,
      watch: false,
      targets: [],
    });
    current = await host.harness.lifecycle.reload(plugin);
    const afterRestart = await current.harness.behavior.callAgentTool(
      "flux_canvas",
      { action: "inspect", run: second.run, boardId: A.id },
      { threadId: "worker1", projectId: "p1" },
    );
    expect(String(afterRestart)).toContain(A.id);
    expect(spawns).toBe(2);
    const boundAfterRestart = workspace.parse(
      await current.harness.behavior.callRpc("workspace", {
        thread: "owner",
        board: A.id,
      }),
    );
    expect(boundAfterRestart.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "worker1",
          run: second.run,
          bound: true,
        }),
      ]),
    );
    const remember = await current.harness.behavior.runCli(
      ["remember", A.id, JSON.stringify(entry("Failed"))],
      { threadId: "worker1" },
    );
    expect(remember.exitCode).toBe(1);
    expect(remember.stderr).toMatch(/CLI remember is not available/);
  } finally {
    await current.harness.lifecycle.dispose();
  }
});

function entry(title: string) {
  return {
    title,
    body: "body",
    source: "synthetic",
    targets: [],
  };
}

test("ordinary threads cannot pass a run or change progress, revision, history or targets", async () => {
  const { h, rpc, tool, start, bound } = setup({
    owner: "p1",
    other: "p1",
    worker0: "p1",
  });
  try {
    const A = await createMap(h, "owner", "A");
    const run = await start(A.id);
    await bound(A.id);
    const edited = await tool(
      "edit_graph",
      {
        run,
        boardId: A.id,
        rev: 0,
        nodes: [{ id: "work", template: "service", title: "Worker node" }],
      },
      "worker0",
    );
    expect(edited.rev).toBe(1);
    const snap = async () => ({
      scene: board.parse(await rpc("read", { thread: "owner", board: A.id })),
      changes: await rpc("changes", { thread: "owner", board: A.id }),
      tasks: workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks,
    });
    const active = await snap();
    expect(active.tasks[0].targets).toEqual(edited.ids);
    for (const runId of [run, crypto.randomUUID()]) {
      await expect(
        tool(
          "edit_graph",
          {
            run: runId,
            boardId: A.id,
            rev: 1,
            nodes: [{ id: "spoof", template: "service", title: "Spoof" }],
          },
          "other",
        ),
      ).rejects.toThrow(/Only a delegated Flux thread may pass a run ID/);
      expect(await snap()).toEqual(active);
    }
    await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run },
    });
    const stopped = await snap();
    expect(stopped.tasks[0]).toMatchObject({ run, outcome: "stopped" });
    for (const runId of [run, crypto.randomUUID()]) {
      await expect(
        tool(
          "edit_graph",
          {
            run: runId,
            boardId: A.id,
            rev: 1,
            nodes: [{ id: "spoof", template: "service", title: "Spoof" }],
          },
          "other",
        ),
      ).rejects.toThrow(/Only a delegated Flux thread may pass a run ID/);
      expect(await snap()).toEqual(stopped);
    }
    await expect(
      tool(
        "edit_graph",
        {
          run,
          boardId: A.id,
          rev: 1,
          nodes: [{ id: "late", template: "service", title: "Late" }],
        },
        "worker0",
      ),
    ).rejects.toThrow(/active run/);
    expect(await snap()).toEqual(stopped);

    const next = await start(A.id, "Complete me");
    await bound(A.id);
    const nextWorker = workspace
      .parse(await rpc("workspace", { thread: "owner", board: A.id }))
      .tasks.find((task) => task.run === next)!.id;
    await tool(
      "publish",
      { run: next, boardId: A.id, entry: entry("Final"), final: true },
      nextWorker,
    );
    const completed = await snap();
    expect(completed.tasks[0]).toMatchObject({
      run: next,
      outcome: "complete",
    });
    await expect(
      tool(
        "edit_graph",
        {
          run: next,
          boardId: A.id,
          rev: 1,
          nodes: [{ id: "spoof", template: "service", title: "Spoof" }],
        },
        "other",
      ),
    ).rejects.toThrow(/Only a delegated Flux thread may pass a run ID/);
    expect(await snap()).toEqual(completed);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a follow-up supersedes the old run and releases both maps after the last run", async () => {
  const { host, h, rpc, tool, start, bound } = setup({
    owner: "p1",
    worker0: "p1",
  });
  let current = host;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const first = await start(A.id, "First run");
    await bound(A.id);
    await tool(
      "canvas",
      { run: first, boardId: B.id, action: "inspect" },
      "worker0",
    );
    const follow = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "send_message", run: first, prompt: "Continue" },
    })) as { run: string };
    expect(follow.run).not.toBe(first);
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks.find((task) => task.run === follow.run)).toMatchObject({
        outcome: "no final result",
        bound: true,
      });
    });
    await expect(
      rpc("deleteBoard", { thread: "owner", board: A.id }),
    ).rejects.toThrow(/Stop active tasks/);
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).rejects.toThrow(/Stop active tasks/);
    // The superseded run may not write to either map.
    await expect(
      tool(
        "publish",
        { run: first, boardId: A.id, entry: entry("Old"), final: true },
        "worker0",
      ),
    ).rejects.toThrow(/not open/);
    await expect(
      tool(
        "edit_graph",
        {
          run: first,
          boardId: B.id,
          rev: 0,
          nodes: [{ id: "old", template: "service" }],
        },
        "worker0",
      ),
    ).rejects.toThrow(/active run/);
    await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run: follow.run },
    });
    // Both maps stay freed after a restart once the last run is stopped.
    current = await h.lifecycle.reload(plugin);
    await current.harness.behavior.callRpc("deleteBoard", {
      thread: "owner",
      board: B.id,
    });
    await current.harness.behavior.callRpc("deleteBoard", {
      thread: "owner",
      board: A.id,
    });
    await expect(
      current.harness.behavior.callRpc("read", {
        thread: "owner",
        board: B.id,
      }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      current.harness.behavior.callRpc("read", {
        thread: "owner",
        board: A.id,
      }),
    ).rejects.toThrow(/unavailable/);
  } finally {
    await current.harness.lifecycle.dispose();
  }
});

test("a follow-up after a completed run does not inherit map access pairs", async () => {
  const { host, h, rpc, tool, start, bound } = setup({
    owner: "p1",
    worker0: "p1",
  });
  const current = host;
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    const first = await start(A.id, "First run");
    await bound(A.id);
    await tool(
      "canvas",
      { run: first, boardId: B.id, action: "inspect" },
      "worker0",
    );
    await tool(
      "publish",
      { run: first, boardId: A.id, entry: entry("Final"), final: true },
      "worker0",
    );
    const follow = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "send_message", run: first, prompt: "Continue" },
    })) as { run: string };
    expect(follow.run).not.toBe(first);
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks.find((task) => task.run === follow.run)).toMatchObject({
        bound: true,
        outcome: "no final result",
      });
    });
    const db = current.bb.storage.database();
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_run_access WHERE run=?")
        .get(follow.run),
    ).toEqual({ n: 0 });
    // R2 only works on A, so B can be deleted while R2 stays active on A.
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).resolves.toBeNull();
    await expect(
      rpc("deleteBoard", { thread: "owner", board: A.id }),
    ).rejects.toThrow(/Stop active tasks/);
    await expect(rpc("read", { thread: "owner", board: B.id })).rejects.toThrow(
      /unavailable/,
    );
    const inspected = await tool(
      "canvas",
      { run: follow.run, boardId: A.id, action: "inspect" },
      "worker0",
    );
    expect(inspected).toMatchObject({ boardId: A.id });
  } finally {
    await current.harness.lifecycle.dispose();
  }
});

test("follow-up after an unconfirmed stop keeps every map pair blocked until confirmed", async () => {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  let stopFails = true;
  const sendFails = true;
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return children.filter((child) => args.threadIds!.includes(child.id));
        if (args.parentThreadId)
          return children.filter(
            (child) => child.parentThreadId === args.parentThreadId,
          );
        return children;
      },
      spawn: async (args: { parentThreadId?: string }) => {
        const child = makeThreadResponse({
          id: "worker0",
          projectId: "p1",
          parentThreadId: args.parentThreadId,
          originPluginId: "flux",
        });
        children.push(child);
        return child;
      },
      getPluginMetadata: async () => ({}),
      send: async () => {
        if (sendFails) throw Error("Delivery lost");
        return {
          ok: true,
          delivery: "sent" as const,
          messageSequence: 1,
        };
      },
      stop: async () => {
        if (stopFails) throw Error("Stop reply lost");
        return { ok: true };
      },
    }),
  });
  plugin(host.bb);
  let current = host;
  try {
    const rpc = current.harness.behavior.callRpc;
    const A = await createMap(current.harness, "owner", "A");
    const B = await createMap(current.harness, "owner", "B");
    const C = await createMap(current.harness, "owner", "C");
    const first = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work across maps" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    for (const board of [B, C])
      await current.harness.behavior.callAgentTool(
        "flux_canvas",
        { run: first.run, boardId: board.id, action: "inspect" },
        { threadId: "worker0", projectId: "p1" },
      );
    await expect(
      rpc("tasks", {
        thread: "owner",
        board: A.id,
        request: crypto.randomUUID(),
        command: { action: "stop", run: first.run },
      }),
    ).rejects.toThrow(/Stop reply lost/);
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]).toMatchObject({
        run: first.run,
        outcome: "stop unconfirmed",
      });
    });
    // Follow up is created, but its failed delivery stays unconfirmed and keeps
    // the copied pairs blocked; the old run is superseded and cannot write.
    const second = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: {
        action: "send_message",
        run: first.run,
        prompt: "Continue",
      },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks.find((task) => task.run === second.run)).toMatchObject({
        outcome: "unconfirmed",
      });
    });
    await expect(
      current.harness.behavior.callAgentTool(
        "flux_publish",
        {
          run: first.run,
          boardId: A.id,
          entry: entry("Old"),
          final: true,
        },
        { threadId: "worker0", projectId: "p1" },
      ),
    ).rejects.toThrow(/not open/);
    for (const board of [A, B, C])
      await expect(
        rpc("deleteBoard", { thread: "owner", board: board.id }),
      ).rejects.toThrow(/Stop active tasks/);
    current = await current.harness.lifecycle.reload(plugin);
    for (const board of [A, B, C])
      await expect(
        current.harness.behavior.callRpc("deleteBoard", {
          thread: "owner",
          board: board.id,
        }),
      ).rejects.toThrow(/Stop active tasks/);
    // A confirmed stop of the latest run releases the originating map and all
    // copied pairs even after restart.
    stopFails = false;
    await current.harness.behavior.callRpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run: second.run },
    });
    current = await current.harness.lifecycle.reload(plugin);
    for (const board of [B, C, A])
      await current.harness.behavior.callRpc("deleteBoard", {
        thread: "owner",
        board: board.id,
      });
    for (const board of [A, B, C])
      await expect(
        current.harness.behavior.callRpc("read", {
          thread: "owner",
          board: board.id,
        }),
      ).rejects.toThrow(/unavailable/);
  } finally {
    await current.harness.lifecycle.dispose();
  }
});
