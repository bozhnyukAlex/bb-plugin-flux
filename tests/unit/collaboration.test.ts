import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import { createEditQueue } from "../../src/app/edit-queue";
import { sceneStore } from "../../src/server/history";
import { planEdit } from "../../src/shared/edit";
import { bounds, overlaps } from "../../src/shared/layout/geometry";
import { place } from "../../src/shared/layout/place";
import { layoutPlan } from "../../src/shared/layout/plan";
import {
  type GraphEdit,
  type Item,
  patch,
  type Scene,
} from "../../src/shared/scene";
import { mapView } from "../../src/shared/view";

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
test("undo waits for a local save even if the visible scene has no undo step yet", async () => {
  const { store, dispose } = setup();
  try {
    const enqueue = createEditQueue();
    const visible = store.state(map);
    const edit = { rev: 0, nodes: [node("local")] };
    const saved = store.commit(map, edit);
    let confirm!: () => void;
    const reply = new Promise<typeof saved>((resolve) => {
      confirm = () => resolve(saved);
    });
    const saving = enqueue(visible, edit, () => reply);
    const undo = enqueue(visible, "undo", async (base) => {
      if (!base.canUndo) return base;
      return store.commit(map, { rev: base.rev, direction: "undo" });
    });
    confirm();
    await saving;
    await expect(undo).resolves.toMatchObject({
      rev: 2,
      nodes: [],
      canRedo: true,
    });
  } finally {
    await dispose();
  }
});
test("rapid shortcuts follow confirmed history but stop at an unseen peer edit", async () => {
  const { store, dispose } = setup();
  try {
    const enqueue = createEditQueue();
    const first = node("first");
    const visible = store.commit(map, { rev: 0, nodes: [first] });
    const step = (direction: "undo" | "redo") =>
      enqueue(visible, direction, async ({ rev }) =>
        store.commit(map, { rev, direction }),
      );
    // The panel has not rendered again, even after the first request drains.
    await step("undo");
    await step("redo");
    expect(store.read(map).rev).toBe(3);
    const rendered = store.state(map);
    store.commit(map, { rev: 3, nodes: [node("peer", 400)] });
    const unchanged = { rev: rendered.rev, nodes: [first] };
    await enqueue(rendered, unchanged, async () =>
      store.commit(map, unchanged),
    );
    expect(store.read(map).rev).toBe(5);
    await expect(
      enqueue(rendered, "undo", async ({ rev }) =>
        store.commit(map, { rev, direction: "undo" }),
      ),
    ).rejects.toThrow(/map has changed/);
    expect(store.read(map).nodes.map((n) => n.id)).toEqual(["first", "peer"]);
  } finally {
    await dispose();
  }
});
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

test("layout protects manual work and uses fresh obstacles when rebased", async () => {
  const { store: s, dispose } = setup();
  try {
    const initial = s.commit(map, {
      rev: 0,
      nodes: [node("a"), node("b"), node("c"), node("other", 1600)],
      links: [
        { id: "ab", from: "a", to: "b" },
        { id: "bc", from: "b", to: "c" },
      ],
    });
    const edit: GraphEdit = {
      action: "update",
      organize: [{ action: "layout", ids: ["a", "b", "c"] }],
    };
    const original = proposed(initial, edit);
    const target = original.move![0];
    const live = s.commit(map, { rev: 1, move: [{ ...target, id: "other" }] });
    const expected = proposed(live, edit);
    const saved = s.commit(map, original);
    expect(saved.nodes[3]).toEqual(live.nodes[3]);
    for (const n of saved.nodes.slice(0, 3)) {
      expect(overlaps(bounds(n), bounds(saved.nodes[3]))).toBe(false);
      expect(n).toMatchObject(expected.move!.find((p) => p.id === n.id)!);
    }
    const another = proposed(saved, edit);
    s.commit(map, { rev: 3, move: [{ id: "b", x: 2000, y: -800 }] });
    expect(() => s.commit(map, another)).toThrow(/position/);
    expect(s.read(map).rev).toBe(4);
  } finally {
    await dispose();
  }
});

test("layout is confined to visible siblings and treats hidden nodes and private windows as occupied", () => {
  const children: Item[] = [
    { ...node("a"), parent: "parent" },
    { ...node("b"), parent: "parent" },
    { ...node("secret", 300), parent: "parent", hidden: true },
    {
      id: "web",
      kind: "browser",
      parent: "parent",
      title: "Web",
      color: "ice",
      x: -350,
      y: 0,
      width: 400,
      height: 310,
      url: "https://example.org",
    },
  ];
  const base: Scene = {
    rev: 1,
    nodes: [node("parent"), ...children],
    links: [],
    title: "Test",
    say: "",
    source: "Test",
  };
  const view = mapView(base, "parent");
  const request = (...ids: string[]): GraphEdit => ({
    action: "update",
    organize: [{ action: "layout", ids }],
  });
  for (const id of ["secret", "parent", "web"])
    expect(() => layoutPlan(view, request("a", id))).toThrow(/visible/);
  expect(() =>
    layoutPlan(view, { ...request("a"), move: [{ id: "a", x: 0, y: 0 }] }),
  ).toThrow(/Conflicting/);
  const edit = request("b", "a");
  const input = layoutPlan(view, edit);
  expect(input.reserved).toEqual([bounds(children[2])]);
  expect(input.obstacles).toEqual([bounds(children[3])]);
  expect(JSON.stringify(input)).not.toMatch(/secret|web|example/);
  const result = planEdit(base, view, "parent", edit, place(input)).scene;
  expect(result.nodes[0]).toEqual(base.nodes[0]);
  expect(result.nodes.slice(3)).toEqual(children.slice(2));
  for (const n of result.nodes.slice(1, 3))
    for (const other of result.nodes.slice(1))
      if (n !== other) expect(overlaps(bounds(n), bounds(other))).toBe(false);
});
