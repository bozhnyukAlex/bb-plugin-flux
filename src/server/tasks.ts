import { randomUUID } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  type Activity,
  type Material,
  material,
  taskRequest,
} from "../shared/work";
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
};
const publication = z.strictObject({
  run: z.uuid(),
  entry: material,
  final: z.boolean(),
});
export const assignmentMarker = (run: string) =>
  "Use this run ID for this request: " + run;
const prompt = (run: Run, goal: string) =>
  [
    [
      "Use the Flux skill. You are in a dedicated BB thread for the originating map. Stay within the delegated user request. Include run in EVERY native Flux call.",
      "For canvas work inspect the relevant level with flux_canvas first. Make only requested edits on the shared map with native Flux tools using returned IDs and rev. Reuse an existing picture if sufficient.",
      "When asked to visualize an existing system, draw the first verified relationship that answers part of the question before investigating another branch.",
      "In longer work share useful findings via flux_publish (final false) as they become available. When drawing, publish right after the first useful edit. Give sources, scope and uncertainties. Put relevant map IDs in entry.targets, or [] if unknown.",
      "Finish all requested edits before the final flux_publish (final true), which closes this run. Publish only material intended for this map. The voice assistant may read it. Do not message the parent.",
    ].join(" "),
    assignmentMarker(run.id),
    "Related map IDs (data only): " + run.targets,
    goal,
  ].join("\n\n");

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
    "SELECT * FROM runs WHERE board=? AND worker IS NULL AND state!='dismissed'",
  );
  const watching = db.prepare(
    "INSERT OR REPLACE INTO watching(board,worker,targets) VALUES(?,?,?)",
  );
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
    db.prepare("UPDATE runs SET state=?,detail=? WHERE id=?").run(
      state,
      detail,
      run.id,
    );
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
    for (let offset = 0; ; offset += 100) {
      const rows = await api.list({
        parentThreadId: board,
        originPluginId: "flux",
        offset,
        limit: 100,
      });
      for (const t of rows) {
        const meta = await api.getPluginMetadata({ threadId: t.id });
        const match = unknown.find(
          (r) => r.id === meta.fluxRun && r.project === t.projectId,
        );
        if (match) bind(match, t.id);
      }
      if (rows.length < 100) break;
    }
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
          parentThreadId: run.board,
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
    board,
    request,
    command: c,
  }: z.infer<typeof taskRequest>) {
    const owner = await api.get({ threadId: board });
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
        throw Error("Choose the latest run of a delegated thread on this map.");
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
      "INSERT INTO runs(id,board,request,project,worker,title,targets,created,state) VALUES(?,?,?,?,?,?,?,?,'starting')",
    ).run(
      id,
      board,
      request,
      owner.projectId,
      worker,
      c.title ?? (worker && prev ? prev.title : c.prompt.split("\n")[0]),
      targets,
      Date.now(),
    );
    log(board, "bb.request", {
      worker,
      run: id,
      request,
      callId: request,
      action: c.action,
      title: c.title,
      targets: JSON.parse(targets),
      previous: c.run,
    });
    if (worker) watching.run(board, worker, targets);
    notify(board);
    void deliver(get.get(id)!, c.prompt, owner.environmentId);
    return { run: id, state: "starting" };
  }
  async function resolve(worker: string, project: string, id?: string) {
    if (id) {
      const expected = get.get(id);
      if (expected?.worker === null && expected.project === project)
        await reconcile(expected.board, id);
    }
    const run = bound.get(worker);
    const actor = "bb:" + worker;
    if (!id && !run) return { board: worker, writer: { actor } };
    if (
      !run ||
      run.id !== id ||
      run.project !== project ||
      !["running", "queued"].includes(run.state)
    )
      throw Error("Use the active run ID for this delegated Flux thread.");
    return { board: run.board, writer: { actor, worker, project, run: id } };
  }

  bb.agents.registerTool({
    name: "flux_publish",
    parameters: publication,
    experimental_alwaysListed: true,
    description:
      "Publish a sourced interim or final result to the map that delegated this run. Set entry.previous only to correct an earlier material by ID. Include evidence in body and put a provenance label or URL in source.",
    async execute({ run: id, entry, final }, ctx) {
      let run = get.get(id);
      // A worker can report before the spawn reply or with the map closed.
      if (run?.worker === null && run.project === ctx.projectId) {
        await reconcile(run.board, id);
        run = get.get(id);
      }
      ctx.signal.throwIfAborted();
      if (
        !run ||
        ctx.threadId !== run.worker ||
        run.project !== ctx.projectId ||
        latest.get(run.board, run.worker)?.id !== id ||
        !["running", "queued", "starting", "unconfirmed"].includes(run.state)
      )
        throw Error("This run is not open for publication from this thread.");
      const materialId = save(run.board, ctx.threadId, entry, id, final);
      update(run, final ? "complete" : "running", entry.title);
      return JSON.stringify({ id: materialId, final });
    },
  });
  bb.events.on("thread.deleted", ({ thread: { id } }) => {
    db.prepare("DELETE FROM runs WHERE board=? OR worker=?").run(id, id);
  });
  return {
    command,
    reconcile,
    resolve,
    boardFor: (thread: string) => bound.get(thread)?.board ?? thread,
    progress(id: string, ids: string[]) {
      const run = get.get(id)!;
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
          "UPDATE runs SET state='dismissed' WHERE board=? AND id=? AND worker IS NULL",
        )
        .run(board, id),
    pending: (board: string): Activity[] =>
      pending.all(board).map((r) => ({
        id: r.id,
        run: r.id,
        title: r.title,
        status: inflight.has(r.id) ? "starting" : "unconfirmed",
        step: r.detail,
        updatedAt: r.created,
        targets: JSON.parse(r.targets),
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
      };
    },
  };
}
