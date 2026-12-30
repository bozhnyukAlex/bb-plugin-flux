import { z } from "zod";

import { thread } from "./work";

export const boardName = z.string().trim().min(1).max(200);
export const boardInfo = z.strictObject({
  id: thread,
  name: boardName,
  archived: z.boolean(),
  selected: z.boolean(),
  generation: z.number().int().nonnegative(),
  lease: z.number().int().nonnegative(),
  createdAt: z.number(),
  lastActivity: z.number(),
});
export type BoardInfo = z.infer<typeof boardInfo>;

export const boardRef = z.strictObject({ thread, board: thread });
export type BoardRef = z.infer<typeof boardRef>;
