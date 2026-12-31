import { z } from "zod";

import { thread } from "./work";

export const placeCamera = z.strictObject({
  x: z.number().min(-1e12).max(1e12),
  y: z.number().min(-1e12).max(1e12),
  k: z.number().positive().min(0.0001).max(1e6),
});
export type PlaceCamera = z.infer<typeof placeCamera>;

export const placeInput = z.strictObject({
  path: z.array(z.string().min(1).max(240)).max(64),
  view: placeCamera.nullable(),
  at: z.number().int().nonnegative(),
});
export type PlaceInput = z.infer<typeof placeInput>;

export const placeState = z.strictObject({
  boardId: thread,
  path: z.array(z.string().min(1).max(240)).max(64),
  view: placeCamera.nullable(),
  at: z.number().int().nonnegative(),
});
export type PlaceState = z.infer<typeof placeState>;
