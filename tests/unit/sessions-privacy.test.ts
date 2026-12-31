import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { recording, traceRow } from "../../src/shared/trace";
import { createMap, threadSdk } from "../maps";

function setup(projects: Record<string, string>) {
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
        const child = makeThreadResponse({
          id: "worker",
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
  return { ...host, h: host.harness, children };
}

test("sessions belong to the map: linked threads read them, thread deletion keeps them and Delete erases PNG/data", async () => {
  const projects = { t1: "p1", t2: "p1", free: "p1", foreign: "p2" };
  const { bb, h } = setup(projects);
  const call = h.behavior.callRpc;
  try {
    const A = await createMap(h, "t1", "A");
    // A linked thread can be bound manually to the same map.
    await call("openBoard", { thread: "t2", board: A.id });
    const panel = crypto.randomUUID();
    const binding = recording.parse(
      await call("startTrace", { thread: "t1", board: A.id, panel }),
    );
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const key = { thread: "t1", board: A.id, session: binding.session };
    await call("record", {
      thread: "t1",
      ...binding,
      name: "frame",
      order: 1,
      at: 1,
      data: {},
      level: "info",
      png,
    });
    // Linked thread, CLI and panel can read the same recording and PNG.
    expect(await call("sessions", { thread: "t2", board: A.id })).toHaveLength(
      1,
    );
    expect(await call("trace", { ...key, thread: "t2" })).toHaveLength(2);
    expect(
      await call("traceImage", {
        thread: "t2",
        board: A.id,
        session: binding.session,
        seq: 2,
      }),
    ).toBe(png);
    const cli = await h.behavior.runCli(["sessions"], { threadId: "t2" });
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout!)).toHaveLength(1);
    // Same-project and foreign threads without a binding cannot read sessions,
    // even with the exact board ID.
    await expect(
      call("sessions", { thread: "free", board: A.id }),
    ).rejects.toThrow(/Select this map/);
    await expect(
      call("sessions", { thread: "foreign", board: A.id }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      call("trace", {
        thread: "free",
        board: A.id,
        session: binding.session,
      }),
    ).rejects.toThrow(/Select this map/);
    const cliFree = await h.behavior.runCli(["sessions"], {
      threadId: "free",
    });
    expect(cliFree.exitCode).toBe(1);

    await call("stopTrace", key);
    // Deleting the thread keeps the map, recordings and PNG.
    await h.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "t1", projectId: "p1" }),
    });
    expect(await call("sessions", { thread: "t2", board: A.id })).toHaveLength(
      1,
    );
    const tracePath = join(
      bb.storage.experimental_directory(),
      "traces",
      binding.session,
    );
    expect(existsSync(join(tracePath, "2.png"))).toBe(true);

    // Explicit Delete of the map erases recordings, events and PNG files.
    await call("deleteBoard", { thread: "t2", board: A.id });
    const db = bb.storage.database();
    expect(
      db
        .prepare("SELECT count(*) AS n FROM recordings WHERE board=?")
        .get(A.id),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM trace_events WHERE session=?")
        .get(binding.session),
    ).toEqual({ n: 0 });
    expect(existsSync(tracePath)).toBe(false);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("trace events from another map never enter A's recording, including rejected calls and raw arguments", async () => {
  const projects = { t1: "p1", t2: "p1", worker: "p1", foreign: "p2" };
  const { h } = setup(projects);
  const rpc = h.behavior.callRpc;
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    // Record A; B also has its own recording to show events route by map.
    const traceA = recording.parse(
      await rpc("startTrace", {
        thread: "t1",
        board: A.id,
        panel: crypto.randomUUID(),
      }),
    );
    const traceB = recording.parse(
      await rpc("startTrace", {
        thread: "t2",
        board: B.id,
        panel: crypto.randomUUID(),
      }),
    );
    const { run } = (await rpc("tasks", {
      thread: "t1",
      board: A.id,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Work on A" },
    })) as { run: string };
    await vi.waitFor(async () => {
      const w = (await rpc("tasks", {
        thread: "t1",
        board: A.id,
        request: "list-probe",
        command: { action: "list" },
      })) as { tasks: { bound?: boolean }[] };
      expect(w.tasks[0]?.bound).toBe(true);
    });
    const marker = "SECRET_MARKER_ON_B_9281";
    const editedB = JSON.parse(
      String(
        await h.behavior.callAgentTool(
          "flux_edit_graph",
          {
            run,
            boardId: B.id,
            rev: 0,
            nodes: [
              {
                id: "bnode",
                template: "service",
                title: marker,
                placement: { x: 0, y: 0 },
              },
            ],
          },
          { threadId: "worker", projectId: "p1" },
        ),
      ),
    ) as { ids: string[] };
    await h.behavior.callAgentTool(
      "flux_publish",
      {
        run,
        boardId: B.id,
        final: false,
        entry: {
          title: marker,
          body: "B material body " + marker,
          source: "synthetic",
          targets: editedB.ids,
        },
      },
      { threadId: "worker", projectId: "p1" },
    );
    // Positive control: a real A edit and a worker list call are recorded.
    await h.behavior.callAgentTool(
      "flux_edit_graph",
      {
        run,
        boardId: A.id,
        rev: 0,
        nodes: [
          {
            id: "anode",
            template: "service",
            title: "A_CONTROL_MARKER",
            placement: { x: 0, y: 0 },
          },
        ],
      },
      { threadId: "worker", projectId: "p1" },
    );
    await h.behavior.callAgentTool(
      "flux_canvas",
      { action: "list", run },
      { threadId: "worker", projectId: "p1" },
    );
    await h.behavior.callAgentTool(
      "flux_canvas",
      { action: "list", boardId: B.id },
      { threadId: "t1", projectId: "p1" },
    );
    const rowsBeforeForeign = traceRow.array().parse(
      await rpc("trace", {
        thread: "t1",
        board: A.id,
        session: traceA.session,
      }),
    );
    expect(rowsBeforeForeign.map((row) => row.name)).toContain("bb.toolResult");
    // A rejected native call from another project must not change A's events,
    // even when it supplies A's exact board ID.
    await expect(
      h.behavior.callAgentTool(
        "flux_edit_graph",
        {
          boardId: A.id,
          rev: 0,
          nodes: [{ id: "foreign", template: "service", title: marker }],
        },
        { threadId: "foreign", projectId: "p2" },
      ),
    ).rejects.toThrow(/unavailable/);
    await expect(
      h.behavior.callAgentTool(
        "flux_canvas",
        { action: "inspect", boardId: A.id },
        { threadId: "foreign", projectId: "p2" },
      ),
    ).rejects.toThrow(/unavailable/);
    expect(
      traceRow.array().parse(
        await rpc("trace", {
          thread: "t1",
          board: A.id,
          session: traceA.session,
        }),
      ),
    ).toEqual(rowsBeforeForeign);
    // A rejected call for B must not appear in A either.
    await expect(
      h.behavior.callAgentTool(
        "flux_update_objects",
        {
          run,
          boardId: B.id,
          rev: 1,
          objects: [{ id: "missing", title: marker }],
        },
        { threadId: "worker", projectId: "p1" },
      ),
    ).rejects.toThrow();
    // A wrong-run call targeting B must not log its rejection in A.
    await expect(
      h.behavior.callAgentTool(
        "flux_edit_graph",
        {
          run: crypto.randomUUID(),
          boardId: B.id,
          rev: 0,
          nodes: [{ id: "wrong", template: "service", title: marker }],
        },
        { threadId: "worker", projectId: "p1" },
      ),
    ).rejects.toThrow();

    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: traceA.session,
    });
    await rpc("stopTrace", {
      thread: "t2",
      board: B.id,
      session: traceB.session,
    });
    const rowsA = traceRow.array().parse(
      await rpc("trace", {
        thread: "t1",
        board: A.id,
        session: traceA.session,
      }),
    );
    const detailA = await Promise.all(
      rowsA.map((r) =>
        rpc("traceEvent", {
          thread: "t1",
          board: A.id,
          session: traceA.session,
          seq: r.seq,
        }),
      ),
    );
    const rawA = JSON.stringify(detailA);
    expect(rawA).not.toContain(marker);
    expect(rawA).not.toContain(B.id);
    expect(rawA).not.toContain("bnode");
    expect(rawA).toContain("A_CONTROL_MARKER");
    expect(rowsA).toEqual(rowsBeforeForeign);
    const namesA = rowsA.map((r) => r.name);
    expect(namesA).toContain("bb.toolResult");
    expect(namesA).not.toContain("bb.toolRejected");
    expect(namesA).toEqual(
      expect.arrayContaining(["map.initial", "bb.request"]),
    );
    // B's own recording receives its tool activity and material.
    const rowsB = traceRow.array().parse(
      await rpc("trace", {
        thread: "t2",
        board: B.id,
        session: traceB.session,
      }),
    );
    const detailB = await Promise.all(
      rowsB.map((r) =>
        rpc("traceEvent", {
          thread: "t2",
          board: B.id,
          session: traceB.session,
          seq: r.seq,
        }),
      ),
    );
    expect(JSON.stringify(detailB)).toContain(marker);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("snapshot tickets target one visible panel map and reject stale or foreign replies", async () => {
  const projects = { t1: "p1", t2: "p1" };
  const { h } = setup(projects);
  const rpc = h.behavior.callRpc;
  const png = "iVBORw0KGgo=";
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    const panelA = crypto.randomUUID();
    const watchA = h.behavior.experimental_watchRpc("captureQueue", {
      input: { thread: "t1", board: A.id, panel: panelA, generation: 0 },
    });
    const pending = h.behavior.runCli(["snapshot"], { threadId: "t1" });
    let ticket: string[] = [];
    await vi.waitFor(async () => {
      ticket = (await rpc("captureQueue", {
        thread: "t1",
        board: A.id,
        panel: panelA,
        generation: 0,
      })) as string[];
      expect(ticket).toHaveLength(1);
    });
    // A ticket cannot be answered for another map or by an unbound thread.
    await expect(
      rpc("frame", {
        thread: "t1",
        board: B.id,
        panel: panelA,
        generation: 0,
        ticket: ticket[0],
        png,
      }),
    ).rejects.toThrow(/Select this map/);
    await expect(
      rpc("frame", {
        thread: "t2",
        board: A.id,
        panel: panelA,
        generation: 0,
        ticket: ticket[0],
        png,
      }),
    ).rejects.toThrow(/Select this map/);
    await rpc("frame", {
      thread: "t1",
      board: A.id,
      panel: panelA,
      generation: 0,
      ticket: ticket[0],
      png,
    });
    expect(await pending).toMatchObject({ exitCode: 0, stdout: png });
    // Switching the panel to B removes A's queue; old tickets and snapshots fail.
    watchA();
    await rpc("openBoard", { thread: "t1", board: B.id });
    const oldSnapshot = await h.behavior.runCli(["snapshot"], {
      threadId: "t1",
    });
    expect(oldSnapshot.exitCode).toBe(1);
    await expect(
      rpc("frame", {
        thread: "t1",
        board: A.id,
        panel: panelA,
        generation: 0,
        ticket: ticket[0],
        png,
      }),
    ).rejects.toThrow(/Select this map/);
    const panelB = crypto.randomUUID();
    h.behavior.experimental_watchRpc("captureQueue", {
      input: { thread: "t1", board: B.id, panel: panelB, generation: 1 },
    });
    const pendingB = h.behavior.runCli(["snapshot"], { threadId: "t1" });
    let ticketsB: string[] = [];
    await vi.waitFor(async () => {
      ticketsB = (await rpc("captureQueue", {
        thread: "t1",
        board: B.id,
        panel: panelB,
        generation: 1,
      })) as string[];
      expect(ticketsB).toHaveLength(1);
    });
    // A late ticket from A cannot answer B's request.
    await rpc("frame", {
      thread: "t1",
      board: B.id,
      panel: panelA,
      generation: 0,
      ticket: ticket[0],
      png,
    });
    await rpc("frame", {
      thread: "t1",
      board: B.id,
      panel: panelB,
      generation: 1,
      ticket: ticketsB[0],
      png,
    });
    expect(await pendingB).toMatchObject({ exitCode: 0, stdout: png });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("repeated owner stop is idempotent while unbound and foreign threads cannot probe ended recordings", async () => {
  const projects = { t1: "p1", t2: "p1", free: "p1", foreign: "p2" };
  const { h } = setup(projects);
  const call = h.behavior.callRpc;
  try {
    const A = await createMap(h, "t1", "A");
    const panel = crypto.randomUUID();
    const rec = recording.parse(
      await call("startTrace", { thread: "t1", board: A.id, panel }),
    );
    await call("stopTrace", {
      thread: "t1",
      board: A.id,
      session: rec.session,
      panel,
    });
    // Move the owner thread to B so A is no longer bound to it.
    await createMap(h, "t1", "B");
    await expect(
      call("stopTrace", {
        thread: "t1",
        board: A.id,
        session: rec.session,
        panel,
      }),
    ).resolves.toBeNull();
    const failure = async (thread: string, session: string) => {
      try {
        await call("stopTrace", {
          thread,
          board: A.id,
          session,
          panel: crypto.randomUUID(),
        });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    for (const thread of ["t2", "free", "foreign"]) {
      const ended = await failure(thread, rec.session);
      const missing = await failure(thread, crypto.randomUUID());
      expect(ended).toBeTruthy();
      expect(ended).toBe(missing);
    }
    await expect(
      call("stopTrace", {
        thread: "foreign",
        board: A.id,
        session: rec.session,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      call("stopTrace", {
        thread: "t2",
        board: A.id,
        session: rec.session,
        panel: crypto.randomUUID(),
      }),
    ).rejects.toThrow(/Select this map/);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("startTraceResult confirms only the matching active owner without leaking or creating recordings", async () => {
  const projects = { t1: "p1", t2: "p1", free: "p1", foreign: "p2" };
  const { bb, h } = setup(projects);
  const call = h.behavior.callRpc;
  try {
    const A = await createMap(h, "t1", "A");
    const panel = crypto.randomUUID();
    const rec = recording.parse(
      await call("startTrace", { thread: "t1", board: A.id, panel }),
    );
    const count = () =>
      bb.storage
        .database()
        .prepare("SELECT count(*) AS n FROM recordings")
        .get();
    await expect(
      call("startTraceResult", {
        thread: "t1",
        board: A.id,
        panel,
      }),
    ).resolves.toEqual(rec);
    for (const [thread, board, probe] of [
      ["t1", A.id, crypto.randomUUID()],
      ["t2", A.id, panel],
      ["free", A.id, panel],
      ["foreign", A.id, panel],
      ["t1", crypto.randomUUID(), panel],
    ] as const) {
      await expect(
        call("startTraceResult", { thread, board, panel: probe }),
      ).resolves.toBeNull();
    }
    expect(count()).toEqual({ n: 1 });
    // The owner still confirms its recording after a neighbour moves the thread.
    const B = await createMap(h, "t2", "B");
    const panel2 = crypto.randomUUID();
    const snapshot = (await call("boardState", {
      thread: "t1",
      panel: panel2,
    })) as { lease: number };
    await call("confirmPanel", {
      thread: "t1",
      panel: panel2,
      lease: snapshot.lease,
    });
    await call("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel: panel2,
    });
    expect(await call("boardFor", "t1")).toBe(B.id);
    await expect(
      call("startTraceResult", {
        thread: "t1",
        board: A.id,
        panel,
      }),
    ).resolves.toEqual(rec);
    await call("stopTrace", {
      thread: "t1",
      board: A.id,
      session: rec.session,
      panel,
    });
    await expect(
      call("startTraceResult", {
        thread: "t1",
        board: A.id,
        panel,
      }),
    ).resolves.toBeNull();
    expect(count()).toEqual({ n: 1 });
    expect(
      bb.storage
        .database()
        .prepare("SELECT ended FROM recordings WHERE id=?")
        .get(rec.session),
    ).toEqual({ ended: expect.any(Number) });
  } finally {
    await h.lifecycle.dispose();
  }
});

test("closing a panel stops only the recordings owned by that panel on the shared thread", async () => {
  const projects = { t1: "p1", t2: "p1" };
  const { bb, h } = setup(projects);
  const call = h.behavior.callRpc;
  try {
    const A = await createMap(h, "t1", "A");
    const B = await createMap(h, "t2", "B");
    await call("openBoard", { thread: "t1", board: A.id });
    const panel1 = crypto.randomUUID();
    const panel2 = crypto.randomUUID();
    const first = recording.parse(
      await call("startTrace", { thread: "t1", board: A.id, panel: panel1 }),
    );
    const snapshot = (await call("boardState", {
      thread: "t1",
      panel: panel2,
    })) as { lease: number };
    await call("confirmPanel", {
      thread: "t1",
      panel: panel2,
      lease: snapshot.lease,
    });
    await call("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel: panel2,
    });
    expect(await call("boardFor", "t1")).toBe(B.id);
    const second = recording.parse(
      await call("startTrace", { thread: "t1", board: B.id, panel: panel2 }),
    );
    const ended = (id: string) =>
      (
        bb.storage
          .database()
          .prepare("SELECT ended FROM recordings WHERE id=?")
          .get(id) as { ended: number | null }
      ).ended;
    await call("closePanel", { thread: "t1", panel: panel1 });
    expect(ended(first.session)).toEqual(expect.any(Number));
    expect(ended(second.session)).toBeNull();
    await call("closePanel", { thread: "t1", panel: panel2 });
    expect(ended(second.session)).toEqual(expect.any(Number));
  } finally {
    await h.lifecycle.dispose();
  }
});
