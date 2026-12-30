import { expect, test } from "vitest";

import { improveRoutes } from "../../src/shared/layout/optimize";
import {
  compareQuality,
  crosses,
  segments,
  sharedLength,
} from "../../src/shared/layout/quality";
import type { Routes } from "../../src/shared/layout/routing";

test("routing and review count only interior crossings and the shared part beyond a common exit", () => {
  const edge = { id: "out", from: "a", to: "b" };
  const [a] = segments(edge, {
    points: [
      { x: 0, y: 0 },
      { x: 60, y: 0 },
    ],
    exits: [
      { x: 12, y: 0 },
      { x: 48, y: 0 },
    ],
  });
  const [b] = segments(
    { id: "in", from: "c", to: "a" },
    {
      points: [
        { x: 40, y: 0 },
        { x: 0, y: 0 },
      ],
      exits: [
        { x: 28, y: 0 },
        { x: 12, y: 0 },
      ],
    },
  );
  expect(sharedLength(a, b)).toBe(28);
  expect(sharedLength(b, a)).toBe(28);
  for (const x of [0, 30, 60]) {
    const [vertical] = segments(edge, {
      points: [
        { x, y: -10 },
        { x, y: 10 },
      ],
    });
    expect(crosses(a, vertical)).toBe(x === 30);
    expect(crosses(a, vertical, true)).toBe(true);
    expect(sharedLength(a, vertical)).toBe(0);
  }
});

test("valid routes prefer less sharing, then fewer crossings, bends and distance in that order", () => {
  const clear = {
    sharedPairs: 0,
    sharedLength: 0,
    crossings: 0,
    crowded: 0,
    bends: 1,
    length: 100,
  };
  const ranks = [
    clear,
    { ...clear, length: 150 },
    { ...clear, bends: 2 },
    { ...clear, crowded: 1 },
    { ...clear, crossings: 1, bends: 0, length: 90 },
    { ...clear, sharedPairs: 1, sharedLength: 20 },
    { ...clear, sharedPairs: 1, sharedLength: 30 },
    { ...clear, sharedPairs: 2, sharedLength: 15 },
  ];
  expect([...ranks].reverse().sort(compareQuality)).toEqual(ranks);
  expect(compareQuality(ranks[0], { ...ranks[0] })).toBe(0);
});

test("two shared detours can both shorten while retaining their fixed ports and avoiding obstacles", () => {
  const links = [
    { id: "left", from: "a", to: "b" },
    { id: "right", from: "c", to: "d" },
  ];
  const routes: Routes = new Map(
    links.map(({ id }, i) => {
      const x = i * 200,
        exit = i ? 188 : 12;
      return [
        id,
        {
          x: 100,
          y: 48,
          path: "M",
          points: [
            { x, y: 0 },
            { x: 100, y: 0 },
            { x: 100, y: 96 },
            { x, y: 96 },
          ],
          exits: [
            { x: exit, y: 0 },
            { x: exit, y: 96 },
          ],
        },
      ];
    }),
  );
  const boxes = [
    { x: 30, y: 48, width: 60, height: 24 },
    { x: 170, y: 48, width: 60, height: 24 },
  ];
  const { changes: changed } = improveRoutes(links, routes, boxes);
  expect(changed.size).toBe(2);
  for (const [id, path] of changed) {
    expect(path).toHaveLength(4);
    expect(path[0]).toEqual(routes.get(id)!.points[0]);
    expect(path[3]).toEqual(routes.get(id)!.points[3]);
    expect(path[1].x).toBe(id === "left" ? 72 : 128);
    expect(path[2].x).toBe(path[1].x);
  }
});
