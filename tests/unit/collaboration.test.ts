import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import { sceneStore } from "../../src/server/history";
import { bounds, overlaps } from "../../src/shared/layout/geometry";
import type { Item } from "../../src/shared/scene";

const node = (id: string, x = 0): Item => ({
  kind: "service",
  id,
  title: id,
  x,
  y: 0,
  color: "ice",
});
const map = "parent";
function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "flux" });
  return {
    store: sceneStore(bb.storage),
    dispose: harness.lifecycle.dispose,
    db: bb.storage.database(),
  };
}
test("a move and rename on the same base survive, two moves conflict, and a selective undo preserves unrelated work", async () => {
  const { store: s, dispose } = setup();
  try {
    const a = node("one");
    s.commit(map, { rev: 0, nodes: [a] });
    s.commit(map, { rev: 1, move: [{ id: a.id, x: 300, y: 0 }] });
    const result = s.commit(
      map,
      { rev: 1, nodes: [{ ...a, title: "renamed" }] },
      { actor: "voice" },
    );
    expect(result.nodes[0]).toMatchObject({ title: "renamed", x: 300 });
    expect(() =>
      s.commit(map, { rev: 1, move: [{ id: a.id, x: 0, y: 35 }] }),
    ).toThrow(/position/);
    expect(s.read(map).rev).toBe(3);
    expect(s.changes(map)[0]).toMatchObject({
      actor: "voice",
      ids: ["one"],
      rev: 3,
    });
    const reverted = s.commit(map, { rev: 3, direction: "undo", target: 2 });
    expect(reverted.nodes).toEqual([{ ...a, title: "renamed" }]);
    expect(s.commit(map, { rev: 4, direction: "undo" }).nodes).toEqual(
      result.nodes,
    );
    expect(s.at(map, 1).nodes).toEqual([a]);
  } finally {
    await dispose();
  }
});
test("late deletes and selective undo respect dependencies, including a new annotation", async () => {
  const { store: s, dispose } = setup();
  try {
    s.commit(map, { rev: 0, nodes: [node("one")] });
    s.commit(map, {
      rev: 1,
      nodes: [node("two", 400)],
      links: [{ id: "edge", from: "one", to: "two" }],
    });
    expect(() => s.commit(map, { rev: 1, drop: ["one"] })).toThrow(/edge/);
    expect(() =>
      s.commit(map, { rev: 2, direction: "undo", target: 1 }),
    ).toThrow(/edge/);
    s.commit(map, {
      rev: 2,
      addAnnotations: [
        {
          id: "ink",
          level: "",
          cases: [],
          parts: [{ kind: "ring", target: "two" }],
        },
      ],
    });
    expect(() => s.commit(map, { rev: 2, drop: ["two"] })).toThrow(/changed/);
    expect(s.read(map).rev).toBe(3);
    expect(s.read(map).annotations).toHaveLength(1);
  } finally {
    await dispose();
  }
});
test("two automatic insertions into the same empty space separate the second component as a unit", async () => {
  const { store: s, dispose } = setup();
  try {
    s.commit(map, { rev: 0, nodes: [node("first")] });
    expect(() => s.commit(map, { rev: 0, nodes: [node("conflict")] })).toThrow(
      /overlaps/,
    );
    const result = s.commit(map, {
      rev: 0,
      nodes: [node("a"), node("b", 400)],
      automatic: ["a", "b"],
      links: [{ id: "ab", from: "a", to: "b" }],
    });
    const [first, a, b] = result.nodes;
    expect(first).toEqual(node("first"));
    expect(overlaps(bounds(a), bounds(first))).toBe(false);
    expect(overlaps(bounds(b), bounds(first))).toBe(false);
    expect(b.x - a.x).toBe(400);
    expect(
      s.commit(map, { rev: 2, direction: "undo", target: 1 }).nodes,
    ).toEqual([a, b]);
  } finally {
    await dispose();
  }
});
test("only the current active worker can commit, including after stop or a follow-up", async () => {
  const { store: s, db, dispose } = setup();
  try {
    const writer = {
      actor: "bb:child",
      run: "r",
      project: "p",
      worker: "child",
    };
    const insert = db.prepare(
      "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state) VALUES(?,'parent',?,'p','child','test','[]',1,'running')",
    );
    insert.run("r", "one");
    s.commit(map, { rev: 0, nodes: [node("first")] }, writer);
    const late = () =>
      s.commit(map, { rev: 1, nodes: [node("late", 500)] }, writer);
    db.prepare("UPDATE runs SET state='stopping'").run();
    expect(late).toThrow(/active/);
    insert.run("next", "two");
    expect(late).toThrow(/active/);
    expect(s.read(map).nodes).toEqual([node("first")]);
  } finally {
    await dispose();
  }
});

import { planEdit } from "../../src/shared/edit";
import { place } from "../../src/shared/layout/place";
import { layoutPlan } from "../../src/shared/layout/plan";
import { type GraphEdit, patch, type Scene } from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";

function proposed(base: Scene, edit: GraphEdit) {
  const v = mapView(base, undefined);
  return patch.parse(
    planEdit(base, v, undefined, edit, place(layoutPlan(v, edit))).patch,
  );
}
test("a stale placement follows the live anchor, preserves relative sides and exact coordinates, and undoes once", async () => {
  const { store: s, dispose } = setup();
  try {
    const base = s.commit(map, { rev: 0, nodes: [node("api")] });
    const edit: GraphEdit = {
      action: "update",
      nodes: [
        { id: "cache", kind: "service", title: "Cache", color: "ice" },
        {
          id: "db",
          kind: "service",
          title: "DB",
          color: "ice",
          placement: { relativeTo: "api", side: "below" },
        },
        {
          id: "manual",
          kind: "service",
          title: "Manual",
          color: "ice",
          placement: { x: -1300, y: 40 },
        },
      ],
      links: [{ id: "lookup", from: "api", to: "cache" }],
    };
    const request = proposed(base, edit);
    const live = s.commit(map, {
      rev: 1,
      move: [{ id: "api", x: 1800, y: 620 }],
    });
    const expected = proposed(live, edit);
    const saved = s.commit(map, request, { actor: "voice" });
    expect(saved.nodes.slice(1)).toEqual(expected.nodes);
    expect(saved.nodes[1].x).toBeGreaterThan(1800);
    expect(saved.nodes[2].y).toBeGreaterThan(620);
    expect(saved.nodes[3]).toMatchObject({ x: -1300, y: 40 });
    expect(s.changes(map)[0].ids).toEqual(["cache", "db", "manual", "lookup"]);
    expect(s.commit(map, { rev: 3, direction: "undo" }).nodes).toEqual(
      live.nodes,
    );
    expect(s.commit(map, { rev: 4, direction: "redo" }).nodes).toEqual(
      saved.nodes,
    );
  } finally {
    await dispose();
  }
});
test("stale placement cannot use a deleted anchor or stretch a saved fragment", async () => {
  const { store: s, dispose } = setup();
  try {
    const base = s.commit(map, { rev: 0, nodes: [node("api")] });
    const relative = proposed(base, {
      action: "update",
      nodes: [
        {
          id: "db",
          kind: "service",
          title: "DB",
          color: "ice",
          placement: { relativeTo: "api", side: "right" },
        },
      ],
    });
    s.commit(map, { rev: 1, drop: ["api"] });
    expect(() => s.commit(map, relative)).toThrow(/Conflict at api/);
    const restored = s.commit(map, { rev: 2, direction: "undo" });
    const fragment = proposed(restored, {
      action: "update",
      nodes: ["a", "b"].map((id) => ({
        id,
        kind: "service",
        title: id,
        color: "ice",
      })),
      groups: [
        [
          { id: "a", x: 0, y: 0 },
          { id: "b", x: 600, y: 340 },
        ],
      ],
      links: [{ id: "to-a", from: "api", to: "a" }],
    });
    s.commit(map, { rev: 3, move: [{ id: "api", x: -2300, y: 70 }] });
    const [api, a, b] = s.commit(map, fragment).nodes;
    expect(a.x).toBeGreaterThan(api.x);
    expect(a.x).toBeLessThan(0);
    expect([b.x - a.x, b.y - a.y]).toEqual([600, 340]);
  } finally {
    await dispose();
  }
});
