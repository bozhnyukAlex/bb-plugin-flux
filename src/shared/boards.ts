import { z } from "zod";

import type { Scene } from "./scene";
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
  opening: z.number().int().nonnegative().optional(),
  lease: z.number().int().nonnegative(),
  createdAt: z.number(),
  lastActivity: z.number(),
});
export type BoardInfo = z.infer<typeof boardInfo>;
/** Human panel metadata with a safe saved-schema preview. Never used by agent lists. */
export const boardCard = z.strictObject({
  ...boardInfo.shape,
  thumbnail: boardThumbnail,
});
export type BoardCard = z.infer<typeof boardCard>;

export const boardRef = z.strictObject({ thread, board: thread });
export type BoardRef = z.infer<typeof boardRef>;
/** A voice map switch is accepted only from the view generation that asked for it. */
export const boardSwitchGuard = z.strictObject({
  id: z.string().min(1).max(128),
  from: thread,
  generation: z.number().int().nonnegative(),
  call: z.string().min(1).max(128),
});
export type BoardSwitchGuard = z.infer<typeof boardSwitchGuard>;
export type BoardSwitchResult = {
  ok: boolean;
  board?: string;
  error?: string;
  already?: boolean;
  reconciled?: boolean;
  archived?: boolean;
  name?: string;
  generation?: number;
};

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
export const boardHighlight = z.strictObject({
  id: z.string(),
  signature: z.string(),
});
export type BoardHighlight = z.infer<typeof boardHighlight>;
export const boardSummary = z.strictObject({
  from: boardBoundary,
  to: boardBoundary,
  changes: z.array(boardSummaryChange),
  ids: z.array(z.string()),
  highlight: z.array(boardHighlight),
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
  seen: boardBoundary.nullable(),
  head: boardBoundary,
  summary: boardSummary.nullable(),
});
export type BoardVisit = z.infer<typeof boardVisit>;

export function stableBoardValue(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return "[" + value.map(stableBoardValue).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + stableBoardValue(record[key]))
      .join(",") +
    "}"
  );
}

/** Match a shown highlight against the current scene, rejecting later replacements. */
export function boardHighlightIds(
  scene: Scene,
  entries: readonly { id: string; signature: string }[],
  changedAfter?: ReadonlySet<string>,
): string[] {
  const objects = new Map<string, unknown>();
  for (const node of scene.nodes) objects.set(node.id, node);
  for (const link of scene.links) objects.set(link.id, link);
  for (const mark of scene.annotations ?? []) objects.set(mark.id, mark);
  return entries
    .filter((entry) => {
      if (changedAfter?.has(entry.id)) return false;
      const object = objects.get(entry.id);
      return (
        object !== undefined && stableBoardValue(object) === entry.signature
      );
    })
    .map((entry) => entry.id);
}
