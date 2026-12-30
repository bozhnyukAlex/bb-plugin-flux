import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import * as diagnostics from "../../src/shared/layout/diagnostics";
import { overlaps } from "../../src/shared/layout/geometry";
import { frameBox, frames } from "../../src/shared/organize";
import { recording, traceRow } from "../../src/shared/trace";
import { workspace } from "../../src/shared/work";
import { createMap } from "../maps";

const map = "source";
async function setup() {
  const agent = (id: string) =>
    makeThreadResponse({
      id,
      runtime: { displayStatus: "active", failure: null },
    });
  const children: ReturnType<typeof agent>[] = [];
  const prompts: string[] = [];
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        spawn: async ({ prompt }) => {
          prompts.push(String(prompt));
          const child = agent("child" + children.length);
          children.push(child);
          return child;
        },
        stop: async () => ({ ok: true }),
        list: async () => children,
        getPluginMetadata: async () => ({}),
      },
    },
  });
  plugin(bb);
  const { id: mapId } = await createMap(h, map);
  const tool = async (
    name: string,
    args: Record<string, unknown>,
    threadId = map,
    projectId = agent(map).projectId,
  ) => {
    const withBoard = "boardId" in args ? args : { ...args, boardId: mapId };
    const response = await h.behavior.callAgentTool("flux_" + name, withBoard, {
      threadId,
      projectId,
    });
    if (typeof response !== "string") throw Error("Unexpected tool reply");
    return JSON.parse(response);
  };
  return {
    mapId,
    h,
    tool,
    prompts,
    read: async () =>
      board.parse(
        await h.behavior.callRpc("read", { thread: map, board: mapId }),
      ),
  };
}

test("ordinary agent inspects the catalog and edits saved objects, links, groups and artwork with native tools", async () => {
  const { mapId, h, tool, read } = await setup();
  try {
    expect(await tool("canvas", { action: "inspect" })).toMatchObject({
      boardId: mapId,
      rev: 0,
      nodes: [],
    });
    expect(
      await tool("canvas", { action: "describe", option: "database" }),
    ).toMatchObject({ id: "database" });
    expect(
      (await tool("canvas", { action: "search", option: "" })).matches,
    ).toContainEqual(expect.objectContaining({ id: "gateway" }));
    await expect(
      tool("edit_graph", { nodes: [{ id: "node", template: "service" }] }),
    ).rejects.toThrow(/rev/);
    await expect(
      tool("canvas", { action: "inspect", boardId: "another" }),
    ).rejects.toThrow();
    const graph = {
      rev: 0,
      group: "Auth",
      nodes: [
        { id: "client", title: "Client", template: "screen" },
        { id: "api", title: "API", template: "gateway" },
      ],
    };
    await expect(
      tool("edit_graph", {
        ...graph,
        links: [{ id: "bad", from: "api", to: "missing" }],
      }),
    ).rejects.toThrow();
    expect((await read()).rev).toBe(0);
    const result = await tool("edit_graph", {
      ...graph,
      links: [{ id: "request", from: "client", to: "api" }],
    });
    const id = result.nodes[1].id;
    expect(result).toMatchObject({ rev: 1, links: [{ to: id }] });
    await tool("update_objects", {
      rev: 1,
      objects: [{ id, title: "Gateway" }],
    });
    expect(
      await tool("canvas", { action: "inspect", option: id }),
    ).toMatchObject({ node: { id, title: "Gateway", group: "Auth" } });
    await tool("organize", { rev: 2, action: "hide", ids: ["request"] });
    expect(await tool("canvas", { action: "inspect" })).toMatchObject({
      hidden: ["request"],
    });
    await tool("annotate", {
      rev: 3,
      action: "put",
      groups: ["ring"],
      parts: [{ kind: "ring", target: id }],
    });
    await tool("draw_vector", {
      rev: 4,
      action: "put",
      groups: ["illustration"],
      parts: [
        {
          kind: "vector",
          target: id,
          side: "auto",
          mode: "explanation",
          title: "Signal",
          width: 160,
          height: 120,
          layers: [
            {
              id: "signal",
              shapes: [{ type: "circle", r: 22, fill: "accent" }],
            },
          ],
        },
      ],
    });
    expect((await read()).annotations).toMatchObject([
      { id: "ring" },
      { id: "illustration", parts: [{ x: expect.any(Number) }] },
    ]);
    await tool("edit_graph", { rev: 5, drop: [id] });
    expect((await read()).annotations ?? []).toHaveLength(0);
    expect(
      await h.behavior.callRpc("changes", { thread: map, board: mapId }),
    ).toMatchObject(Array.from({ length: 6 }, () => ({ actor: "bb:" + map })));
  } finally {
    await h.lifecycle.dispose();
  }
});

test("a worker shares the first path with voice and expands a manually moved node before closing the run", async () => {
  const { mapId, h, tool, prompts, read } = await setup();
  const rpc = h.behavior.callRpc;
  try {
    const prompt = "Show how the client reaches the API, then open the API.";
    const { run } = (await rpc("tasks", {
      thread: map,
      board: mapId,
      request: crypto.randomUUID(),
      command: { action: "start", prompt },
    })) as { run: string };
    const [instructions, marker, , , goal] = prompts[0].split("\n\n");
    expect(instructions).toMatch(
      /Flux skill.*first verified relationship.*flux_publish/,
    );
    expect(marker).toContain(run);
    expect(goal).toBe(prompt);

    const worker = (name: string, args: object) =>
      tool(name, { run, ...args }, "child0");
    const { rev } = await worker("canvas", { action: "inspect" });
    const first = await worker("edit_graph", {
      rev,
      nodes: [
        { id: "client", template: "screen", title: "Client" },
        { id: "api", template: "service", title: "API" },
      ],
      links: [{ id: "request", from: "client", to: "api" }],
    });
    const api = first.links[0].to;
    const entry = {
      title: "Request",
      body: "The client calls the API.",
      source: "client.ts",
      targets: first.ids,
    };
    const { id: materialId } = await worker("publish", { final: false, entry });
    expect(
      workspace.parse(await rpc("workspace", { thread: map, board: mapId }))
        .tasks,
    ).toMatchObject([{ run, materialId }]);
    expect(
      await rpc("memory", {
        thread: map,
        board: mapId,
        command: { action: "read", id: materialId },
      }),
    ).toMatchObject({
      items: [{ run, final: false, targets: first.ids }],
      body: entry.body,
    });
    expect((await read()).rev).toBe(first.rev);

    await rpc("patch", {
      thread: map,
      board: mapId,
      edit: { rev: first.rev, move: [{ id: api, x: 900, y: 120 }] },
    });
    const inside = await worker("canvas", { action: "inspect", level: api });
    const edit = {
      rev: inside.rev,
      level: api,
      nodes: [{ id: "router", template: "service", title: "Router" }],
    };
    const next = await worker("edit_graph", edit);
    expect(next.layout).toMatchObject({
      level: api,
      status: "clear",
      basis: "saved",
    });
    expect(await worker("canvas", { action: "review" })).toMatchObject({
      boardId: mapId,
      rev: next.rev,
      layout: { levels: 2, total: 0 },
    });
    await worker("publish", {
      final: true,
      entry: {
        ...entry,
        body: "Requests reach the router.",
        targets: next.ids,
      },
    });
    await expect(
      worker("edit_graph", { ...edit, rev: next.rev }),
    ).rejects.toThrow(/active run/);
    expect((await read()).nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: api, x: 900, y: 120 }),
        expect.objectContaining({ parent: api, title: "Router" }),
      ]),
    );
  } finally {
    await h.lifecycle.dispose();
  }
});

test("two workers share the source with a person and ordinary BB agent, stop blocks stale writes without undoing other work", async () => {
  const { mapId, h, tool, read } = await setup();
  const task = async (command: object) =>
    (await h.behavior.callRpc("tasks", {
      thread: map,
      board: mapId,
      command,
      request: crypto.randomUUID(),
    })) as { run: string };
  try {
    const a = await task({ action: "start", prompt: "auth" }),
      b = await task({ action: "start", prompt: "cache" });
    const edit = (group: string, run?: string) => ({
      rev: 0,
      group,
      run,
      nodes: [{ id: "node", title: group, template: "service" }],
    });
    expect(await h.behavior.callRpc("boardFor", "child0")).toBeNull();
    expect(await h.behavior.callRpc("boardFor", "other")).toBeNull();
    await expect(tool("edit_graph", edit("No run"), "child0")).rejects.toThrow(
      /active run/,
    );
    await expect(
      tool("edit_graph", edit("Wrong run", b.run), "child0"),
    ).rejects.toThrow(/active run/);
    await expect(
      tool("edit_graph", edit("Wrong project", a.run), "child0", "other"),
    ).rejects.toThrow(/active run/);
    const [auth, cache] = await Promise.all([
      tool("edit_graph", edit("Auth", a.run), "child0"),
      tool("edit_graph", edit("Cache", b.run), "child1"),
      tool("edit_graph", edit("Shared")),
      h.behavior.callRpc("patch", {
        thread: map,
        board: mapId,
        edit: { rev: 0, title: "System" },
      }),
    ]);
    const areas = frames((await read()).nodes).map(frameBox);
    expect(areas).toHaveLength(3);
    for (const a of areas)
      for (const b of areas) if (a !== b) expect(overlaps(a, b)).toBe(false);
    expect((await read()).title).toBe("System");
    expect(
      await tool("canvas", { action: "inspect", run: b.run }, "child1"),
    ).toMatchObject({ boardId: mapId, rev: 4 });
    expect(
      workspace.parse(
        await h.behavior.callRpc("workspace", { thread: map, board: mapId }),
      ).tasks,
    ).toContainEqual(
      expect.objectContaining({ run: a.run, targets: auth.ids }),
    );
    await task({ action: "stop", run: a.run });
    await expect(
      tool("edit_graph", edit("Late", a.run), "child0"),
    ).rejects.toThrow(/active run/);
    await expect(
      h.behavior.runCli(["patch", mapId, '{"rev":4,"title":"Late"}'], {
        threadId: "child0",
      }),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/CLI patch is not available/),
    });
    await tool(
      "update_objects",
      {
        rev: 4,
        run: b.run,
        objects: [{ id: cache.nodes[0].id, title: "Redis" }],
      },
      "child1",
    );
    const history = (await h.behavior.callRpc("changes", {
      thread: map,
      board: mapId,
    })) as { rev: number; actor: string }[];
    await h.behavior.callRpc("history", {
      thread: map,
      board: mapId,
      edit: {
        rev: 5,
        direction: "undo",
        target: history.find((h) => h.actor === "bb:child0")!.rev,
      },
    });
    const final = await read();
    expect(final.nodes.map((n) => n.title).sort()).toEqual(["Redis", "Shared"]);
    expect(final.title).toBe("System");
    expect(await h.behavior.callRpc("boardFor", "child0")).toBeNull();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("native calls join the shared board trace by operation and run, including failed and stopped edits", async () => {
  const { mapId, h, tool, read } = await setup();
  const rpc = h.behavior.callRpc;
  try {
    const { run } = (await rpc("tasks", {
      thread: map,
      board: mapId,
      request: crypto.randomUUID(),
      command: { action: "start", prompt: "Inspect auth" },
    })) as { run: string };
    const { session } = recording.parse(
      await rpc("startTrace", {
        thread: map,
        board: mapId,
        panel: crypto.randomUUID(),
      }),
    );
    const key = { thread: map, board: mapId, session };
    await tool("canvas", { action: "search", option: "input" });
    await tool(
      "edit_graph",
      {
        rev: 0,
        run,
        nodes: [
          {
            id: "field",
            template: "input",
            placement: { x: 0, y: 0 },
            inputs: [{ name: "v", value: "private value" }],
          },
          { id: "cover", template: "service", placement: { x: 0, y: 0 } },
        ],
      },
      "child0",
    );
    await expect(
      tool(
        "update_objects",
        { run, rev: 1, objects: [{ id: "missing", title: "bad" }] },
        "child0",
      ),
    ).rejects.toThrow();
    await rpc("tasks", {
      thread: map,
      board: mapId,
      request: crypto.randomUUID(),
      command: { action: "stop", run },
    });
    await expect(
      tool("canvas", { run, action: "inspect" }, "child0"),
    ).rejects.toThrow();
    await rpc("stopTrace", key);
    const rows = traceRow.array().parse(await rpc("trace", key));
    const saved = rows.find((t) => t.name === "map.saved")!;
    expect(saved).toMatchObject({
      run,
      worker: "child0",
      operation: expect.any(String),
    });
    expect(
      rows.filter((t) => t.operation === saved.operation).map((t) => t.name),
    ).toEqual(["bb.toolRequest", "map.saved", "bb.toolResult"]);
    expect(rows).toContainEqual(
      expect.objectContaining({
        name: "bb.toolResult",
        worker: map,
        run: null,
      }),
    );
    expect(rows.filter((t) => t.level === "error").map((t) => t.name)).toEqual([
      "bb.toolResult",
      "bb.toolRejected",
    ]);
    const data = await Promise.all(
      rows.map(({ seq }) => rpc("traceEvent", { ...key, seq })),
    );
    expect(JSON.stringify(data)).not.toContain("private value");
    expect(data).toContainEqual(
      expect.objectContaining({
        name: "bb.toolResult",
        run,
        level: "warning",
        operation: saved.operation,
        summary: expect.stringContaining("layout 1 new node_overlap"),
        data: expect.objectContaining({
          rev: 1,
          output: expect.objectContaining({
            layout: expect.objectContaining({ total: 1 }),
          }),
        }),
      }),
    );
    await expect(
      rpc("sessions", { thread: "child0", board: mapId }),
    ).rejects.toThrow(/Select this map/);
    await tool("canvas", { action: "inspect" });
    expect(await rpc("trace", key)).toEqual(rows);
    expect((await read()).rev).toBe(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("review is scoped, compact and compares edits to the live revision through hide, undo and deletion", async () => {
  const { mapId, h, tool, read } = await setup();
  const rpc = h.behavior.callRpc;
  try {
    const parent = (
      await tool("edit_graph", {
        rev: 0,
        nodes: [{ id: "scope", template: "service", title: "Parent" }],
      })
    ).ids[0];
    const nested = await tool("edit_graph", {
      rev: 1,
      level: parent,
      nodes: ["left", "right"].map((id) => ({
        id,
        template: "service",
        title: "private title",
        placement: { x: 42, y: 17 },
      })),
    });
    const ids = [...nested.ids].sort();
    const overlap = { kind: "node_overlap", ids, severity: "error" };
    expect(nested.layout).toMatchObject({
      level: parent,
      rev: 2,
      total: 1,
      changes: [{ ...overlap, change: "new" }],
    });
    const before = await read();
    const full = await tool("canvas", { action: "review" });
    expect(full).toMatchObject({
      rev: 2,
      layout: { levels: 2, total: 1, issues: [{ ...overlap, level: parent }] },
    });
    expect(JSON.stringify(full)).not.toContain("private title");
    const scoped = await tool("canvas", {
      action: "review",
      level: parent,
      viewport: { width: 180, height: 240 },
    });
    expect(scoped.layout).toMatchObject({
      basis: "saved",
      levels: 1,
      total: 1,
      fitScale: expect.any(Number),
    });
    expect(await read()).toEqual(before);
    // A worker who started before the other insert must not claim its overlap.
    const extra = await tool("edit_graph", {
      rev: 1,
      level: parent,
      nodes: [
        { id: "third", template: "service", placement: { x: 750, y: 0 } },
      ],
    });
    expect(extra.layout).toMatchObject({ rev: 3, total: 1, changes: [] });
    const hidden = await tool("organize", {
      rev: 3,
      level: parent,
      action: "hide",
      ids: [ids[0]],
    });
    expect(hidden.layout).toMatchObject({
      total: 0,
      changes: [{ ...overlap, change: "resolved" }],
    });
    await rpc("history", {
      thread: map,
      board: mapId,
      edit: { rev: 4, direction: "undo" },
    });
    expect(await tool("canvas", { action: "review" })).toMatchObject({
      rev: 5,
      layout: { total: 1 },
    });
    await rpc("patch", {
      thread: map,
      board: mapId,
      edit: { rev: 5, move: [{ id: ids[1], x: 400, y: 0 }] },
    });
    expect(await tool("canvas", { action: "review" })).toMatchObject({
      rev: 6,
      layout: { total: 0 },
    });
    const removed = await tool("edit_graph", {
      rev: 6,
      level: parent,
      drop: [ids[1]],
    });
    expect(removed.layout).toMatchObject({ total: 0, changes: [] });
    await tool("organize", { rev: 7, action: "hide", ids: [parent] });
    await expect(
      tool("canvas", { action: "review", level: parent }),
    ).rejects.toThrow("visible parent");
    expect((await tool("canvas", { action: "review" })).layout.levels).toBe(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("failed diagnostics leave a native edit committed exactly once", async () => {
  const { h, tool, read } = await setup();
  const fail = vi.spyOn(diagnostics, "diagnose").mockImplementationOnce(() => {
    throw Error("private diagnostic detail");
  });
  try {
    const saved = await tool("edit_graph", {
      rev: 0,
      nodes: [{ id: "node", template: "service" }],
    });
    expect(saved).toMatchObject({ rev: 1, layout: { status: "unavailable" } });
    expect(JSON.stringify(saved)).not.toContain("private diagnostic detail");
    expect((await read()).nodes).toHaveLength(1);
    expect(await tool("canvas", { action: "review" })).toMatchObject({
      rev: 1,
      layout: { status: "clear" },
    });
  } finally {
    fail.mockRestore();
    await h.lifecycle.dispose();
  }
});

test("flux_organize layout moves only the chosen area, keeps its center and is idempotent", async () => {
  const { mapId, h, tool, read } = await setup();
  try {
    const start = await tool("edit_graph", {
      rev: 0,
      nodes: ["a", "b", "c", "outside"].map((id, i) => ({
        id,
        template: "service",
        title: id,
        placement: { x: i === 3 ? 0 : 2800, y: 500 },
      })),
      links: [
        { id: "first", from: "a", to: "b" },
        { id: "second", from: "b", to: "c" },
      ],
    });
    const before = await read();
    const ids = start.nodes.slice(0, 3).map((n: { id: string }) => n.id);
    const command = { action: "layout", ids };
    const result = await tool("organize", { rev: start.rev, ...command });
    expect(result.layout.total).toBe(0);
    expect(result.ids.length).toBeGreaterThan(0);
    expect(result.ids.every((id: string) => ids.includes(id))).toBe(true);
    const after = await read();
    expect(after.links).toEqual(before.links);
    expect(after.nodes[3]).toEqual(before.nodes[3]);
    expect(after.nodes[0].x).toBeLessThan(after.nodes[1].x);
    expect(after.nodes[1].x).toBeLessThan(after.nodes[2].x);
    expect(after.nodes[1].x).toBe(2800);
    const repeated = await tool("organize", {
      rev: result.rev,
      action: "layout",
      ids: [...ids].reverse(),
    });
    expect(repeated).toMatchObject({ rev: result.rev, ids: [] });
    await expect(
      tool("organize", {
        rev: result.rev,
        action: "layout",
        ids: [ids[0], ids[0]],
      }),
    ).rejects.toThrow(/distinct/);
    await expect(
      tool("organize", { rev: result.rev, action: "layout", ids: ["missing"] }),
    ).rejects.toThrow(/visible/);
    await h.behavior.callRpc("history", {
      thread: map,
      board: mapId,
      edit: { rev: result.rev, direction: "undo" },
    });
    expect((await read()).nodes).toEqual(before.nodes);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("native drawings on a child level are created, edited and removed with level preserved", async () => {
  const { tool, read, h } = await setup();
  try {
    const root = await tool("edit_graph", {
      rev: 0,
      nodes: [
        { id: "parent", template: "service", title: "Parent" },
        {
          id: "sibling",
          template: "service",
          title: "Sibling",
          placement: { x: 400, y: 0 },
        },
      ],
    });
    const parent = root.nodes.find(
      (node: { title: string }) => node.title === "Parent",
    ).id;
    const sibling = root.nodes.find(
      (node: { title: string }) => node.title === "Sibling",
    ).id;
    const nested = await tool("edit_graph", {
      rev: 1,
      level: parent,
      nodes: [
        {
          id: "left",
          template: "service",
          title: "Left",
          placement: { x: 0, y: 0 },
        },
        {
          id: "right",
          template: "service",
          title: "Right",
          placement: { x: 320, y: 0 },
        },
      ],
    });
    const child = nested.nodes.find(
      (node: { title: string }) => node.title === "Left",
    ).id;
    const created = await tool("annotate", {
      rev: 2,
      level: parent,
      action: "put",
      groups: ["g1"],
      parts: [{ kind: "ring", target: child }],
    });
    expect(created).toMatchObject({ rev: 3, ids: ["g1"] });
    expect((await read()).annotations).toEqual([
      expect.objectContaining({
        id: "g1",
        level: parent,
        parts: [expect.objectContaining({ target: child })],
      }),
    ]);
    const edited = await tool("annotate", {
      rev: 3,
      level: parent,
      action: "edit",
      groups: ["g1"],
      parts: [],
      changes: [{ path: "0.color", value: "#00FF00" }],
    });
    expect(edited).toMatchObject({ rev: 4, ids: ["g1"] });
    expect((await read()).annotations?.[0].parts[0]).toMatchObject({
      color: "#00FF00",
    });
    const removed = await tool("annotate", {
      rev: 4,
      level: parent,
      action: "remove",
      groups: ["g1"],
      parts: [],
    });
    expect(removed).toMatchObject({ rev: 5, ids: ["g1"] });
    expect((await read()).annotations).toBeUndefined();
    await expect(
      tool("annotate", {
        rev: 5,
        level: parent,
        action: "put",
        groups: ["g2"],
        parts: [{ kind: "ring", target: sibling }],
      }),
    ).rejects.toThrow();
    expect(await read()).toMatchObject({ rev: 5 });
  } finally {
    await h.lifecycle.dispose();
  }
});
