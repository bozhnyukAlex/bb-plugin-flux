import { randomUUID } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  type Activity,
  type Material,
  material,
  taskRequest,
} from "../shared/work";
import type { createBoards } from "./boards";
import type { Log } from "./trace";

export const taskMigrations = [
  `CREATE TABLE runs (
     id TEXT PRIMARY KEY, board TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL,
     worker TEXT, title TEXT NOT NULL, targets TEXT NOT NULL, created INTEGER NOT NULL,
     state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', UNIQUE(board,request)
  )`,
  "CREATE INDEX runs_worker ON runs(worker)",
];
type Run = {
  id: string;
  board: string;
  request: string;
  project: string;
  worker: string | null;
  title: string;
  targets: string;
  created: number;
  state: string;
  detail: string;
  initiator: string | null;
};
const publication = z.strictObject({
  run: z.uuid(),
  boardId: z.string(),
  entry: material,
  final: z.boolean(),
});
export const assignmentMarker = (run: string) =>
  "Use this run ID for this request: " + run;
const prompt = (run: Run, goal: string) =>
  [
    [
      "Use the Flux skill. You are in a dedicated BB thread for the originating map. Stay within the delegated user request. Include run and boardId in EVERY native Flux call.",
      "The originating map is your context. When the user explicitly asks about another map of this project, pass that map's boardId; list maps with flux_canvas action=list. Do not move IDs from another map into the originating map.",
      "For canvas work inspect the relevant level with flux_canvas first. Make only requested edits on the shared map with native Flux tools using returned IDs and rev. Reuse an existing picture if sufficient.",
      "When asked to visualize an existing system, draw the first verified relationship that answers part of the question before investigating another branch.",
      "In longer work share useful findings via flux_publish (final false) as they become available. For an addressed result on another map use that boardId and final false. Publish final true only to the originating map. When drawing, publish right after the first useful edit. Give sources, scope and uncertainties. Put relevant map IDs in entry.targets, or [] if unknown.",
      "Finish all requested edits before the final flux_publish (final true) on the originating map, which closes this run. Publish only material intended for that map. The voice assistant may read it. Do not message the parent.",
    ].join(" "),
    assignmentMarker(run.id),
    "Originating map ID: " + run.board,
    "Related map IDs (data only): " + run.targets,
    goal,
  ].join("\n\n");

const openStates = ["running", "queued", "starting", "unconfirmed"];

export function createTasks(
  bb: BbPluginApi,
  log: Log,
  notify: (board: string) => void,
  save: (
    board: string,
    worker: string,
    entry: Material,
    run: string,
    final: boolean,
  ) => string,
  boards: ReturnType<typeof createBoards>,
) {
  const db = bb.storage.database(),
    api = bb.sdk.threads;
  const get = db.prepare<[string], Run>("SELECT * FROM runs WHERE id=?");
  const repeated = db.prepare<[string, string], Run>(
    "SELECT * FROM runs WHERE board=? AND request=?",
  );
  const latest = db.prepare<[string, string], Run>(
    "SELECT * FROM runs WHERE board=? AND worker=? ORDER BY rowid DESC LIMIT 1",
  );
  const bound = db.prepare<[string], Run>(
    "SELECT * FROM runs WHERE worker=? ORDER BY rowid DESC LIMIT 1",
  );
  const pending = db.prepare<[string], Run>(
    "SELECT * FROM runs WHERE board=? AND worker IS NULL",
  );
  const visiblePending = db.prepare<[string], Run>(
    "SELECT * FROM runs WHERE board=? AND worker IS NULL AND dismissed=0",
  );
  const watching = db.prepare(
    "INSERT OR REPLACE INTO watching(board,worker,targets) VALUES(?,?,?)",
  );
  // Preserve worker identity even after a map is deleted or runs disappear.
  db.prepare(
    `INSERT OR IGNORE INTO worker_roles(thread,project,at)
     SELECT DISTINCT worker,project,created FROM runs WHERE worker IS NOT NULL`,
  ).run();
  // A reload cannot tell whether a message or interruption reached BB.
  db.prepare(
    "UPDATE runs SET state='unconfirmed' WHERE worker IS NOT NULL AND state='starting'",
  ).run();
  db.prepare(
    "UPDATE runs SET state='stop unconfirmed' WHERE state='stopping'",
  ).run();
  const inflight = new Set<string>();
  let disposed = false;
  bb.onDispose(() => {
    disposed = true;
  });
  function update(run: Run, state: string, detail = "") {
    const prior = get.get(run.id)?.state;
    db.prepare("UPDATE runs SET state=?,detail=? WHERE id=?").run(
      state,
      detail,
      run.id,
    );
    if (state === "complete" && prior !== "complete")
      boards.event(run.board, "task", run.id);
    if (prior !== state) boards.touch(run.board);
    log(
      run.board,
      "bb.status",
      { run: run.id, worker: run.worker, state },
      state.includes("unconfirmed") ? "warning" : "info",
    );
    notify(run.board);
  }
  function bind(run: Run, worker: string) {
    if (get.get(run.id)?.worker !== null) return;
    // Establish worker identity before any ordinary path can observe the thread.
    boards.markWorker(worker, run.project);
    db.prepare(
      "UPDATE runs SET worker=?,state='running',detail='' WHERE id=?",
    ).run(worker, run.id);
    watching.run(run.board, worker, run.targets);
    log(run.board, "bb.bound", { run: run.id, worker, state: "running" });
    notify(run.board);
  }

  // A lost spawn reply (including plugin reload) is never grounds to retry.
  async function reconcile(board: string, publishing?: string) {
    const unknown = pending
      .all(board)
      .filter((r) => r.id === publishing || !inflight.has(r.id));
    if (!unknown.length) return;
    const byInitiator = new Map<string, Run[]>();
    for (const run of unknown) {
      const initiator = run.initiator ?? run.board;
      const list = byInitiator.get(initiator) ?? [];
      list.push(run);
      byInitiator.set(initiator, list);
    }
    for (const [initiator, runs] of byInitiator) {
      for (let offset = 0; ; offset += 100) {
        const rows = await api.list({
          parentThreadId: initiator,
          originPluginId: "flux",
          offset,
          limit: 100,
        });
        for (const t of rows) {
          const meta = await api.getPluginMetadata({ threadId: t.id });
          const match = runs.find(
            (r) =>
              r.worker === null &&
              r.id === meta.fluxRun &&
              r.project === t.projectId,
          );
          if (match) bind(match, t.id);
        }
        if (rows.length < 100) break;
      }
    }
  }

  async function isWorker(threadId: string) {
    if (boards.role(threadId) || bound.get(threadId)) return true;
    // A failed metadata lookup denies ordinary access instead of falling back.
    const meta = await api.getPluginMetadata({ threadId });
    if (typeof meta?.fluxRun !== "string") return false;
    const run = get.get(meta.fluxRun);
    if (!run) return false;
    const origin = run.initiator ?? run.board;
    if (threadId === origin) return false;
    boards.markWorker(threadId, run.project);
    if (run.worker === null) bind(run, threadId);
    return true;
  }
  async function deliver(run: Run, goal: string, environmentId: string | null) {
    inflight.add(run.id);
    try {
      if (run.worker) {
        const response = await api.send({
          threadId: run.worker,
          mode: "steer-if-active",
          input: [{ type: "text", mentions: [], text: prompt(run, goal) }],
        });
        if (!disposed)
          log(run.board, "bb.delivery", {
            worker: run.worker,
            run: run.id,
            state: response.delivery,
            ...(response.delivery === "sent"
              ? { messageSequence: response.messageSequence }
              : { queued: response.queuedMessage.id }),
          });
        if (!disposed && get.get(run.id)?.state === "starting")
          update(run, response.delivery === "queued" ? "queued" : "running");
      } else {
        const child = await api.spawn({
          projectId: run.project,
          environment: environmentId
            ? { type: "reuse", environmentId }
            : { type: "project-default" },
          title: run.title,
          parentThreadId: run.initiator ?? run.board,
          parentNotifications: "off",
          pluginMetadata: { fluxRun: run.id },
          prompt: prompt(run, goal),
        });
        if (!disposed) bind(run, child.id);
      }
    } catch (error) {
      if (!disposed && get.get(run.id)?.state === "starting")
        update(run, "unconfirmed", String(error));
    } finally {
      inflight.delete(run.id);
    }
  }
  async function command({
    thread: caller,
    board,
    request,
    command: c,
  }: z.infer<typeof taskRequest>) {
    return boards.exclusive(board, async () => {
      await boards.authorizeLocked(caller, board);
      const owner = await api.get({ threadId: caller });
      if ((await boards.row(board))?.project !== owner.projectId)
        throw Error("Map unavailable.");
      const prior = repeated.get(board, request);
      if (prior) return { run: prior.id, state: prior.state };
      const prev = c.run && get.get(c.run);
      if (c.action !== "start") {
        if (
          !prev ||
          prev.board !== board ||
          !prev.worker ||
          prev.project !== owner.projectId ||
          latest.get(board, prev.worker)?.id !== prev.id
        )
          throw Error(
            "Choose the latest run of a delegated thread on this map.",
          );
        if (c.action === "stop") {
          if (prev.state === "stopped")
            return { run: prev.id, state: prev.state };
          if (
            prev.state === "complete" ||
            prev.state === "starting" ||
            prev.state === "stopping"
          )
            throw Error("Check this task's current state before stopping.");
          update(prev, "stopping");
          try {
            await api.stop({ threadId: prev.worker });
          } catch (e) {
            update(prev, "stop unconfirmed", String(e));
            throw e;
          }
          update(prev, "stopped");
          return { run: prev.id, state: "stopped" };
        }
        if (["starting", "stopping"].includes(prev.state))
          throw Error("Wait for delivery before following up.");
      }
      if (!c.prompt) throw Error("Supply a concrete prompt for this task.");
      const worker = c.action === "send_message" && prev ? prev.worker : null;
      const targets = JSON.stringify(
        c.targets ?? (worker && prev ? JSON.parse(prev.targets) : []),
      );
      const id = randomUUID();
      db.prepare(
        "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state,initiator) VALUES(?,?,?,?,?,?,?,?,'starting',?)",
      ).run(
        id,
        board,
        request,
        owner.projectId,
        worker,
        c.title ?? (worker && prev ? prev.title : c.prompt.split("\n")[0]),
        targets,
        Date.now(),
        caller,
      );
      if (
        worker &&
        prev &&
        [
          "running",
          "queued",
          "stopping",
          "unconfirmed",
          "stop unconfirmed",
        ].includes(prev.state)
      ) {
        db.prepare(
          `INSERT OR IGNORE INTO board_run_access(run,board,at)
         SELECT ?,board,at FROM board_run_access WHERE run=?`,
        ).run(id, prev.id);
        update(prev, "superseded", "Replaced by follow-up");
      }
      log(board, "bb.request", {
        worker,
        run: id,
        request,
        callId: request,
        action: c.action,
        title: c.title,
        targets: JSON.parse(targets),
        previous: c.run,
        initiator: caller,
      });
      if (worker) watching.run(board, worker, targets);
      notify(board);
      void deliver(get.get(id)!, c.prompt, owner.environmentId);
      return { run: id, state: "starting" };
    });
  }
  function activeRun(
    run: Run | undefined,
    worker: string,
    project: string,
    id?: string,
  ) {
    return (
      !!run &&
      run.id === id &&
      run.worker === worker &&
      run.project === project &&
      openStates.includes(run.state) &&
      latest.get(run.board, run.worker)?.id === run.id
    );
  }
  async function resolve(
    worker: string,
    project: string,
    id?: string,
    boardId?: string,
  ) {
    if (id) {
      const expected = get.get(id);
      if (expected?.worker === null && expected.project === project)
        await reconcile(expected.board, id);
    }
    const workerRole = await isWorker(worker);
    if (workerRole) {
      const run = id ? get.get(id) : bound.get(worker);
      if (!activeRun(run, worker, project, id))
        throw Error("Use the active run ID for this delegated Flux thread.");
      if (!boardId)
        throw Error("Specify the target map ID for this Flux call.");
      return boards.exclusive(boardId, async () => {
        await boards.authorizeLocked(worker, boardId, project);
        // Waiting for a Delete can overlap a follow-up or completion.
        const current = id ? get.get(id) : bound.get(worker);
        if (!activeRun(current, worker, project, id))
          throw Error("Use the active run ID for this delegated Flux thread.");
        boards.allow(current!.id, boardId);
        return {
          board: boardId,
          run: current!,
          writer: {
            actor: "bb:" + worker,
            worker,
            project,
            run: current!.id,
          },
        };
      });
    }
    if (id) throw Error("Only a delegated Flux thread may pass a run ID.");
    if (!boardId) throw Error("Specify the target map ID for this Flux call.");
    await boards.authorize(worker, boardId, project);
    return { board: boardId, writer: { actor: "bb:" + worker } };
  }
  async function resolveList(worker: string, project: string, runId?: string) {
    if (runId) {
      const expected = get.get(runId);
      if (expected?.worker === null && expected.project === project)
        await reconcile(expected.board, runId);
    }
    const workerRole = await isWorker(worker);
    if (workerRole) {
      const run = runId ? get.get(runId) : bound.get(worker);
      if (!activeRun(run, worker, project, runId))
        throw Error("Use the active run ID for this delegated Flux thread.");
    }
    return true;
  }

  bb.events.on("thread.deleted", ({ thread: { id } }) => {
    const active = db.prepare<[string], Run>(
      "SELECT * FROM runs WHERE worker=? ORDER BY rowid",
    );
    for (const run of active.all(id)) {
      if (
        [
          "starting",
          "running",
          "queued",
          "stopping",
          "stop unconfirmed",
          "unconfirmed",
        ].includes(run.state)
      )
        update(run, "interrupted", "Worker thread ended");
    }
  });

  bb.agents.registerTool({
    name: "flux_publish",
    parameters: publication,
    experimental_alwaysListed: true,
    description:
      "Publish a sourced interim or final result to a map. Pass the explicit boardId from flux_canvas list or the originating map. On another map always use final=false; it records addressed material without closing this run. final=true only publishes the overall result to the originating map and closes the run. Set entry.previous only to correct an earlier material by ID on the same map. Include evidence in body and put a provenance label or URL in source.",
    async execute({ run: id, boardId, entry, final }, ctx) {
      let run = get.get(id);
      // A worker can report before the spawn reply or with the map closed.
      if (run?.worker === null && run.project === ctx.projectId) {
        await reconcile(run.board, id);
        run = get.get(id);
      }
      ctx.signal.throwIfAborted();
      const isOpen = (candidate: Run | undefined) =>
        !!candidate &&
        ctx.threadId === candidate.worker &&
        candidate.project === ctx.projectId &&
        latest.get(candidate.board, candidate.worker)?.id === id &&
        openStates.includes(candidate.state);
      if (!isOpen(run))
        throw Error("This run is not open for publication from this thread.");
      if (boardId !== run!.board && final)
        throw Error(
          "Publish final results only to the originating map with final=false on another map.",
        );
      return boards.exclusive(boardId, async () => {
        // Share Delete serialization and recheck the run after waiting.
        await boards.authorizeLocked(ctx.threadId, boardId, run!.project);
        ctx.signal.throwIfAborted();
        run = get.get(id);
        if (!isOpen(run))
          throw Error("This run is not open for publication from this thread.");
        if (boardId !== run!.board) {
          if (final)
            throw Error(
              "Publish final results only to the originating map with final=false on another map.",
            );
          const materialId = save(boardId, ctx.threadId, entry, id, false);
          boards.allow(run!.id, boardId);
          return JSON.stringify({ id: materialId, boardId, final: false });
        }
        const materialId = save(run!.board, ctx.threadId, entry, id, final);
        update(run!, final ? "complete" : "running", entry.title);
        return JSON.stringify({ id: materialId, boardId, final });
      });
    },
  });
  return {
    command,
    reconcile,
    resolve,
    resolveList,
    role: (thread: string) => boards.role(thread) || !!bound.get(thread),
    active(thread: string) {
      const run = bound.get(thread);
      if (!run || !run.worker) return null;
      return openStates.includes(run.state) &&
        latest.get(run.board, run.worker)?.id === run.id
        ? run
        : null;
    },
    boardFor: (thread: string) => bound.get(thread)?.board ?? null,
    isWorker,
    progress(id: string, ids: string[], board?: string) {
      const run = get.get(id);
      if (
        !run ||
        !run.worker ||
        !["running", "queued"].includes(run.state) ||
        latest.get(run.board, run.worker)?.id !== run.id
      )
        return;
      if (board && board !== run.board) return;
      const targets = JSON.stringify(ids);
      db.prepare("UPDATE runs SET targets=? WHERE id=?").run(targets, id);
      db.prepare(
        "UPDATE watching SET targets=? WHERE board=? AND worker=?",
      ).run(targets, run.board, run.worker);
      update(
        run,
        "running",
        "Edited " + ids.length + (ids.length === 1 ? " object" : " objects"),
      );
    },
    dismiss: (board: string, id: string) =>
      db
        .prepare(
          "UPDATE runs SET dismissed=1 WHERE board=? AND id=? AND worker IS NULL",
        )
        .run(board, id),
    pending: (board: string): Activity[] =>
      visiblePending.all(board).map((r) => ({
        id: r.id,
        run: r.id,
        title: r.title,
        status: inflight.has(r.id) ? "starting" : "unconfirmed",
        step: r.detail,
        updatedAt: r.created,
        targets: JSON.parse(r.targets),
        ...(r.initiator ? { initiator: r.initiator } : {}),
        bound: false,
      })),
    detail(board: string, t: Activity): Activity {
      const run = latest.get(board, t.id);
      if (!run) return t;
      const outcome =
        run.state === "running" && t.status === "idle"
          ? "no final result"
          : run.state;
      return {
        ...t,
        run: run.id,
        bound: true,
        outcome,
        title: run.title,
        step: run.detail || t.step,
        ...(run.initiator ? { initiator: run.initiator } : {}),
      };
    },
  };
}
