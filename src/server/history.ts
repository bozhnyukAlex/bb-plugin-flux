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
import { boardMigrations } from "./boards";
import { changedIds, reconcile } from "./reconcile";
import { traceMigrations } from "./trace";
import { workMigrations } from "./work";

export const historyStep = z.strictObject({
  rev: scene.shape.rev,
  direction: z.enum(["undo", "redo"]),
  target: z.number().int().positive().optional(),
});
export const changeRow = z.strictObject({
  rev: scene.shape.rev,
  actor: z.string(),
  at: z.number(),
  ids: z.array(z.string()),
  operation: z.string(),
});
export type ChangeRow = z.infer<typeof changeRow>;
export type Writer = {
  actor: string;
  run?: string;
  worker?: string;
  project?: string;
};
export type HistoryStep = z.infer<typeof historyStep>;
export const board = scene.safeExtend({
  boardId: z.string(),
  canUndo: z.boolean(),
  canRedo: z.boolean(),
});
export type BoardState = z.infer<typeof board>;

// Preserve drawing order. A move of a large vector only needs its old coordinates.
// A deleted/replaced object must carry its full definition on the opposite stack.
const entry = z.strictObject({
  metadata: z
    .strictObject({
      title: scene.shape.title,
      source: scene.shape.source,
      say: scene.shape.say,
    })
    .optional(),
  annotations: z.array(z.union([z.string(), annotation])).optional(),
  nodes: z.array(z.union([position, scene.shape.nodes.element])),
  links: z.array(z.union([z.string(), scene.shape.links.element])),
});

function remember(before: Scene, after: Scene, audit = false) {
  const drawings = new Map(after.annotations?.map((a) => [a.id, a]));
  const nodes = new Map(after.nodes.map((n) => [n.id, n]));
  const links = new Map(after.links.map((l) => [l.id, l]));
  return JSON.stringify({
    ...(audit
      ? {
          metadata: {
            title: before.title,
            source: before.source,
            say: before.say,
          },
        }
      : {}),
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
    ...prior.metadata,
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
    ...traceMigrations,
    `CREATE TABLE changes (
      thread TEXT NOT NULL, rev INTEGER NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL,
      inverse TEXT NOT NULL, PRIMARY KEY(thread,rev)
    )`,
    "ALTER TABLE changes ADD COLUMN ids TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE changes ADD COLUMN operation TEXT NOT NULL DEFAULT 'edit'",
    ...boardMigrations,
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
    return {
      ...s,
      boardId: threadId,
      canUndo: !!flags.canUndo,
      canRedo: !!flags.canRedo,
    };
  }

  const record = db.prepare(
    "INSERT INTO changes(thread,rev,actor,at,inverse,ids,operation) VALUES(?,?,?,?,?,?,?)",
  );
  const list = db.prepare<
    [string, number],
    Omit<ChangeRow, "ids"> & { ids: string }
  >(
    "SELECT rev,actor,at,ids,operation FROM changes WHERE thread=? AND rev<? AND ids!='[]' ORDER BY rev DESC LIMIT 50",
  );
  function changes(thread: string, before = Number.MAX_SAFE_INTEGER) {
    return list.all(thread, before).map((r) => ({
      ...r,
      ids: z.array(z.string()).parse(JSON.parse(r.ids)),
    }));
  }
  const rewind = db.prepare<
    [string, number, number],
    { rev: number; inverse: string }
  >(
    "SELECT rev,inverse FROM changes WHERE thread=? AND rev>? AND rev<=? ORDER BY rev DESC",
  );
  function at(thread: string, rev: number, current = read(thread)) {
    let snapshot = current;
    if (rev !== current.rev)
      for (const step of rewind.all(thread, rev, current.rev)) {
        checkRevision(snapshot, step.rev);
        snapshot = { ...restore(snapshot, step.inverse), rev: step.rev - 1 };
      }
    checkRevision(snapshot, rev);
    return snapshot;
  }
  const runById = db.prepare<
    [string],
    {
      id: string;
      board: string;
      worker: string | null;
      project: string;
      state: string;
    }
  >("SELECT id,board,worker,project,state FROM runs WHERE id=?");
  const latestRun = db.prepare<[string, string], { id: string }>(
    "SELECT id FROM runs WHERE board=? AND worker=? ORDER BY rowid DESC LIMIT 1",
  );
  const runPair = db.prepare<[string, string], { board: string }>(
    "SELECT board FROM board_run_access WHERE run=? AND board=?",
  );
  let guard: (board: string) => void = () => {};
  function assertActive(threadId: string, writer: Writer) {
    if (!writer.run) return;
    const run = runById.get(writer.run);
    if (
      !run ||
      run.worker !== writer.worker ||
      run.project !== writer.project ||
      !["running", "queued"].includes(run.state) ||
      latestRun.get(run.board, writer.worker!)?.id !== run.id
    )
      throw Error("This agent run is no longer active on this map.");
    if (threadId !== run.board && !runPair.get(run.id, threadId))
      throw Error("This agent run is not allowed on this map.");
  }
  const commit = db.transaction(
    (
      threadId: string,
      edit: Patch | HistoryStep,
      writer: Writer = { actor: "user" },
    ) => {
      guard(threadId);
      assertActive(threadId, writer);
      const current = read(threadId);
      let operation = "edit";
      let next: Scene;
      if ("direction" in edit && edit.target === undefined) {
        operation = edit.direction;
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
        if ("direction" in edit) {
          checkRevision(current, edit.rev);
          if (edit.direction !== "undo" || edit.target === undefined)
            throw Error("Choose an edit to undo.");
          const after = at(threadId, edit.target, current);
          const before = at(threadId, edit.target - 1, after);
          next = reconcile(
            after,
            {
              ...before,
              title: after.title,
              say: after.say,
              source: after.source,
            },
            current,
          );
          operation = "undo #" + edit.target;
        } else {
          const base = at(threadId, edit.rev, current);
          const desired = apply(base, edit);
          next =
            base === current
              ? desired
              : reconcile(base, desired, current, edit);
        }
        if (
          "layout" in edit &&
          edit.layout?.length &&
          isDeepStrictEqual(current, { ...next, rev: current.rev })
        )
          return state(threadId, current);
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
        writer.actor,
        Date.now(),
        remember(current, next, true),
        JSON.stringify(changedIds(current, next)),
        operation,
      );
      save.run(threadId, JSON.stringify(next));
      return state(threadId, next);
    },
  );
  return {
    read,
    state,
    commit,
    remove,
    changes,
    at,
    assertActive,
    guard(check: (board: string) => void) {
      guard = check;
    },
  };
}
