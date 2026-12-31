import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import {
  fallbackLevel,
  levelValid,
  restoreLevel,
} from "../../src/app/canvas/place";
import type { Level } from "../../src/app/canvas/use-camera";
import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { placeState } from "../../src/shared/place";
import { empty, scene as sceneSchema } from "../../src/shared/scene";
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
  return {
    ...host,
    h: host.harness,
    rpc: host.harness.behavior.callRpc,
    workers,
  };
}

test("place is saved per map outside scene history and ignores older panel writes", async () => {
  const { h, rpc, bb } = setup({
    t1: "p1",
    t2: "p1",
    other: "p2",
  });
  try {
    const A = await createMap(h, "t1", "Authorization");
    const B = await createMap(h, "t2", "Checkout");
    expect(await rpc("place", { thread: "t1", board: A.id })).toBeNull();
    const saved = placeState.parse(
      await rpc("savePlace", {
        thread: "t1",
        board: A.id,
        place: {
          path: ["api", "router"],
          view: { x: 12, y: -8, k: 1.5 },
          at: 200,
        },
      }),
    );
    expect(saved).toMatchObject({
      boardId: A.id,
      path: ["api", "router"],
      view: { x: 12, y: -8, k: 1.5 },
      at: 200,
    });
    // Another linked panel/thread reads the same map place.
    expect(
      placeState.parse(await rpc("place", { thread: "t2", board: A.id })),
    ).toEqual(saved);
    // A late write from the old panel cannot overwrite newer movement.
    const stale = placeState.parse(
      await rpc("savePlace", {
        thread: "t2",
        board: A.id,
        place: { path: [], view: { x: 0, y: 0, k: 1 }, at: 100 },
      }),
    );
    expect(stale).toEqual(saved);
    expect(
      placeState.parse(await rpc("place", { thread: "t1", board: A.id })),
    ).toEqual(saved);
    // Closing (no further write) and moving in another panel keep the last point.
    const latest = placeState.parse(
      await rpc("savePlace", {
        thread: "t2",
        board: A.id,
        place: { path: ["api"], view: null, at: 300 },
      }),
    );
    expect(latest).toMatchObject({ path: ["api"], view: null, at: 300 });
    // Place is separate from the scene revision, undo history and changes.
    const scene = board.parse(await rpc("read", { thread: "t1", board: A.id }));
    expect(scene.rev).toBe(0);
    expect(await rpc("changes", { thread: "t1", board: A.id })).toEqual([]);
    // Each map has its own place and foreign projects cannot read it.
    expect(await rpc("place", { thread: "t2", board: B.id })).toBeNull();
    await expect(
      rpc("place", { thread: "other", board: A.id }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      rpc("savePlace", {
        thread: "other",
        board: A.id,
        place: { path: [], view: null, at: 999 },
      }),
    ).rejects.toThrow(/unavailable/);
    const db = bb.storage.database();
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_places WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 1 });
    // Delete removes the saved place with the map.
    await rpc("deleteBoard", { thread: "t2", board: B.id });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_places WHERE board=?")
        .get(B.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("restart after deleting every related thread restores place, scene, history, materials, tasks, sessions and roles", async () => {
  const projects = {
    owner: "p1",
    reviewer: "p1",
    fresh: "p1",
    other: "p2",
  };
  const host = setup(projects);
  const ownerHarness = host.h;
  try {
    let rpc = host.rpc;
    const A = await createMap(host.h, "owner", "Authorization");
    await rpc("openBoard", { thread: "reviewer", board: A.id });
    const seeded = board.parse(
      await rpc("patch", {
        thread: "owner",
        board: A.id,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "api",
              kind: "service",
              title: "API",
              color: "ice",
              x: 400,
              y: 120,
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
            {
              id: "widget",
              kind: "widget",
              title: "Scenario",
              color: "gold",
              x: -300,
              y: 80,
              width: 320,
              initial: { query: "" },
              rows: [[{ type: "text", label: "Search", bind: "query" }]],
            },
          ],
          addAnnotations: [
            {
              id: "mark",
              level: "",
              cases: [],
              parts: [{ kind: "ring", target: "api" }],
            },
            {
              id: "sketch",
              level: "",
              cases: [],
              parts: [
                {
                  kind: "diagram",
                  target: "",
                  side: "auto",
                  mode: "hypothesis",
                  title: "Cache",
                  blocks: [
                    { id: "cache", label: "Check" },
                    { id: "hit", label: "Read" },
                    { id: "miss", label: "Compute" },
                  ],
                  paths: [
                    { from: "cache", to: "hit", label: "fresh" },
                    { from: "cache", to: "miss", label: "miss" },
                  ],
                },
              ],
            },
            {
              id: "note",
              level: "",
              cases: [],
              parts: [
                {
                  kind: "note",
                  target: "api",
                  title: "Check",
                  text: "Keep the manual position",
                  source: "",
                  quote: "",
                  side: "auto",
                },
              ],
            },
          ],
        },
      }),
    );
    expect(seeded.rev).toBe(1);
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 1, move: [{ id: "api", x: 450, y: 120 }] },
    });
    await rpc("savePlace", {
      thread: "owner",
      board: A.id,
      place: {
        path: ["api"],
        view: { x: 25, y: 35, k: 1.4 },
        at: 500,
      },
    });
    const first = (await rpc("remember", {
      thread: "owner",
      board: A.id,
      entry: {
        title: "Auth v1",
        body: "v1 body",
        source: "synthetic",
        targets: ["api"],
      },
    })) as { id: string };
    const second = (await rpc("remember", {
      thread: "owner",
      board: A.id,
      entry: {
        title: "Auth v2",
        body: "v2 body",
        source: "synthetic",
        targets: ["api"],
        previous: first.id,
      },
    })) as { id: string };
    // Complete task and interrupted task with their actors.
    const completeRun = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: "complete-request",
      command: { action: "start", prompt: "Complete", targets: ["api"] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === completeRun.run && t.bound)).toBe(
        true,
      );
    });
    const worker0 = host.workers[0].id;
    await host.h.behavior.callAgentTool(
      "flux_publish",
      {
        run: completeRun.run,
        boardId: A.id,
        final: true,
        entry: {
          title: "Task result",
          body: "done",
          source: "synthetic",
          targets: ["api"],
        },
      },
      { threadId: worker0, projectId: "p1" },
    );
    const interruptedRun = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: "interrupt-request",
      command: { action: "start", prompt: "Interrupted", targets: ["api"] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === interruptedRun.run && t.bound)).toBe(
        true,
      );
    });
    const worker1 = host.workers[1].id;
    await host.h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: worker1, projectId: "p1" }),
    });
    const panel = crypto.randomUUID();
    const rec = recording.parse(
      await rpc("startTrace", { thread: "owner", board: A.id, panel }),
    );
    const png = "iVBORw0KGgo=";
    await rpc("record", {
      thread: "owner",
      ...rec,
      name: "frame",
      order: 1,
      at: 1,
      data: {},
      level: "info",
      png,
    });
    await rpc("stopTrace", {
      thread: "owner",
      board: A.id,
      session: rec.session,
    });
    // Verify pre-restart workspace, versions and history.
    const before = workspace.parse(
      await rpc("workspace", { thread: "owner", board: A.id }),
    );
    expect(before.materials.find((m) => m.id === second.id)).toMatchObject({
      title: "Auth v2",
      versions: 2,
    });
    expect(before.tasks.find((t) => t.run === completeRun.run)).toMatchObject({
      outcome: "complete",
      initiator: "owner",
    });
    expect(
      before.tasks.find((t) => t.run === interruptedRun.run),
    ).toMatchObject({
      outcome: "interrupted",
      initiator: "owner",
    });
    expect(
      (
        (await rpc("memory", {
          thread: "owner",
          board: A.id,
          command: { action: "versions", id: second.id },
        })) as { items: { id: string; title: string }[] }
      ).items.map((m) => m.title),
    ).toEqual(["Auth v1", "Auth v2"]);
    // Delete every related thread and reload the plugin.
    for (const id of ["owner", "reviewer", worker0, worker1])
      await host.h.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id, projectId: "p1" }),
      });
    const reloaded = await ownerHarness.lifecycle.reload(plugin);
    rpc = reloaded.harness.behavior.callRpc;
    const fresh = "fresh";
    const listed = (await rpc("boards", fresh)) as { id: string }[];
    expect(listed.map((b) => b.id)).toContain(A.id);
    await rpc("openBoard", { thread: fresh, board: A.id });
    expect(
      placeState.parse(await rpc("place", { thread: fresh, board: A.id })),
    ).toMatchObject({
      boardId: A.id,
      path: ["api"],
      view: { x: 25, y: 35, k: 1.4 },
      at: 500,
    });
    const restored = board.parse(
      await rpc("read", { thread: fresh, board: A.id }),
    );
    expect(restored.nodes.find((n) => n.id === "api")).toMatchObject({
      x: 450,
      y: 120,
    });
    expect(restored.nodes.find((n) => n.id === "router")).toMatchObject({
      parent: "api",
      x: 10,
      y: 20,
    });
    expect(restored.nodes.find((n) => n.id === "widget")).toMatchObject({
      initial: { query: "" },
      rows: [[{ type: "text", label: "Search", bind: "query" }]],
    });
    expect(restored.annotations?.map((a) => a.id).sort()).toEqual([
      "mark",
      "note",
      "sketch",
    ]);
    const changesBefore = (await rpc("changes", {
      thread: fresh,
      board: A.id,
    })) as { rev: number; actor: string }[];
    expect(changesBefore.map((c) => c.rev)).toEqual([2, 1]);
    expect(changesBefore.every((c) => c.actor === "bb:owner")).toBe(true);
    // Selective undo works after restart and returns the manual coordinate.
    const undone = board.parse(
      await rpc("history", {
        thread: fresh,
        board: A.id,
        edit: { rev: 2, direction: "undo", target: 2 },
      }),
    );
    expect(undone.rev).toBe(3);
    expect(undone.nodes.find((n) => n.id === "api")).toMatchObject({
      x: 400,
      y: 120,
    });
    const after = workspace.parse(
      await rpc("workspace", { thread: fresh, board: A.id }),
    );
    expect(after.materials.find((m) => m.id === second.id)).toMatchObject({
      title: "Auth v2",
      versions: 2,
    });
    expect(
      (
        (await rpc("memory", {
          thread: fresh,
          board: A.id,
          command: { action: "versions", id: second.id },
        })) as { items: { id: string; title: string }[] }
      ).items.map((m) => m.id),
    ).toEqual([first.id, second.id]);
    expect(
      (
        (await rpc("memory", {
          thread: fresh,
          board: A.id,
          command: { action: "read", id: first.id },
        })) as { body: string }
      ).body,
    ).toBe("v1 body");
    expect(after.tasks.find((t) => t.run === completeRun.run)).toMatchObject({
      outcome: "complete",
      initiator: "owner",
    });
    expect(after.tasks.find((t) => t.run === interruptedRun.run)).toMatchObject(
      {
        outcome: "interrupted",
        initiator: "owner",
      },
    );
    expect(await rpc("sessions", { thread: fresh, board: A.id })).toMatchObject(
      [{ id: rec.session, ended: expect.any(Number) }],
    );
    expect(
      await rpc("traceImage", {
        thread: fresh,
        board: A.id,
        session: rec.session,
        seq: 2,
      }),
    ).toBe(png);
    const rows = traceRow.array().parse(
      await rpc("trace", {
        thread: fresh,
        board: A.id,
        session: rec.session,
      }),
    );
    expect(rows.map((r) => r.name)).toContain("map.initial");
    const roles = reloaded.bb.storage
      .database()
      .prepare("SELECT thread FROM worker_roles ORDER BY thread")
      .all() as { thread: string }[];
    expect(roles.map((r) => r.thread)).toEqual(
      expect.arrayContaining([worker0, worker1]),
    );
  } finally {
    await ownerHarness.lifecycle.dispose();
  }
});

test("restoring a saved nested level falls back safely when the level was removed", () => {
  const scene = sceneSchema.parse({
    ...empty,
    rev: 1,
    nodes: [
      {
        id: "api",
        kind: "service",
        title: "API",
        color: "ice",
        x: 0,
        y: 0,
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
      {
        id: "leaf",
        kind: "service",
        title: "Leaf",
        color: "gold",
        x: 5,
        y: 5,
        parent: "router",
      },
      {
        id: "sibling",
        kind: "service",
        title: "Sibling",
        color: "rose",
        x: 30,
        y: 30,
        parent: "api",
      },
    ],
  });
  const saved = {
    path: ["api", "router"],
    view: { x: 3, y: 4, k: 1.2 },
  };
  const restored = restoreLevel(scene, saved);
  expect(restored.fellBack).toBe(false);
  expect(restored.level.id).toBe("router");
  expect(restored.level.back?.id).toBe("api");
  expect(restored.level.place).toEqual(saved.view);
  expect(levelValid(scene, restored.level)).toBe(true);
  // Missing saved level returns the nearest existing ancestor without the old camera.
  const fallback = restoreLevel(scene, {
    path: ["api", "removed"],
    view: saved.view,
  });
  expect(fallback.fellBack).toBe(true);
  expect(fallback.level.id).toBe("api");
  expect(fallback.level.place).toBeUndefined();
  expect(levelValid(scene, fallback.level)).toBe(true);
  const root = restoreLevel(scene, {
    path: ["removed"],
    view: saved.view,
  });
  expect(root.fellBack).toBe(true);
  expect(root.level.id).toBeUndefined();
  expect(levelValid(scene, root.level)).toBe(true);
  // Deleting the open child level during work falls back to its parent.
  const removedChild = sceneSchema.parse({
    ...scene,
    rev: 2,
    nodes: scene.nodes.filter((n) => n.id !== "router" && n.id !== "leaf"),
  });
  const live: Level = {
    id: "router",
    back: { id: "api" },
    place: saved.view,
  };
  expect(levelValid(removedChild, live)).toBe(false);
  const safe = fallbackLevel(removedChild, live);
  expect(safe.id).toBe("api");
  expect(levelValid(removedChild, safe)).toBe(true);
});

test("place schema accepts long IDs and deep levels and corrupted rows fail without overwrite", async () => {
  const { h, rpc, bb } = setup({ t1: "p1" });
  try {
    const A = await createMap(h, "t1", "A");
    const longId = "n" + "a".repeat(240);
    const depth = 70;
    const path = Array.from({ length: depth }, (_, i) => "d" + i);
    const nodes = [
      {
        id: path[0],
        kind: "service" as const,
        title: "Root",
        color: "ice" as const,
        x: 0,
        y: 0,
      },
      ...Array.from({ length: depth - 1 }, (_, i) => ({
        id: path[i + 1],
        kind: "service" as const,
        title: "Level " + (i + 1),
        color: "ice" as const,
        x: 0,
        y: 0,
        parent: path[i],
      })),
      {
        id: longId,
        kind: "service" as const,
        title: "Deep leaf",
        color: "mint" as const,
        x: 0,
        y: 0,
        parent: path[depth - 1],
      },
    ];
    const scene = board.parse(
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: { rev: 0, nodes },
      }),
    );
    const restored = restoreLevel(scene, {
      path,
      view: { x: 0, y: 0, k: 1 },
    });
    expect(restored.fellBack).toBe(false);
    expect(restored.level.id).toBe(path[depth - 1]);
    const saved = placeState.parse(
      await rpc("savePlace", {
        thread: "t1",
        board: A.id,
        place: {
          path: [...path, longId],
          view: { x: 5, y: 6, k: 1.5 },
          at: 10,
        },
      }),
    );
    expect(saved.path).toHaveLength(depth + 1);
    expect(saved.path.at(-1)).toBe(longId);
    expect(await rpc("place", { thread: "t1", board: A.id })).toEqual(saved);
    const db = bb.storage.database();
    db.prepare("UPDATE board_places SET place=? WHERE board=?").run(
      "{broken",
      A.id,
    );
    await expect(rpc("place", { thread: "t1", board: A.id })).rejects.toThrow(
      /invalid/i,
    );
    await expect(
      rpc("savePlace", {
        thread: "t1",
        board: A.id,
        place: { path: [], view: null, at: 99 },
      }),
    ).rejects.toThrow(/invalid/i);
    expect(
      db.prepare("SELECT place FROM board_places WHERE board=?").get(A.id),
    ).toEqual({ place: "{broken" });
    db.prepare("UPDATE board_places SET place=? WHERE board=?").run(
      JSON.stringify({ path: [1], view: null, at: 1 }),
      A.id,
    );
    await expect(rpc("place", { thread: "t1", board: A.id })).rejects.toThrow(
      /invalid/i,
    );
    expect(
      db.prepare("SELECT place FROM board_places WHERE board=?").get(A.id),
    ).toEqual({
      place: JSON.stringify({ path: [1], view: null, at: 1 }),
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a user material revision keeps the completed task and its published result accessible", async () => {
  const host = setup({ t1: "p1" });
  const initial = host.h;
  try {
    let rpc = host.rpc;
    const A = await createMap(initial, "t1", "A");
    const run = (await rpc("tasks", {
      thread: "t1",
      board: A.id,
      request: "publish-result",
      command: { action: "start", prompt: "Publish", targets: [] },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = workspace.parse(
        await rpc("workspace", { thread: "t1", board: A.id }),
      );
      expect(w.tasks.some((t) => t.run === run.run && t.bound)).toBe(true);
    });
    const worker = host.workers[0].id;
    const published = JSON.parse(
      String(
        await initial.behavior.callAgentTool(
          "flux_publish",
          {
            run: run.run,
            boardId: A.id,
            final: true,
            entry: {
              title: "Published result",
              body: "original result body",
              source: "synthetic",
              targets: [],
            },
          },
          { threadId: worker, projectId: "p1" },
        ),
      ),
    ) as { id: string };
    const before = workspace.parse(
      await rpc("workspace", { thread: "t1", board: A.id }),
    );
    expect(before.tasks[0]).toMatchObject({
      outcome: "complete",
      materialId: published.id,
      initiator: "t1",
    });
    const revision = (await rpc("remember", {
      thread: "t1",
      board: A.id,
      entry: {
        title: "User revision",
        body: "edited by user",
        source: "local",
        targets: [],
        previous: published.id,
      },
    })) as { id: string };
    const after = workspace.parse(
      await rpc("workspace", { thread: "t1", board: A.id }),
    );
    expect(after.tasks[0]).toMatchObject({
      outcome: "complete",
      materialId: published.id,
      initiator: "t1",
    });
    expect(after.materials.find((m) => m.id === published.id)).toMatchObject({
      title: "Published result",
      run: run.run,
      final: true,
      head: revision.id,
      versions: 2,
    });
    expect(after.materials.find((m) => m.id === revision.id)).toMatchObject({
      title: "User revision",
      head: revision.id,
      versions: 2,
    });
    expect(
      (
        (await rpc("memory", {
          thread: "t1",
          board: A.id,
          command: { action: "read", id: published.id },
        })) as { body: string }
      ).body,
    ).toBe("original result body");
    const reloaded = await initial.lifecycle.reload(plugin);
    rpc = reloaded.harness.behavior.callRpc;
    const restarted = workspace.parse(
      await rpc("workspace", { thread: "t1", board: A.id }),
    );
    expect(restarted.tasks[0]).toMatchObject({
      outcome: "complete",
      materialId: published.id,
      initiator: "t1",
    });
    expect(
      restarted.materials.some(
        (m) =>
          m.id === published.id &&
          m.title === "Published result" &&
          m.final === true &&
          m.run === run.run,
      ),
    ).toBe(true);
    expect(
      (
        (await rpc("memory", {
          thread: "t1",
          board: A.id,
          command: { action: "read", id: published.id },
        })) as { body: string }
      ).body,
    ).toBe("original result body");
  } finally {
    await initial.lifecycle.dispose();
  }
});
