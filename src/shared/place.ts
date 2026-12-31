import { z } from "zod";

import { drawingId } from "./vector";
import { thread } from "./work";

export const placeView = z.strictObject({
  x: z.number().min(-1e12).max(1e12),
  y: z.number().min(-1e12).max(1e12),
  k: z.number().positive().min(0.0001).max(1e6),
});
export type PlaceView = z.infer<typeof placeView>;

export const placeInput = z.strictObject({
  path: z.array(drawingId),
  view: placeView.nullable(),
  at: z.number().int().nonnegative(),
});
export type PlaceInput = z.infer<typeof placeInput>;

export const placeState = z.strictObject({
  boardId: thread,
  path: z.array(drawingId),
  view: placeView.nullable(),
  at: z.number().int().nonnegative(),
});
export type PlaceState = z.infer<typeof placeState>;
