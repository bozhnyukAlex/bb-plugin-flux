import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { boardInfo, boardVisit } from "../../src/shared/boards";
import { workspace } from "../../src/shared/work";
import { createMap, threadSdk } from "../maps";

function setup(
  projects: Record<string, string> = { owner: "p1", other: "p1" },
) {
  const children: ReturnType<typeof makeThreadResponse>[] = [];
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
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return args.threadIds.map((id) =>
            makeThreadResponse({
              id,
              projectId: projects[id] ?? "p1",
            }),
          );
        if (args.parentThreadId)
          return children.filter(
            (c) => c.parentThreadId === args.parentThreadId,
          );
        return Object.entries(projects).map(([id, projectId]) =>
          makeThreadResponse({ id, projectId }),
        );
      },
      spawn: async (args: { parentThreadId?: string }) => {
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
      send: async () => ({
        ok: true,
        delivery: "sent" as const,
        messageSequence: 1,
      }),
      stop: async () => ({ ok: true }),
    }),
  });
  plugin(host.bb);
  return { host, h: host.harness, rpc: host.harness.behavior.callRpc };
}

const node = (id: string, x = 0, y = 0) => ({
  id,
  kind: "service",
  title: id,
  color: "ice",
  x,
  y,
});

test("last-visit summary counts scene changes, tasks and materials separately with paginated changes and no lost tail", async () => {
  const { h, rpc } = setup();
  try {
    const A = await createMap(h, "owner", "A");
    // First open establishes a baseline and never reports history from birth.
    const first = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(first.summary).toBeNull();
    // One agent read after a change does not advance the marker: the next
    // human return still reports that change.
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 0, nodes: [node("before-read", 0, 0)] },
    });
    await rpc("read", { thread: "other", board: A.id });
    await rpc("changes", { thread: "other", board: A.id });
    const afterRead = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(afterRead.summary).toMatchObject({ nodesAdded: 1 });
    expect(afterRead.summary!.ids).toEqual(["before-read"]);

    // More than one changes page (50 per page) is collected completely.
    for (let i = 0; i < 55; i++)
      await rpc("patch", {
        thread: "owner",
        board: A.id,
        edit: { rev: i + 1, nodes: [node("n" + i, i * 10, 0)] },
      });
    const changes = (await rpc("changes", {
      thread: "owner",
      board: A.id,
    })) as unknown[];
    expect(changes).toHaveLength(50);
    const summary = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(summary.summary).toMatchObject({
      nodesAdded: 55,
      linksAdded: 0,
      tasksCompleted: 0,
      materialsAdded: 0,
    });
    expect(summary.summary!.changes).toHaveLength(55);
    expect(summary.summary!.ids).toHaveLength(55);
    // Re-entering without changes does not repeat the summary.
    expect(
      boardVisit.parse(
        await rpc("visitBoard", { thread: "owner", board: A.id }),
      ).summary,
    ).toBeNull();

    // Materials and completed tasks are tracked outside scene revisions.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await rpc("remember", {
        thread: "owner",
        board: A.id,
        entry: {
          title: "First material",
          body: "Synthetic body",
          source: "synthetic",
          targets: [],
        },
      });
      const result = (await rpc("tasks", {
        thread: "owner",
        board: A.id,
        request: crypto.randomUUID(),
        command: { action: "start", prompt: "Finish work" },
      })) as { run: string };
      await vi.waitFor(async () => {
        const tasks = workspace.parse(
          await rpc("workspace", { thread: "owner", board: A.id }),
        ).tasks;
        expect(tasks[0]?.bound).toBe(true);
      });
      await h.behavior.callAgentTool(
        "flux_publish",
        {
          run: result.run,
          boardId: A.id,
          final: true,
          entry: {
            title: "Done",
            body: "Synthetic result",
            source: "synthetic",
            targets: [],
          },
        },
        { threadId: "worker0", projectId: "p1" },
      );
      const separate = boardVisit.parse(
        await rpc("visitBoard", { thread: "owner", board: A.id }),
      );
      expect(separate.summary).toMatchObject({
        tasksCompleted: 1,
        materialsAdded: 2,
        nodesAdded: 0,
      });
      expect(separate.summary!.to.rev).toBe(separate.summary!.from.rev);

      // A later material at the exact same clock instant is not lost.
      await rpc("remember", {
        thread: "owner",
        board: A.id,
        entry: {
          title: "Same-time material",
          body: "Synthetic body",
          source: "synthetic",
          targets: [],
        },
      });
      const sameTime = boardVisit.parse(
        await rpc("visitBoard", { thread: "owner", board: A.id }),
      );
      expect(sameTime.summary).toMatchObject({ materialsAdded: 1 });
      expect(sameTime.summary!.from.event).toBeLessThan(
        sameTime.summary!.to.event,
      );
    } finally {
      clock.mockRestore();
    }

    // A concurrent scene change after a returned boundary stays in the tail
    // when Dismiss/Show changes acknowledge only the shown boundary.
    const shown = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(shown.summary).toBeNull();
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 56, nodes: [node("tail", 0, 90)] },
    });
    const entered = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(entered.summary).toMatchObject({ nodesAdded: 1 });
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 57, nodes: [node("concurrent", 90, 90)] },
    });
    await rpc("markBoardSeen", {
      thread: "owner",
      board: A.id,
      rev: entered.summary!.to.rev,
      event: entered.summary!.to.event,
    });
    // A concurrent material at the same boundary is also preserved by cursors.
    await rpc("remember", {
      thread: "owner",
      board: A.id,
      entry: {
        title: "Concurrent material",
        body: "Synthetic body",
        source: "synthetic",
        targets: [],
      },
    });
    await rpc("markBoardSeen", {
      thread: "owner",
      board: A.id,
      rev: entered.summary!.to.rev,
      event: entered.summary!.to.event,
    });
    const tail = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(tail.summary).toMatchObject({ nodesAdded: 1 });
    expect(tail.summary!.ids).toContain("concurrent");
    // A hidden panel never calls visit or markBoardSeen, so its changes remain.
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 58, nodes: [node("hidden", 180, 90)] },
    });
    const afterHidden = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(afterHidden.summary!.ids).toContain("hidden");
  } finally {
    await h.lifecycle.dispose();
  }
});

test("map thumbnails stay safe and refresh in the list without creating a visit", async () => {
  const { h, rpc } = setup({ owner: "p1", other: "p2" });
  try {
    const A = await createMap(h, "owner", "A");
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: {
        rev: 0,
        nodes: [
          node("api", 0, 0),
          {
            id: "page",
            kind: "browser",
            title: "SECRET_PAGE_TITLE",
            color: "ice",
            x: 320,
            y: 0,
            url: "https://secret.example/private?token=SECRET_URL_TOKEN",
            width: 480,
            height: 320,
          },
        ],
        links: [{ id: "req", from: "api", to: "page", label: "SECRET_LABEL" }],
      },
    });
    const visit = boardVisit.parse(
      await rpc("visitBoard", { thread: "owner", board: A.id }),
    );
    expect(visit.summary).toBeNull();
    const listed = boardInfo.array().parse(await rpc("boards", "owner"));
    const entry = listed.find((b) => b.id === A.id)!;
    expect(entry.thumbnail.nodes).toHaveLength(2);
    expect(entry.thumbnail.links).toEqual([
      { id: "req", from: "api", to: "page" },
    ]);
    const raw = JSON.stringify(entry.thumbnail);
    expect(raw).not.toContain("SECRET_PAGE_TITLE");
    expect(raw).not.toContain("SECRET_URL_TOKEN");
    expect(raw).not.toContain("SECRET_LABEL");
    expect(raw).not.toContain("https://");
    // Another project cannot see the map or its thumbnail.
    expect(await rpc("boards", "other")).toEqual([]);
    // A background edit refreshes the saved thumbnail and activity.
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 1, nodes: [node("cache", 0, 220)] },
    });
    const updated = boardInfo
      .array()
      .parse(await rpc("boards", "owner"))
      .find((b) => b.id === A.id)!;
    expect(updated.thumbnail.nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(["api", "page", "cache"]),
    );
    expect(updated.lastActivity).toBeGreaterThanOrEqual(entry.lastActivity);
    // Reading the list/thumbnail did not create a visit or summary.
    expect(
      boardVisit.parse(
        await rpc("visitBoard", { thread: "owner", board: A.id }),
      ).summary!.ids,
    ).toContain("cache");
  } finally {
    await h.lifecycle.dispose();
  }
});

test("archive hides without read-only or stopping tasks, restore returns, and Delete erases with recoverable cleanup", async () => {
  const { host, h, rpc } = setup();
  try {
    const A = await createMap(h, "owner", "A");
    const B = await createMap(h, "owner", "B");
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 0, nodes: [node("api")] },
    });
    const { run } = (await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Keep running" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const tasks = workspace.parse(
        await rpc("workspace", { thread: "owner", board: A.id }),
      ).tasks;
      expect(tasks[0]?.bound).toBe(true);
    });
    await rpc("archiveBoard", {
      thread: "owner",
      board: A.id,
      archived: true,
    });
    const archived = await rpc("boards", "owner");
    expect(archived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: A.id, archived: true }),
      ]),
    );
    // Archive is not read-only and does not interrupt the existing task.
    await rpc("patch", {
      thread: "owner",
      board: A.id,
      edit: { rev: 1, move: [{ id: "api", x: 12, y: 8 }] },
    });
    expect(
      workspace.parse(await rpc("workspace", { thread: "owner", board: A.id }))
        .tasks[0],
    ).toMatchObject({ run, bound: true });
    await rpc("archiveBoard", {
      thread: "owner",
      board: A.id,
      archived: false,
    });
    expect(await rpc("boards", "owner")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: A.id, archived: false }),
      ]),
    );
    await rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run },
    });
    // A material, visit row, recording with PNG and global library survive Delete.
    await rpc("remember", {
      thread: "owner",
      board: A.id,
      entry: { title: "T", body: "B", source: "synthetic", targets: [] },
    });
    await rpc("visitBoard", { thread: "owner", board: A.id });
    await host.bb.storage.kv.set("template:keep", { keep: true });
    await rpc("openBoard", { thread: "owner", board: A.id });
    const panel = crypto.randomUUID();
    const rec = (await rpc("startTrace", {
      thread: "owner",
      board: A.id,
      panel,
    })) as { session: string };
    await rpc("record", {
      thread: "owner",
      board: A.id,
      panel,
      session: rec.session,
      name: "frame",
      order: 1,
      at: 1,
      data: {},
      level: "info",
      png: "iVBORw0KGgo=",
    });
    const traceDir = join(
      host.bb.storage.experimental_directory(),
      "traces",
      rec.session,
    );
    expect(existsSync(traceDir)).toBe(true);
    await rpc("stopTrace", {
      thread: "owner",
      board: A.id,
      session: rec.session,
      panel,
    });
    await rpc("deleteBoard", { thread: "owner", board: A.id });
    const db = host.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM boards WHERE id=?").get(A.id),
    ).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM materials WHERE board=?").get(A.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_visits WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM board_events WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(existsSync(traceDir)).toBe(false);
    expect(await host.bb.storage.kv.get("template:keep")).toEqual({
      keep: true,
    });
    // Other maps, worker role and tombstones stay intact.
    expect(await rpc("boards", "owner")).toEqual([
      expect.objectContaining({ id: B.id }),
    ]);
    expect(
      db
        .prepare("SELECT count(*) AS n FROM worker_roles WHERE thread=?")
        .get("worker0"),
    ).toEqual({ n: 1 });
    expect(
      db
        .prepare("SELECT cleaned FROM board_tombstones WHERE board=?")
        .get(A.id),
    ).toEqual({ cleaned: 1 });

    // Simulate a crash after the Delete transaction but before cleanup finished.
    const C = await createMap(h, "owner", "C");
    await rpc("patch", {
      thread: "owner",
      board: C.id,
      edit: { rev: 0, nodes: [node("orphan")] },
    });
    await rpc("remember", {
      thread: "owner",
      board: C.id,
      entry: {
        title: "Orphan",
        body: "Body",
        source: "synthetic",
        targets: [],
      },
    });
    db.prepare(
      "INSERT INTO board_tombstones(board,at,cleaned) VALUES(?,?,0)",
    ).run(C.id, Date.now());
    db.prepare("DELETE FROM boards WHERE id=?").run(C.id);
    expect(
      db.prepare("SELECT count(*) AS n FROM scenes WHERE thread=?").get(C.id),
    ).toEqual({ n: 1 });
    const reloaded = await h.lifecycle.reload(plugin);
    const db2 = reloaded.bb.storage.database();
    expect(
      db2.prepare("SELECT count(*) AS n FROM scenes WHERE thread=?").get(C.id),
    ).toEqual({ n: 0 });
    expect(
      db2
        .prepare("SELECT count(*) AS n FROM materials WHERE board=?")
        .get(C.id),
    ).toEqual({ n: 0 });
    expect(
      db2
        .prepare("SELECT cleaned FROM board_tombstones WHERE board=?")
        .get(C.id),
    ).toEqual({ cleaned: 1 });
    // A second load is idempotent and keeps the cleaned tombstone.
    const again = await reloaded.harness.lifecycle.reload(plugin);
    expect(
      again.bb.storage
        .database()
        .prepare("SELECT cleaned FROM board_tombstones WHERE board=?")
        .get(C.id),
    ).toEqual({ cleaned: 1 });
    expect(
      again.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM boards WHERE id=?")
        .get(C.id),
    ).toEqual({ n: 0 });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("Delete first rejects a racing task start while a start first blocks Delete, and worker role is immutable", async () => {
  let holdOwner = false;
  let arrived!: () => void;
  const held = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const children: ReturnType<typeof makeThreadResponse>[] = [];
  const host = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "owner" && holdOwner) {
          holdOwner = false;
          arrived();
          await gate;
        }
        return makeThreadResponse({ id: threadId, projectId: "p1" });
      },
      list: async (
        args: { threadIds?: string[]; parentThreadId?: string } = {},
      ) => {
        if (args.threadIds)
          return children.filter((c) => args.threadIds!.includes(c.id));
        if (args.parentThreadId)
          return children.filter(
            (c) => c.parentThreadId === args.parentThreadId,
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
  const rpc = current.harness.behavior.callRpc;
  try {
    const A = await createMap(current.harness, "owner", "A");
    holdOwner = true;
    const deletion = rpc("deleteBoard", { thread: "owner", board: A.id });
    await held;
    let startSettled = false;
    const start = rpc("tasks", {
      thread: "owner",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Late start" },
    }).finally(() => {
      startSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(startSettled).toBe(false);
    release();
    await expect(deletion).resolves.toBeNull();
    await expect(start).rejects.toThrow(/unavailable/);
    const db = current.bb.storage.database();
    expect(
      db.prepare("SELECT count(*) AS n FROM runs WHERE board=?").get(A.id),
    ).toEqual({ n: 0 });

    // A start that wins first blocks Delete and keeps the run movable.
    const B = await createMap(current.harness, "owner", "B");
    await createMap(current.harness, "owner", "C");
    const started = (await rpc("tasks", {
      thread: "owner",
      board: B.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Start first" },
    })) as { run: string };
    await vi.waitFor(async () => {
      expect(
        workspace.parse(
          await rpc("workspace", { thread: "owner", board: B.id }),
        ).tasks[0]?.bound,
      ).toBe(true);
    });
    await expect(
      rpc("deleteBoard", { thread: "owner", board: B.id }),
    ).rejects.toThrow(/Stop active tasks/);
    await rpc("tasks", {
      thread: "owner",
      board: B.id,
      request: crypto.randomUUID(),
      command: { action: "stop", run: started.run },
    });
    await rpc("deleteBoard", { thread: "owner", board: B.id });
    // The worker role survives map and run deletion even without an active run.
    await current.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "worker0", projectId: "p1" }),
    });
    current = await current.harness.lifecycle.reload(plugin);
    const Cid = (
      (await current.harness.behavior.callRpc("boards", "owner")) as {
        id: string;
      }[]
    )[0].id;
    await expect(
      current.harness.behavior.callRpc("patch", {
        thread: "worker0",
        board: Cid,
        edit: { rev: 0, nodes: [node("late")] },
      }),
    ).rejects.toThrow(/Delegated Flux threads/);
    await expect(
      current.harness.behavior.callRpc("remember", {
        thread: "worker0",
        board: Cid,
        entry: {
          title: "Late",
          body: "Body",
          source: "synthetic",
          targets: [],
        },
      }),
    ).rejects.toThrow(/Delegated Flux threads/);
    const cli = await current.harness.behavior.runCli(
      ["patch", Cid, '{"rev":0,"title":"As ordinary"}'],
      { threadId: "worker0" },
    );
    expect(cli.exitCode).toBe(1);
    expect(
      current.bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM worker_roles WHERE thread=?")
        .get("worker0"),
    ).toEqual({ n: 1 });
  } finally {
    await current.harness.lifecycle.dispose();
  }
});
