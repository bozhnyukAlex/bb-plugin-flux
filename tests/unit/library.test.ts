import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";

import { mapView } from "../../src/app/live/view";
import { presentation } from "../../src/app/widgets/state";
import plugin from "../../src/server";
import { propose } from "../../src/shared/draft";
import { place } from "../../src/shared/layout/place";
import { layoutPlan } from "../../src/shared/layout/plan";
import { builtins, search, template } from "../../src/shared/library/catalog";
import {
  captureTemplate,
  instantiate,
} from "../../src/shared/library/instantiate";
import {
  apply,
  type DraftCommand,
  empty,
  type Scene,
  type WidgetNode,
} from "../../src/shared/scene";
const get = (id: string) => builtins.find((t) => t.id === id)!;
function projection(s: Scene) {
  const values = (w: WidgetNode) => w.initial;
  return mapView(s, undefined, {
    ...presentation(s.nodes, values),
    values,
    update: () => {},
  });
}
function insert(s: Scene, command: DraftCommand) {
  const view = projection(s);
  const positions = place(layoutPlan(view, command));
  const next = propose(s, s, view, undefined, command, positions);
  return apply(s, next.patch);
}
test("every builtin is unique, valid and editable through a single draft", () => {
  expect(builtins).toHaveLength(107);
  expect(new Set(builtins.map((t) => t.id)).size).toBe(builtins.length);
  for (const entry of builtins) {
    const t = template.parse(entry);
    const instance = insert(empty, instantiate(t, "test"));
    expect(instance.nodes.length, t.id).toBe(t.nodes.length);
    expect(projection(instance).network.routes.size, t.id).toBe(t.links.length);
  }
  expect(search(builtins, "гость").map((t) => t.id)).toContain("person");
  expect(search(builtins, "гостиница").map((t) => t.id)).toContain("hotel");
});
test("user templates keep manual positions and have independent internal edges, widget bindings and values", () => {
  const booking = insert(empty, instantiate(get("booking"), "a"));
  const base = apply(booking, {
    rev: booking.rev,
    move: [{ id: "a_n1", x: 48, y: 340 }],
    nodes: [
      {
        ...(get("toggle").nodes[0] as WidgetNode),
        id: "state",
        x: 0,
        y: -385,
        initial: { v: "mint" },
        rows: [
          [
            {
              type: "toggle",
              label: "Color",
              bind: "v",
              on: "mint",
              off: "ice",
            },
          ],
        ],
        bindings: [{ bind: "v", target: "a_n1", property: "color" }],
      },
    ],
  });
  const view = projection(base);
  const ids = base.nodes.map((n) => n.id);
  expect(() =>
    captureTemplate(base, view, ["state"], "A", "Mine", "user_1"),
  ).toThrow(/target/);
  const entry = captureTemplate(base, view, ids, "A", "Mine", "user_1");
  const first = insert(empty, instantiate(entry, "one"));
  const second = insert(first, instantiate(entry, "two"));
  expect(second.nodes.slice(0, 5)).toEqual(first.nodes);
  expect(second.nodes[6].x - second.nodes[5].x).toEqual(48 - base.nodes[0].x);
  expect(second.nodes[6].y - second.nodes[5].y).toEqual(340 - base.nodes[0].y);
  expect(second.nodes.at(-1)).toMatchObject({
    bindings: [{ target: second.nodes[6].id }],
  });
  expect(
    second.links
      .slice(4)
      .every((l) => l.from.startsWith("two_") && l.to.startsWith("two_")),
  ).toBe(true);
  expect(() => instantiate(entry, "a", { color: "gold" })).toThrow(/locked/);
});
test("library RPC persists user definitions independently of maps and excludes private content", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "flux" });
  try {
    plugin(bb);
    const call = (name: string, body: unknown) =>
      harness.behavior.callRpc(name, body);
    const t = {
      ...get("hotel"),
      id: "user_hotel",
      editable: ["title", "color"],
    };
    await call("saveTemplate", t);
    expect(await call("library", null)).toMatchObject([t]);
    const one = insert(
      empty,
      instantiate(template.parse(t), "x", { title: "First" }),
    );
    await call("removeTemplate", t.id);
    expect(await call("library", null)).toEqual([]);
    expect(one.nodes[0].title).toBe("First");
    await expect(
      call("saveTemplate", {
        ...t,
        nodes: [
          {
            kind: "browser",
            id: "a",
            title: "A",
            url: "https://example.org",
            x: 0,
            y: 0,
            width: 500,
            height: 300,
            color: "ice",
          },
        ],
      }),
    ).rejects.toThrow();
  } finally {
    await harness.lifecycle.dispose();
  }
});
