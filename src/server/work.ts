import { randomUUID } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  type Activity,
  type Heading,
  type Material,
  material,
  type MemoryCommand,
  memoryCommand,
  thread,
  watchCommand,
  workspace,
} from "../shared/work";

export const workContract = {
  workspace: { input: thread, output: workspace },
  candidates: {
    input: thread,
    output: z.array(z.object({ id: thread, title: z.string() })),
  },
  watch: { input: watchCommand, output: z.null() },
  remember: {
    input: z.strictObject({ board: thread, entry: material }),
    output: z.uuid(),
  },
  forget: {
    input: z.strictObject({ board: thread, id: z.uuid() }),
    output: z.null(),
  },
  memory: {
    input: z.strictObject({ board: thread, command: memoryCommand }),
    output: z.object({
      items: z.array(workspace.shape.materials.element).optional(),
      body: z.string().optional(),
      next: z.number().optional(),
      id: z.uuid().optional(),
    }),
  },
};
export const workMigrations = [
  "CREATE TABLE watching (board TEXT NOT NULL, worker TEXT NOT NULL, targets TEXT NOT NULL, PRIMARY KEY(board,worker))",
  "CREATE INDEX watching_worker ON watching(worker)",
  "CREATE TABLE materials (board TEXT NOT NULL, id TEXT PRIMARY KEY, header TEXT NOT NULL, body TEXT NOT NULL, previous TEXT UNIQUE)",
  "CREATE INDEX materials_board ON materials(board)",
];

type Watch = { worker: string; targets: string };
export function createWork(bb: BbPluginApi) {
  const db = bb.storage.database();
  const api = bb.sdk.threads;
  const notify = (board: string) => bb.realtime.publish("work:" + board, null);
  const watchers = db.prepare<[string], { board: string }>(
    "SELECT board FROM watching WHERE worker=?",
  );
  const watches = db.prepare<[string], Watch>(
    "SELECT worker,targets FROM watching WHERE board=? ORDER BY rowid DESC",
  );
  const lookup = db.prepare<[string, string], { header: string; body: string }>(
    "SELECT header,body FROM materials WHERE board=? AND id=?",
  );
  const heads = db.prepare<[string], { header: string }>(
    `SELECT header FROM materials m WHERE board=? AND NOT EXISTS (SELECT 1 FROM materials WHERE previous=m.id) ORDER BY rowid DESC`,
  );
  const list = (board: string) =>
    heads.all(board).map((r) => JSON.parse(r.header) as Heading);
  function read(board: string, id: string) {
    const row = lookup.get(board, id);
    if (!row) throw Error("Material unavailable on this map.");
    return row;
  }
  function current(board: string, id: string) {
    read(board, id);
    if (db.prepare("SELECT 1 FROM materials WHERE previous=?").get(id))
      throw Error("Material already revised. Open the latest version.");
  }
  function publish(
    board: string,
    author: string,
    origin: Heading["origin"],
    entry: Material,
  ) {
    const { body, ...info } = entry;
    if (entry.previous) current(board, entry.previous);
    const id = randomUUID(),
      h: Heading = { ...info, author, origin, id, time: Date.now() };
    db.prepare(
      "INSERT INTO materials(board,id,header,body,previous) VALUES (?,?,?,?,?)",
    ).run(board, id, JSON.stringify(h), body, entry.previous ?? null);
    notify(board);
    return id;
  }
  function memory(board: string, command: MemoryCommand) {
    const { action, entry, id, query, offset = 0 } = command;
    if (action === "remember") {
      if (!entry)
        throw Error("Supply entry with title, body, source and targets.");
      return { id: publish(board, board, "voice", entry) };
    }
    if (action === "read") {
      if (!id) throw Error("Use a material id from search.");
      const row = read(board, id),
        header: Heading = JSON.parse(row.header);
      // Page long tool results without truncating the stored material.
      const end = offset + 12000;
      return {
        items: [header],
        body: row.body.slice(offset, end),
        ...(end < row.body.length ? { next: end } : {}),
      };
    }
    const q = query?.toLocaleLowerCase().trim();
    const matches = list(board).filter(
      (h) =>
        !q ||
        [h.title, h.source, ...h.targets, h.id].some((t) =>
          t.toLocaleLowerCase().includes(q),
        ) ||
        read(board, h.id).body.toLocaleLowerCase().includes(q),
    );
    const end = offset + 30;
    return {
      items: matches.slice(offset, end),
      ...(end < matches.length ? { next: end } : {}),
    };
  }
  function changed(id: string) {
    for (const { board } of watchers.all(id)) notify(board);
  }
  for (const name of [
    "experimental_thread.events",
    "thread.active",
    "thread.idle",
    "thread.failed",
    "thread.archived",
    "thread.unarchived",
    "interaction.pending",
  ] as const) {
    bb.events.on(name, ({ thread }) => changed(thread.id));
  }
  bb.events.on("thread.deleted", ({ thread: { id } }) => {
    const parents = watchers.all(id);
    db.prepare("DELETE FROM watching WHERE board=? OR worker=?").run(id, id);
    db.prepare("DELETE FROM materials WHERE board=?").run(id);
    for (const { board } of parents) notify(board);
  });

  async function activity(board: string) {
    const links = watches.all(board);
    const tasks: Activity[] = [];
    // SDK threadIds pages are capped at 200.
    for (let i = 0; i < links.length; i += 200) {
      const page = links.slice(i, i + 200);
      const items = await api.list({
        threadIds: page.map((w) => w.worker),
        includeHidden: true,
        limit: page.length,
      });
      const rows = new Map(items.map((t) => [t.id, t]));
      const result = await Promise.all(
        page.map(async ({ worker, targets }) => {
          const t = rows.get(worker);
          const status = !t
            ? "unavailable"
            : t.hasPendingInteraction
              ? "needs input"
              : t.queuedWork === "waiting" && t.status === "idle"
                ? "queued"
                : t.runtime.displayStatus;
          const plan =
            t?.status === "active"
              ? (await api.experimental_headState({ threadId: worker }))
                  .pendingTodos
              : null;
          const step =
            plan?.items.find((s) => s.status === "in_progress")?.text ?? "";
          return {
            id: worker,
            title: t?.title || t?.titleFallback || worker,
            targets: JSON.parse(targets) as string[],
            updatedAt: t?.updatedAt ?? 0,
            step,
            status,
          };
        }),
      );
      tasks.push(...result);
    }
    return tasks;
  }
  return {
    read,
    publish,
    rpc: {
      workspace: async (board: string) => ({
        tasks: await activity(board),
        materials: list(board),
      }),
      async candidates(board: string) {
        const { projectId } = await api.get({ threadId: board });
        const all: { id: string; title: string }[] = [];
        for (let offset = 0; ; offset += 100) {
          const rows = await api.list({ projectId, limit: 100, offset });
          all.push(
            ...rows.map((t) => ({
              id: t.id,
              title: t.title || t.titleFallback || t.id,
            })),
          );
          if (rows.length < 100) return all;
        }
      },
      async watch({
        board,
        worker,
        watch,
        targets,
      }: z.infer<typeof watchCommand>) {
        if (watch) {
          const [owner, t] = await Promise.all(
            [board, worker].map((threadId) => api.get({ threadId })),
          );
          if (
            t.projectId !== owner.projectId ||
            t.visibility === "hidden" ||
            t.deletedAt ||
            t.archivedAt
          )
            throw Error("Select an open thread in this project.");
          db.prepare("INSERT OR REPLACE INTO watching VALUES (?,?,?)").run(
            board,
            worker,
            JSON.stringify(targets),
          );
        } else
          db.prepare("DELETE FROM watching WHERE board=? AND worker=?").run(
            board,
            worker,
          );
        notify(board);
        return null;
      },
      remember: ({ board, entry }: { board: string; entry: Material }) =>
        publish(board, board, "user", entry),
      forget({ board, id }: { board: string; id: string }) {
        current(board, id);
        db.prepare(
          `WITH RECURSIVE versions(id) AS (
        SELECT ? UNION ALL SELECT m.previous FROM materials m JOIN versions v ON m.id=v.id WHERE m.board=? AND m.previous IS NOT NULL)
        DELETE FROM materials WHERE board=? AND id IN (SELECT id FROM versions)`,
        ).run(id, board, board);
        notify(board);
        return null;
      },
      memory: ({ board, command }: { board: string; command: MemoryCommand }) =>
        memory(board, command),
    },
    memory,
  };
}
