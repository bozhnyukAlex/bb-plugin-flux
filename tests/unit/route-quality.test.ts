import { expect, test } from "vitest";

import {
  compareQuality,
  crosses,
  segments,
  sharedLength,
} from "../../src/shared/layout/quality";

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
    expect(sharedLength(a, vertical)).toBe(0);
  }
});

test("valid routes prefer less sharing, then fewer crossings, bends and distance in that order", () => {
  const ranks = [
    { sharedPairs: 0, sharedLength: 0, crossings: 0, bends: 1, length: 100 },
    { sharedPairs: 0, sharedLength: 0, crossings: 0, bends: 1, length: 150 },
    { sharedPairs: 0, sharedLength: 0, crossings: 0, bends: 2, length: 120 },
    { sharedPairs: 0, sharedLength: 0, crossings: 1, bends: 0, length: 90 },
    { sharedPairs: 1, sharedLength: 20, crossings: 0, bends: 0, length: 90 },
    { sharedPairs: 1, sharedLength: 30, crossings: 0, bends: 0, length: 90 },
    { sharedPairs: 2, sharedLength: 15, crossings: 0, bends: 0, length: 90 },
  ];
  expect([...ranks].reverse().sort(compareQuality)).toEqual(ranks);
  expect(compareQuality(ranks[0], { ...ranks[0] })).toBe(0);
});
