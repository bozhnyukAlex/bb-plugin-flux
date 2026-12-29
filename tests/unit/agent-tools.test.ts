import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { overlaps } from "../../src/shared/layout/geometry";
import { frameBox, frames } from "../../src/shared/organize";
import { workspace } from "../../src/shared/work";

const map = "source";
function setup() {
  const agent = (id: string) =>
    makeThreadResponse({
      id,
      runtime: { displayStatus: "active", failure: null },
    });
  const children: ReturnType<typeof agent>[] = [];
  const { bb, harness: h } = createFakePluginHost({
    pluginId: "flux",
    agentSkillIds: ["flux"],
    sdk: {
      threads: {
        get: async ({ threadId }) => agent(threadId),
        spawn: async () => {
          const child = agent("child" + children.length);
          children.push(child);
          return child;
        },
        stop: async () => ({ ok: true }),
        list: async () => children,
      },
    },
  });
  plugin(bb);
  const tool = async (
    name: string,
    args: object,
    threadId = map,
    projectId = agent(map).projectId,
  ) => {
    const response = await h.behavior.callAgentTool("flux_" + name, args, {
      threadId,
      projectId,
    });
    if (typeof response !== "string") throw Error("Unexpected tool reply");
    return JSON.parse(response);
  };
  return {
    h,
    tool,
    read: async () => board.parse(await h.behavior.callRpc("read", map)),
  };
}

test("ordinary agent inspects the catalog and edits saved objects, links, groups and artwork with native tools", async () => {
  const { h, tool, read } = setup();
  try {
    expect(await tool("canvas", { action: "inspect" })).toMatchObject({
      board: map,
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
      tool("canvas", { action: "inspect", board: "another" }),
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
      await h.behavior.callRpc("changes", { threadId: map }),
    ).toMatchObject(Array.from({ length: 6 }, () => ({ actor: "bb:" + map })));
  } finally {
    await h.lifecycle.dispose();
  }
});

test("two workers share the source with a person and ordinary BB agent, stop blocks stale writes without undoing other work", async () => {
  const { h, tool, read } = setup();
  const task = async (command: object) =>
    (await h.behavior.callRpc("tasks", {
      board: map,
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
    expect(await h.behavior.callRpc("boardFor", "child0")).toBe(map);
    expect(await h.behavior.callRpc("boardFor", "other")).toBe("other");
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
        threadId: map,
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
    ).toMatchObject({ board: map, rev: 4 });
    expect(
      workspace.parse(await h.behavior.callRpc("workspace", map)).tasks,
    ).toContainEqual(
      expect.objectContaining({ run: a.run, targets: auth.ids }),
    );
    await task({ action: "stop", run: a.run });
    await expect(
      tool("edit_graph", edit("Late", a.run), "child0"),
    ).rejects.toThrow(/active run/);
    await expect(
      h.behavior.runCli(["patch", '{"rev":4,"title":"Late"}'], {
        threadId: "child0",
      }),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/native Flux/),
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
      threadId: map,
    })) as { rev: number; actor: string }[];
    await h.behavior.callRpc("history", {
      threadId: map,
      edit: {
        rev: 5,
        direction: "undo",
        target: history.find((h) => h.actor === "bb:child0")!.rev,
      },
    });
    const final = await read();
    expect(final.nodes.map((n) => n.title).sort()).toEqual(["Redis", "Shared"]);
    expect(final.title).toBe("System");
    expect(await h.behavior.callRpc("boardFor", "child0")).toBe(map);
  } finally {
    await h.lifecycle.dispose();
  }
});
