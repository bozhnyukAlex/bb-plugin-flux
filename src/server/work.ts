import { randomUUID } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  boardCard,
  boardInfo,
  boardSwitchGuard,
  boardVisit,
} from "../shared/boards";
import { placeInput, placeState } from "../shared/place";
import {
  type Activity,
  type Heading,
  type Material,
  material,
  type MemoryCommand,
  memoryCommand,
  taskRequest,
  taskResult,
  thread,
  watchCommand,
  workspace,
} from "../shared/work";
import type { createBoards } from "./boards";
import { createTasks, taskMigrations } from "./tasks";
import type { Log } from "./trace";

const panelSnapshot = z.strictObject({
  board: thread.nullable(),
  generation: z.number().int().nonnegative(),
  opening: z.number().int().nonnegative().optional(),
  lease: z.number().int().nonnegative(),
  boards: z.array(boardCard),
});
const boardListInput = z.union([
  thread,
  z.strictObject({ thread, panel: z.uuid() }),
]);
export const workContract = {
  boardFor: { input: thread, output: thread.nullable() },
  boards: { input: boardListInput, output: z.array(boardCard) },
  confirmPanel: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      lease: z.number().int().positive(),
    }),
    output: panelSnapshot,
  },
  closePanel: {
    input: z.strictObject({ thread, panel: z.uuid() }),
    output: z.null(),
  },
  reserveBoardSwitch: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      generation: z.number().int().nonnegative().optional(),
      guard: boardSwitchGuard.optional(),
    }),
    output: z.strictObject({
      ticket: z.number().int().positive().nullable(),
      generation: z.number().int().nonnegative(),
    }),
  },
  cancelBoardSwitch: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      generation: z.number().int().nonnegative().optional(),
    }),
    output: z.null(),
  },
  boardSwitchStatus: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      id: z.string().min(1).max(128),
      call: z.string().min(1).max(128),
      boardId: thread,
    }),
    output: z.strictObject({
      status: z.enum(["unknown", "reserved", "applied", "failed"]),
      board: thread.optional(),
      from: thread.optional(),
      sourceGeneration: z.number().int().nonnegative().optional(),
      generation: z.number().int().nonnegative().optional(),
      archived: z.boolean().optional(),
      name: boardInfo.shape.name.optional(),
      error: z.string().optional(),
      currentBoard: thread.nullable().optional(),
      currentGeneration: z.number().int().nonnegative().optional(),
      currentOpening: z.number().int().nonnegative().optional(),
    }),
  },
  boardState: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      generation: z.number().int().nonnegative().optional(),
    }),
    output: panelSnapshot,
  },
  openBoard: {
    input: z.strictObject({
      thread,
      board: thread,
      generation: z.number().int().nonnegative().optional(),
      panel: z.uuid().optional(),
      lease: z.number().int().nonnegative().optional(),
      ticket: z.number().int().positive().optional(),
      guard: boardSwitchGuard.optional(),
    }),
    output: boardInfo,
  },
  createBoard: {
    input: z.strictObject({
      thread,
      name: boardInfo.shape.name.optional(),
      generation: z.number().int().nonnegative().optional(),
      panel: z.uuid().optional(),
      lease: z.number().int().nonnegative().optional(),
      ticket: z.number().int().positive().optional(),
    }),
    output: boardInfo,
  },
  renameBoard: {
    input: z.strictObject({
      thread,
      board: thread,
      name: boardInfo.shape.name,
    }),
    output: z.null(),
  },
  archiveBoard: {
    input: z.strictObject({
      thread,
      board: thread,
      archived: z.boolean(),
    }),
    output: z.null(),
  },
  visitBoard: {
    input: z.strictObject({
      thread,
      board: thread,
      visit: z.string().min(1).optional(),
    }),
    output: boardVisit,
  },
  markBoardSeen: {
    input: z.strictObject({
      thread,
      board: thread,
      rev: z.number().int().nonnegative(),
      event: z.number().int().nonnegative(),
      visit: z.string().min(1).optional(),
    }),
    output: z.null(),
  },
  deleteBoard: {
    input: z.strictObject({ thread, board: thread }),
    output: z.null(),
  },
  tasks: { input: taskRequest, output: taskResult },
  workspace: {
    input: z.strictObject({
      thread,
      board: thread,
      visit: z.string().min(1).optional(),
    }),
    output: workspace,
  },
  candidates: {
    input: thread,
    output: z.array(z.object({ id: thread, title: z.string() })),
  },
  watch: { input: watchCommand, output: z.null() },
  remember: {
    input: z.strictObject({ thread, board: thread, entry: material }),
    output: z.strictObject({ boardId: thread, id: z.uuid() }),
  },
  forget: {
    input: z.strictObject({ thread, board: thread, id: z.uuid() }),
    output: z.null(),
  },
  place: {
    input: z.strictObject({
      thread,
      board: thread,
      visit: z.string().min(1).optional(),
    }),
    output: placeState.nullable(),
  },
  savePlace: {
    input: z.strictObject({ thread, board: thread, place: placeInput }),
    output: placeState,
  },
  memory: {
    input: z.strictObject({ thread, board: thread, command: memoryCommand }),
    output: z.object({
      boardId: thread,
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
  ...taskMigrations,
];

type Watch = { worker: string; targets: string };
export function createWork(
  bb: BbPluginApi,
  log: Log,
  boards: ReturnType<typeof createBoards>,
) {
  const db = bb.storage.database();
  const api = bb.sdk.threads;
  const notify = (board: string) =>
    bb.realtime.publish("work:" + board, {
      event: boards.latestEvent(board),
    });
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
  const versionRow = db.prepare<
    [string, string],
    { id: string; header: string; previous: string | null }
  >("SELECT id,header,previous FROM materials WHERE board=? AND id=?");
  const versionChild = db.prepare<
    [string, string],
    { id: string; header: string; previous: string | null }
  >(
    "SELECT id,header,previous FROM materials WHERE board=? AND previous=? ORDER BY rowid",
  );
  const versionLinks = db.prepare<
    [string],
    { id: string; previous: string | null }
  >("SELECT id,previous FROM materials WHERE board=?");
  const runMaterials = db.prepare<[string, string], { header: string }>(
    "SELECT header FROM materials WHERE board=? AND json_extract(header,'$.run')=? ORDER BY rowid DESC",
  );
  function headingOf(row: {
    header: string;
    previous: string | null;
  }): Heading {
    const header = JSON.parse(row.header) as Heading;
    return row.previous ? { ...header, previous: row.previous } : header;
  }
  function versionInfo(board: string) {
    const links = versionLinks.all(board);
    const ids = new Set(links.map((r) => r.id));
    const next = new Map<string, string>();
    const roots: string[] = [];
    for (const { id, previous } of links) {
      if (previous && ids.has(previous)) next.set(previous, id);
      else roots.push(id);
    }
    const counts = new Map<string, number>();
    const heads = new Map<string, string>();
    for (const root of roots) {
      const chain: string[] = [];
      for (let at: string | undefined = root; at; at = next.get(at)) {
        chain.push(at);
        if (chain.length > ids.size) break;
      }
      const total = chain.length;
      const head = chain.at(-1)!;
      for (const id of chain) {
        counts.set(id, total);
        heads.set(id, head);
      }
    }
    return { counts, heads };
  }
  function withVersions(board: string, headings: Heading[]) {
    const { counts, heads } = versionInfo(board);
    return headings.map((h) => {
      const versions = counts.get(h.id);
      const head = heads.get(h.id);
      return versions ? { ...h, versions, ...(head ? { head } : {}) } : h;
    });
  }
  function list(board: string) {
    return withVersions(
      board,
      heads.all(board).map((r) => JSON.parse(r.header) as Heading),
    );
  }
  function chain(board: string, id: string) {
    if (!versionRow.get(board, id))
      throw Error("Material unavailable on this map.");
    const rows: {
      id: string;
      header: string;
      previous: string | null;
    }[] = [];
    const seen = new Set<string>();
    let current = versionRow.get(board, id);
    const ancestors: typeof rows = [];
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      ancestors.push(current);
      current = current.previous
        ? versionRow.get(board, current.previous)
        : undefined;
    }
    const root = ancestors.at(-1)!;
    rows.push(root);
    seen.clear();
    seen.add(root.id);
    let next = versionChild.get(board, root.id);
    while (next && !seen.has(next.id)) {
      seen.add(next.id);
      rows.push(next);
      next = versionChild.get(board, next.id);
    }
    return rows;
  }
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
  function validateTargets(board: string, targets: string[]) {
    if (!targets.length) return;
    const row = db
      .prepare<[string], { body: string }>(
        "SELECT body FROM scenes WHERE thread=?",
      )
      .get(board);
    const ids = new Set<string>();
    if (row) {
      try {
        const scene = JSON.parse(row.body) as {
          nodes?: { id?: string }[];
          links?: { id?: string }[];
          annotations?: { id?: string }[];
        };
        for (const item of scene.nodes ?? [])
          if (typeof item?.id === "string") ids.add(item.id);
        for (const item of scene.links ?? [])
          if (typeof item?.id === "string") ids.add(item.id);
        for (const item of scene.annotations ?? [])
          if (typeof item?.id === "string") ids.add(item.id);
      } catch {
        // Malformed saved scene has no valid targets.
      }
    }
    for (const target of targets)
      if (!ids.has(target))
        throw Error("Material targets must be existing objects on this map.");
  }
  function publish(
    board: string,
    author: string,
    origin: Heading["origin"],
    entry: Material,
    run?: string,
    final?: boolean,
  ) {
    const { body, ...info } = entry;
    const id = randomUUID();
    const h: Heading = {
      ...info,
      author,
      origin,
      id,
      time: Date.now(),
      ...(run ? { run, final } : {}),
    };
    db.transaction(() => {
      boards.assertAlive(board);
      if (entry.previous) current(board, entry.previous);
      validateTargets(board, entry.targets);
      db.prepare(
        "INSERT INTO materials(board,id,header,body,previous) VALUES (?,?,?,?,?)",
      ).run(board, id, JSON.stringify(h), body, entry.previous ?? null);
      boards.event(board, "material", id, h.time);
    })();
    boards.touch(board);
    // The run transition publishes after both the material and status are durable.
    log(board, run ? "bb.published" : "memory.saved", {
      materialId: id,
      origin,
      run,
      final,
      title: h.title,
      worker: run ? author : undefined,
    });
    notify(board);
    return id;
  }
  function memory(board: string, author: string, command: MemoryCommand) {
    const { action, entry, id, query, offset = 0 } = command;
    if (action === "remember") {
      if (!entry)
        throw Error("Supply entry with title, body, source and targets.");
      return { id: publish(board, author, "voice", entry) };
    }
    if (action === "versions") {
      if (!id) throw Error("Use a material id to list versions.");
      const rows = chain(board, id);
      const total = rows.length;
      return {
        items: rows.map((row) => ({
          ...headingOf(row),
          versions: total,
        })),
      };
    }
    if (action === "read") {
      if (!id) throw Error("Use a material id from search.");
      const row = read(board, id),
        stored = versionRow.get(board, id),
        header: Heading = stored ? headingOf(stored) : JSON.parse(row.header);
      const info = versionInfo(board);
      const count = info.counts.get(id);
      const head = info.heads.get(id);
      if (count) header.versions = count;
      if (head) header.head = head;
      // Page long tool results without truncating the stored material.
      const end = offset + 12000;
      log(board, "memory.read", {
        materialId: id,
        run: header.run,
        offset,
        end: Math.min(end, row.body.length),
      });
      return {
        items: [header],
        body: row.body.slice(offset, end),
        ...(end < row.body.length ? { next: end } : {}),
      };
    }
    // A natural-language query can describe several different records.
    const words = [
      ...new Set(query?.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu)),
    ];
    let matches = list(board).filter(
      (h) => !command.run || h.run === command.run,
    );
    if (words.length) {
      matches = matches
        .map((h) => {
          const title = [h.title, h.source, ...h.targets, h.id, h.run]
            .join(" ")
            .toLocaleLowerCase();
          const body = read(board, h.id).body.toLocaleLowerCase();
          const score = words.reduce(
            (sum, w) =>
              sum + (title.includes(w) ? 2 : body.includes(w) ? 1 : 0),
            0,
          );
          return { h, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((item) => item.h);
    }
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

  const jobs = createTasks(
    bb,
    log,
    notify,
    (board, worker, entry, run, final) =>
      publish(board, worker, "agent", entry, run, final),
    boards,
  );
  async function activity(board: string) {
    await jobs.reconcile(board);
    const links = watches.all(board);
    const tasks: Activity[] = jobs.pending(board);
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
      tasks.push(...result.map((t) => jobs.detail(board, t)));
    }
    const materials = list(board);
    const published = new Map<string, Heading>();
    for (const task of tasks) {
      if (!task.run) continue;
      const row = runMaterials.get(board, task.run);
      const latest = row ? (JSON.parse(row.header) as Heading) : undefined;
      if (latest) {
        task.materialId = latest.id;
        if (!materials.some((m) => m.id === latest.id))
          published.set(latest.id, latest);
      }
      if (task.outcome === "complete" && !latest?.final)
        task.outcome = "result unavailable";
    }
    if (published.size)
      materials.push(
        ...withVersions(board, [...materials, ...published.values()]).slice(
          materials.length,
        ),
      );
    return { tasks, materials };
  }
  return {
    read,
    publish,
    jobs,
    eraseBoard(board: string) {
      const parents = watchers.all(board);
      db.prepare("DELETE FROM watching WHERE board=?").run(board);
      db.prepare("DELETE FROM materials WHERE board=?").run(board);
      notify(board);
      for (const { board: parent } of parents) notify(parent);
    },
    rpc: {
      boardFor: async (id: string) => {
        await boards.ready;
        return boards.selected(id);
      },
      boards: (input: z.infer<typeof workContract.boards.input>) => {
        const request =
          typeof input === "string"
            ? { thread: input, panel: undefined }
            : input;
        return boards.list(request.thread, request.panel);
      },
      confirmPanel: ({
        thread,
        panel,
        lease,
      }: z.infer<typeof workContract.confirmPanel.input>) =>
        boards.confirmPanel(thread, panel, lease),
      closePanel: ({
        thread,
        panel,
      }: z.infer<typeof workContract.closePanel.input>) =>
        boards.closePanel(thread, panel),
      reserveBoardSwitch: ({
        thread,
        panel,
        generation,
        guard,
      }: z.infer<typeof workContract.reserveBoardSwitch.input>) =>
        boards.reserveBoardSwitch(thread, panel, generation, guard),
      cancelBoardSwitch: ({
        thread,
        panel,
        generation,
      }: z.infer<typeof workContract.cancelBoardSwitch.input>) =>
        boards.cancelBoardSwitch(thread, panel, generation),
      boardSwitchStatus: ({
        thread,
        panel,
        id,
        call,
        boardId,
      }: z.infer<typeof workContract.boardSwitchStatus.input>) =>
        boards.switchStatus(thread, { id, boardId, panel, call }),
      boardState: ({
        thread,
        panel,
        generation,
      }: z.infer<typeof workContract.boardState.input>) =>
        boards.panelState(thread, panel, generation),
      openBoard: ({
        thread,
        board,
        generation,
        panel,
        lease,
        ticket,
        guard,
      }: z.infer<typeof workContract.openBoard.input>) =>
        boards.open(thread, board, generation, {
          panel,
          lease,
          ticket,
          guard,
        }),
      createBoard: ({
        thread,
        name,
        generation,
        panel,
        lease,
        ticket,
      }: z.infer<typeof workContract.createBoard.input>) =>
        boards.create(thread, name, generation, {
          panel,
          lease,
          ticket,
        }),
      renameBoard: ({
        thread,
        board,
        name,
      }: z.infer<typeof workContract.renameBoard.input>) => {
        if (boards.role(thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        return boards.rename(thread, board, name);
      },
      archiveBoard: ({
        thread,
        board,
        archived,
      }: z.infer<typeof workContract.archiveBoard.input>) => {
        if (boards.role(thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        return boards.archive(thread, board, archived);
      },
      visitBoard: ({
        thread,
        board,
        visit,
      }: z.infer<typeof workContract.visitBoard.input>) =>
        boards.visit(thread, board, visit),
      markBoardSeen: ({
        thread,
        board,
        rev,
        event,
        visit,
      }: z.infer<typeof workContract.markBoardSeen.input>) =>
        boards.markSeen(thread, board, rev, event, visit),
      deleteBoard: ({
        thread,
        board,
      }: z.infer<typeof workContract.deleteBoard.input>) => {
        if (boards.role(thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        return boards.remove(thread, board);
      },
      tasks: async (req: z.infer<typeof taskRequest>) => {
        if (req.command.action === "list") {
          await boards.authorize(req.thread, req.board);
          return {
            boardId: req.board,
            tasks: (await activity(req.board)).tasks,
          };
        }
        if (boards.role(req.thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        return { boardId: req.board, ...(await jobs.command(req)) };
      },
      workspace: async ({
        thread,
        board,
        visit,
      }: z.infer<typeof workContract.workspace.input>) => {
        await boards.authorize(thread, board);
        boards.rememberVisitHead(board, visit);
        const result = await activity(board);
        return { ...result, event: boards.latestEvent(board) };
      },
      async candidates(threadId: string) {
        const { projectId } = await api.get({ threadId });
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
        thread,
        board,
        worker,
        watch,
        targets,
      }: z.infer<typeof watchCommand>) {
        await boards.authorize(thread, board);
        if (watch) {
          const [owner, t] = await Promise.all(
            [thread, worker].map((threadId) => api.get({ threadId })),
          );
          if (
            t.projectId !== owner.projectId ||
            t.visibility === "hidden" ||
            t.deletedAt ||
            t.archivedAt
          )
            throw Error("Select an open thread in this project.");
          db.transaction(() => {
            boards.assertAlive(board);
            db.prepare("INSERT OR REPLACE INTO watching VALUES (?,?,?)").run(
              board,
              worker,
              JSON.stringify(targets),
            );
          })();
        } else {
          jobs.dismiss(board, worker);
          db.prepare("DELETE FROM watching WHERE board=? AND worker=?").run(
            board,
            worker,
          );
        }
        notify(board);
        log(board, "bb.watch", {
          worker,
          action: watch ? "watch" : "unwatch",
          targets,
        });
        return null;
      },
      remember: ({
        thread,
        board,
        entry,
      }: {
        thread: string;
        board: string;
        entry: Material;
      }) =>
        boards.exclusive(board, async () => {
          if (boards.role(thread))
            throw Error(
              "Delegated Flux threads use native tools with an active run ID.",
            );
          await boards.authorizeLocked(thread, board);
          const id = publish(board, thread, "user", entry);
          return { boardId: board, id };
        }),
      forget: async ({
        thread,
        board,
        id,
      }: {
        thread: string;
        board: string;
        id: string;
      }) => {
        if (boards.role(thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        await boards.authorize(thread, board);
        current(board, id);
        db.prepare(
          `WITH RECURSIVE versions(id) AS (
        SELECT ? UNION ALL SELECT m.previous FROM materials m JOIN versions v ON m.id=v.id WHERE m.board=? AND m.previous IS NOT NULL)
        DELETE FROM materials WHERE board=? AND id IN (SELECT id FROM versions)`,
        ).run(id, board, board);
        log(board, "memory.deleted", { materialId: id });
        notify(board);
        return null;
      },
      place: ({
        thread,
        board,
        visit,
      }: {
        thread: string;
        board: string;
        visit?: string;
      }) => boards.place(thread, board, visit),
      savePlace: ({
        thread,
        board,
        place,
      }: {
        thread: string;
        board: string;
        place: z.infer<typeof placeInput>;
      }) => boards.savePlace(thread, board, place),
      memory: async ({
        thread,
        board,
        command,
      }: {
        thread: string;
        board: string;
        command: MemoryCommand;
      }) => {
        if (command.action === "remember" && boards.role(thread))
          throw Error(
            "Delegated Flux threads use native tools with an active run ID.",
          );
        await boards.authorize(thread, board);
        return { boardId: board, ...memory(board, thread, command) };
      },
    },
    memory,
  };
}
