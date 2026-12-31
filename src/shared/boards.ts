import { z } from "zod";

import { thread } from "./work";

export const boardName = z.string().trim().min(1).max(200);
/** Safe, saved-schema-only preview geometry: no browser pages, form values or video. */
export const boardThumbnail = z.strictObject({
  nodes: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.string(),
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
      color: z.string().optional(),
    }),
  ),
  links: z.array(
    z.strictObject({
      id: z.string(),
      from: z.string(),
      to: z.string(),
    }),
  ),
});
export type BoardThumbnail = z.infer<typeof boardThumbnail>;
export const boardInfo = z.strictObject({
  id: thread,
  name: boardName,
  archived: z.boolean(),
  selected: z.boolean(),
  generation: z.number().int().nonnegative(),
  lease: z.number().int().nonnegative(),
  createdAt: z.number(),
  lastActivity: z.number(),
  thumbnail: boardThumbnail,
});
export type BoardInfo = z.infer<typeof boardInfo>;

export const boardRef = z.strictObject({ thread, board: thread });
export type BoardRef = z.infer<typeof boardRef>;

/** A visit boundary keeps scene revisions and out-of-rev activity separate. */
export const boardBoundary = z.strictObject({
  rev: z.number().int().nonnegative(),
  event: z.number().int().nonnegative(),
});
export type BoardBoundary = z.infer<typeof boardBoundary>;
export const boardSummaryChange = z.strictObject({
  rev: z.number().int().positive(),
  actor: z.string(),
  at: z.number(),
  ids: z.array(z.string()),
  operation: z.string(),
});
export const boardSummary = z.strictObject({
  from: boardBoundary,
  to: boardBoundary,
  changes: z.array(boardSummaryChange),
  ids: z.array(z.string()),
  nodesAdded: z.number().int().nonnegative(),
  nodesUpdated: z.number().int().nonnegative(),
  linksAdded: z.number().int().nonnegative(),
  linksUpdated: z.number().int().nonnegative(),
  tasksCompleted: z.number().int().nonnegative(),
  materialsAdded: z.number().int().nonnegative(),
});
export type BoardSummary = z.infer<typeof boardSummary>;
export const boardVisit = z.strictObject({
  boardId: thread,
  seen: boardBoundary,
  head: boardBoundary,
  summary: boardSummary.nullable(),
});
export type BoardVisit = z.infer<typeof boardVisit>;
