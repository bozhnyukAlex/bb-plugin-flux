import { isDeepStrictEqual } from "node:util";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { annotation } from "../shared/annotations";
import {
  apply,
  checkRevision,
  empty,
  type Patch,
  position,
  type Scene,
  scene,
} from "../shared/scene";
import { workMigrations } from "./work";

export const historyStep = z.strictObject({
  rev: scene.shape.rev,
  direction: z.enum(["undo", "redo"]),
});
export type HistoryStep = z.infer<typeof historyStep>;
export const board = scene.safeExtend({
  canUndo: z.boolean(),
  canRedo: z.boolean(),
});
export type BoardState = z.infer<typeof board>;

// Preserve drawing order. A move of a large vector only needs its old coordinates.
// A deleted/replaced object must carry its full definition on the opposite stack.
const entry = z.strictObject({
  annotations: z.array(z.union([z.string(), annotation])).optional(),
  nodes: z.array(z.union([position, scene.shape.nodes.element])),
  links: z.array(z.union([z.string(), scene.shape.links.element])),
});

function remember(before: Scene, after: Scene) {
  const drawings = new Map(after.annotations?.map((a) => [a.id, a]));
  const nodes = new Map(after.nodes.map((n) => [n.id, n]));
  const links = new Map(after.links.map((l) => [l.id, l]));
  return JSON.stringify({
    annotations: before.annotations?.map((a) =>
      isDeepStrictEqual(a, drawings.get(a.id)) ? a.id : a,
    ),
    nodes: before.nodes.map((n) => {
      const current = nodes.get(n.id);
      const { id, x, y } = n;
      return current && isDeepStrictEqual(n, { ...current, x, y })
        ? { id, x, y }
        : n;
    }),
    links: before.links.map((l) =>
      isDeepStrictEqual(links.get(l.id), l) ? l.id : l,
    ),
  });
}

function restore(current: Scene, body: string): Scene {
  const prior = entry.parse(JSON.parse(body));
  const drawings = new Map(current.annotations?.map((a) => [a.id, a]));
  const nodes = new Map(current.nodes.map((n) => [n.id, n]));
  const links = new Map(current.links.map((l) => [l.id, l]));
  return scene.parse({
    title: current.title,
    source: current.source,
    say: current.say,
    rev: current.rev + 1,
    ...(prior.annotations
      ? {
          annotations: prior.annotations.map((a) =>
            typeof a === "string" ? drawings.get(a) : a,
          ),
        }
      : {}),
    nodes: prior.nodes.map((n) =>
      "kind" in n ? n : { ...nodes.get(n.id), ...n },
    ),
    links: prior.links.map((l) => (typeof l === "string" ? links.get(l) : l)),
  });
}

export function sceneStore(storage: BbPluginApi["storage"]) {
  const db = storage.database();
  storage.migrate(db, [
    "CREATE TABLE scenes (thread TEXT PRIMARY KEY, body TEXT NOT NULL)",
    `CREATE TABLE history (
       thread TEXT NOT NULL, stack TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL,
       PRIMARY KEY(thread, stack, rev)
     )`,
    ...workMigrations,
    // Preserve the migration sequence already installed by feat/session-tracing.
    "CREATE TABLE recordings (id TEXT PRIMARY KEY, board TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, reason TEXT, bytes INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX recordings_board ON recordings(board,started)",
    "CREATE TABLE trace_events (session TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, level TEXT NOT NULL, summary TEXT NOT NULL, worker TEXT, image INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session,seq))",
    `CREATE TABLE changes (
      thread TEXT NOT NULL, rev INTEGER NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL,
      inverse TEXT NOT NULL, PRIMARY KEY(thread,rev)
    )`,
  ]);
  const get = db.prepare<[string], { body: string }>(
    "SELECT body FROM scenes WHERE thread=?",
  );
  const save = db.prepare(
    "INSERT OR REPLACE INTO scenes(thread,body) VALUES (?,?)",
  );
  const available = db.prepare<
    { thread: string },
    { canUndo: number; canRedo: number }
  >(`
    SELECT EXISTS(SELECT 1 FROM history WHERE thread=@thread AND stack='undo') canUndo,
           EXISTS(SELECT 1 FROM history WHERE thread=@thread AND stack='redo') canRedo`);
  const top = db.prepare<[string, string], { rev: number; body: string }>(
    "SELECT rev,body FROM history WHERE thread=? AND stack=? ORDER BY rev DESC LIMIT 1",
  );
  const pop = db.prepare(
    "DELETE FROM history WHERE thread=? AND stack=? AND rev=?",
  );
  const push = db.prepare(
    "INSERT INTO history(thread,stack,rev,body) VALUES (?,?,?,?)",
  );
  const clearRedo = db.prepare(
    "DELETE FROM history WHERE thread=? AND stack='redo'",
  );
  const remove = db.transaction((threadId: string) => {
    db.prepare("DELETE FROM changes WHERE thread=?").run(threadId);
    db.prepare("DELETE FROM history WHERE thread=?").run(threadId);
    db.prepare("DELETE FROM scenes WHERE thread=?").run(threadId);
  });

  function read(threadId: string): Scene {
    const row = get.get(threadId);
    return row ? scene.parse(JSON.parse(row.body)) : empty;
  }
  function state(threadId: string, s = read(threadId)): BoardState {
    const flags = available.get({ thread: threadId })!;
    return { ...s, canUndo: !!flags.canUndo, canRedo: !!flags.canRedo };
  }
  const record = db.prepare(
    "INSERT INTO changes(thread,rev,actor,at,inverse) VALUES (?,?,?,?,?)",
  );
  const commit = db.transaction(
    (threadId: string, edit: Patch | HistoryStep, actor = "user") => {
      const current = read(threadId);
      let next: Scene;
      if ("direction" in edit) {
        checkRevision(current, edit.rev);
        const step = top.get(threadId, edit.direction);
        if (!step) return state(threadId, current);
        next = restore(current, step.body);
        pop.run(threadId, edit.direction, step.rev);
        push.run(
          threadId,
          edit.direction === "undo" ? "redo" : "undo",
          current.rev,
          remember(current, next),
        );
      } else {
        next = apply(current, edit);
        if (
          !isDeepStrictEqual(current.nodes, next.nodes) ||
          !isDeepStrictEqual(current.links, next.links) ||
          !isDeepStrictEqual(current.annotations, next.annotations)
        ) {
          clearRedo.run(threadId);
          push.run(threadId, "undo", current.rev, remember(current, next));
        }
      }
      record.run(
        threadId,
        next.rev,
        actor,
        Date.now(),
        remember(current, next),
      );
      save.run(threadId, JSON.stringify(next));
      return state(threadId, next);
    },
  );
  return { read, state, commit, remove };
}
