import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import type { Scene } from "../shared/scene";
import {
  type Emit,
  eventQuery,
  panelEvent,
  type Recording,
  recording,
  traceDetail,
  traceKey,
  traceQuery,
  traceRow,
  type TraceSession,
  traceSession,
} from "../shared/trace";
import { thread } from "../shared/work";
import type { createBoards } from "./boards";
import { runDetail, runQuery, runReader } from "./trace-run";

export const traceMigrations = [
  "CREATE TABLE recordings (id TEXT PRIMARY KEY, board TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, reason TEXT, bytes INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX recordings_board ON recordings(board,started)",
  "CREATE TABLE trace_events (session TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, level TEXT NOT NULL, summary TEXT NOT NULL, worker TEXT, image INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session,seq))",
];
const boundKey = z.strictObject({ thread, board: thread, session: z.uuid() });
const stopKey = boundKey.extend({ panel: z.uuid().optional() });
export const traceContract = {
  sessions: {
    input: z.strictObject({ thread, board: thread }),
    output: z.array(traceSession),
  },
  startTrace: {
    input: z.strictObject({ thread, board: thread, panel: z.uuid() }),
    output: recording,
  },
  startTraceResult: {
    input: z.strictObject({ thread, board: thread, panel: z.uuid() }),
    output: recording.nullable(),
  },
  stopTrace: { input: stopKey, output: z.null() },
  deleteTrace: { input: boundKey, output: z.null() },
  record: { input: panelEvent.extend({ thread }), output: z.null() },
  traceRun: { input: runQuery.extend({ thread }), output: runDetail },
  trace: { input: traceQuery.extend({ thread }), output: z.array(traceRow) },
  traceEvent: { input: eventQuery.extend({ thread }), output: traceDetail },
  traceImage: { input: eventQuery.extend({ thread }), output: z.string() },
};

export type Log = (board: string, ...args: Parameters<Emit>) => void;
type Key = z.infer<typeof traceKey>;
type EventQuery = z.infer<typeof eventQuery>;
const limit = 128 * 1024 * 1024;
const pageSize = 100;

export function traceArguments(name: string, args: string) {
  if (name === "memory") return;
  if (name !== "edit_graph" && name !== "update_objects") return args;
  try {
    return JSON.stringify(JSON.parse(args), (key, value) =>
      key === "inputs" || key === "initial" ? undefined : value,
    );
  } catch {
    // Invalid JSON cannot be safely stripped of form values.
    return;
  }
}

// Both tool transports retain the structured report in output. Surface only
// new concerns in the warning filter to avoid repeating known issues on edits.
export function layoutTrace(result: object) {
  if (
    !result ||
    typeof result !== "object" ||
    !("layout" in result) ||
    !result.layout ||
    typeof result.layout !== "object"
  )
    return;
  const report = result.layout;
  if (!("total" in report))
    return { message: "layout unavailable", warning: true };
  const changes =
    "changes" in report && Array.isArray(report.changes)
      ? report.changes
      : undefined;
  const warning = changes
    ? changes.some((c) => c?.change !== "resolved")
    : Boolean(report.total);
  const first = changes?.[0];
  const message = ["layout " + report.total, first?.change, first?.kind]
    .filter(Boolean)
    .join(" ");
  return { message, warning };
}

function summary(data: object) {
  return Object.entries(data)
    .flatMap(([k, v]) =>
      [
        "action",
        "tool",
        "text",
        "error",
        "message",
        "state",
        "rev",
        "direction",
        "title",
        "reason",
        "target",
        "code",
        "status",
      ].includes(k) &&
      (typeof v === "string" || typeof v === "number")
        ? [k === "rev" ? "rev " + v : String(v)]
        : [],
    )
    .join(" · ")
    .slice(0, 200);
}

// Persist map definitions, never browser URLs or the live contents of forms.
export function snapshot(scene: Scene) {
  return {
    ...scene,
    nodes: scene.nodes.map((n) =>
      n.kind === "browser" || n.kind === "widget"
        ? { id: n.id, kind: n.kind, x: n.x, y: n.y, parent: n.parent }
        : n,
    ),
  };
}

export function createTrace(
  bb: BbPluginApi,
  read: (board: string) => Scene,
  boards: ReturnType<typeof createBoards>,
) {
  const db = bb.storage.database();
  const root = join(bb.storage.experimental_directory(), "traces");
  const dir = (id: string) => join(root, z.uuid().parse(id));
  const active = new Map<
    string,
    Recording & { thread: string; timer: ReturnType<typeof setTimeout> }
  >();
  const owners = new Map<string, { panel: string; thread: string }>();
  const ownerKey = (board: string, session: string) => board + "\0" + session;
  db.prepare(
    "UPDATE recordings SET ended=coalesce((SELECT max(at) FROM trace_events WHERE session=recordings.id),started),reason='Plugin restarted' WHERE ended IS NULL",
  ).run();
  const sessions = db.prepare<[string], Omit<TraceSession, "panel">>(
    "SELECT id,started,ended,reason,bytes,events FROM recordings WHERE board=? ORDER BY started DESC,rowid DESC",
  );
  function listed(board: string): TraceSession[] {
    const current = active.get(board);
    return sessions.all(board).map((session) => ({
      ...session,
      panel: current?.session === session.id ? current.panel : null,
    }));
  }
  const get = db.prepare<[string, string], TraceSession>(
    "SELECT * FROM recordings WHERE board=? AND id=?",
  );
  const insert = db.prepare(
    "INSERT INTO trace_events(session,seq,at,name,level,summary,worker,image,body) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  const count = db.prepare(
    "UPDATE recordings SET bytes=bytes+?,events=events+1 WHERE id=?",
  );
  const changed = (board: string) =>
    bb.realtime.publish("sessions:" + board, null);
  function check({ board, session }: Key) {
    const row = get.get(board, session);
    if (!row) throw Error("Recording unavailable on this map.");
    return row;
  }
  function stop(key: Key, reason: string) {
    const item = active.get(key.board);
    if (item?.session !== key.session) return;
    clearTimeout(item.timer);
    active.delete(key.board);
    db.prepare("UPDATE recordings SET ended=?,reason=? WHERE id=?").run(
      Date.now(),
      reason,
      key.session,
    );
    changed(key.board);
  }
  const append = db.transaction(
    (
      id: string,
      seq: number,
      name: string,
      level: string,
      data: object,
      body: string,
      size: number,
      image: boolean,
    ) => {
      insert.run(
        id,
        seq,
        Date.now(),
        name,
        level,
        summary(data),
        "worker" in data && typeof data.worker === "string"
          ? data.worker
          : null,
        Number(image),
        body,
      );
      count.run(size, id);
    },
  );
  function writer(board: string, binding?: Recording): Emit | undefined {
    const owner = active.get(board);
    if (
      !owner ||
      (binding &&
        (owner.session !== binding.session || owner.panel !== binding.panel))
    )
      return;
    return (name, data = {}, level = "info", png) => {
      if (active.get(board) !== owner) return;
      try {
        const row = check(owner),
          seq = row.events + 1,
          body = JSON.stringify(data);
        const bytes =
          Buffer.byteLength(body) +
          (png ? Buffer.byteLength(png, "base64") : 0);
        if (bytes + row.bytes > limit || bytes > 8 * 1024 * 1024)
          return stop(owner, "Size limit reached");
        if (png) {
          const path = dir(owner.session);
          mkdirSync(path, { recursive: true, mode: 0o700 });
          writeFileSync(join(path, seq + ".png"), Buffer.from(png, "base64"), {
            mode: 0o600,
          });
        }
        append(owner.session, seq, name, level, data, body, bytes, !!png);
      } catch {
        // Preserve the actual outcome of a tool or map write even if the
        // recording store itself can no longer be updated.
        try {
          stop(owner, "Recording failed");
        } catch {
          bb.log.error("Flux stopped recording after a storage failure.");
        }
      }
    };
  }
  const log: Log = (board, ...args) => writer(board)?.(...args);
  const erase = db.transaction((id: string) => {
    db.prepare("DELETE FROM trace_events WHERE session=?").run(id);
    db.prepare("DELETE FROM recordings WHERE id=?").run(id);
  });
  function remove(key: Key) {
    check(key);
    if (active.get(key.board)?.session === key.session)
      throw Error("Stop recording before deleting.");
    rmSync(dir(key.session), { recursive: true, force: true });
    erase(key.session);
    owners.delete(ownerKey(key.board, key.session));
  }
  function eraseBoard(board: string) {
    for (const row of sessions.all(board)) {
      const key = { board, session: row.id };
      stop(key, "Deleted");
      rmSync(dir(row.id), { recursive: true, force: true });
      erase(row.id);
    }
    db.prepare(
      "DELETE FROM trace_events WHERE session IN (SELECT id FROM recordings WHERE board=?)",
    ).run(board);
    db.prepare("DELETE FROM recordings WHERE board=?").run(board);
    for (const key of [...owners.keys()])
      if (key.startsWith(board + "\0")) owners.delete(key);
  }
  bb.onDispose(() => {
    for (const r of active.values()) clearTimeout(r.timer);
    active.clear();
  });
  const columns = `seq,at,name,level,
 CASE WHEN name IN ('speech.user','speech.assistant','panel.dictation.transcribed')
      THEN coalesce(substr(json_extract(body,'$.text'),1,4096),'')
      ELSE summary END summary,worker,image,
 CAST(json_extract(body,'$.id') AS TEXT) AS command,
 CAST(json_extract(body,'$.callId') AS TEXT) AS callId,
 CAST(json_extract(body,'$.durationMs') AS REAL) AS duration,
 CAST(json_extract(body,'$.run') AS TEXT) AS run,
 CAST(CASE WHEN name!='tool.dispatch' THEN json_extract(body,'$.operation') END AS TEXT) AS operation,
 CAST(json_extract(body,'$.call') AS TEXT) AS call,
 CAST(coalesce(json_extract(body,'$.response'),json_extract(body,'$.response_id')) AS TEXT) AS response,
 CAST(json_extract(body,'$.materialId') AS TEXT) AS material,
 CAST(json_extract(body,'$.capturedAt') AS INTEGER) AS capturedAt`;
  const list = db.prepare<[string, number, number, number], { image: number }>(
    `SELECT ${columns} FROM trace_events WHERE session=? AND seq>? AND (?=0 OR level!='info') ORDER BY seq LIMIT ?`,
  );
  function events(q: z.infer<typeof traceQuery>) {
    check(q);
    return list
      .all(q.session, q.after, Number(q.errors), pageSize)
      .map((r) => traceRow.parse({ ...r, image: !!r.image }));
  }
  const find = db.prepare<[string, number], { body: string; image: number }>(
    `SELECT ${columns},body FROM trace_events WHERE session=? AND seq=?`,
  );
  function detail(q: EventQuery) {
    check(q);
    const row = find.get(q.session, q.seq);
    if (!row) throw Error("Unknown trace event.");
    return traceDetail.parse({
      ...row,
      image: !!row.image,
      data: JSON.parse(row.body),
    });
  }
  function image(q: EventQuery) {
    if (!detail(q).image) throw Error("No image for this event.");
    return readFileSync(join(dir(q.session), q.seq + ".png"), "base64");
  }
  const traceRun = runReader(bb);
  async function cli(board: string, args: string[]) {
    if (args[0] === "sessions") {
      if (args.length !== 1) throw Error("Usage: bb flux sessions");
      return JSON.stringify(listed(board).slice(0, 100));
    }
    const key = traceKey.parse({ board, session: args[1] });
    const options = args.slice(2);
    if (options.length === 2 && options[0] === "--run")
      return JSON.stringify(
        await traceRun(runQuery.parse({ ...key, run: options[1] })),
      );
    if (options.length === 2 && ["--event", "--image"].includes(options[0])) {
      const q = eventQuery.parse({ ...key, seq: Number(options[1]) });
      return options[0] === "--image" ? image(q) : JSON.stringify(detail(q));
    }
    let after = 0,
      errors = false;
    for (let i = 0; i < options.length; i++) {
      if (options[i] === "--after") after = Number(options[++i]);
      else if (options[i] === "--errors") errors = true;
      else if (options[i] !== "--json") throw Error("Unknown trace option.");
    }
    const rows = events(traceQuery.parse({ ...key, after, errors }));
    return JSON.stringify({
      session: check(key),
      events: rows,
      next: rows.length === pageSize ? rows.at(-1)?.seq : null,
    });
  }
  return {
    writer,
    log,
    cli,
    recordingPanel: (board: string, threadId?: string) => {
      const current = active.get(board);
      return !current || (threadId && current.thread !== threadId)
        ? undefined
        : current.panel;
    },
    stopPanel(thread: string, panel: string) {
      for (const [board, current] of [...active])
        if (current.thread === thread && current.panel === panel)
          stop({ board, session: current.session }, "Panel closed");
    },
    eraseBoard,
    rpc: {
      traceRun: async ({
        thread: caller,
        ...q
      }: z.infer<typeof runQuery> & { thread: string }) => {
        await boards.bound(caller, q.board);
        return traceRun(q);
      },
      sessions: async ({
        thread: caller,
        board,
      }: {
        thread: string;
        board: string;
      }) => {
        await boards.bound(caller, board);
        return listed(board);
      },
      startTrace: async ({
        thread: caller,
        board,
        panel,
      }: {
        thread: string;
        board: string;
        panel: string;
      }) => {
        if (boards.panelClosed(caller, panel)) throw Error("Panel is closed.");
        await boards.bound(caller, board);
        // Closing the panel during the asynchronous access check must not
        // leave an active recording without a client.
        if (boards.panelClosed(caller, panel)) throw Error("Panel is closed.");
        if (boards.switching(caller)) throw Error("Map is switching.");
        if (active.has(board)) throw Error("Already recording this map.");
        const scene = read(board);
        const key = { board, panel, session: randomUUID() };
        db.prepare(
          "INSERT INTO recordings(id,board,started) VALUES(?,?,?)",
        ).run(key.session, board, Date.now());
        owners.set(ownerKey(board, key.session), {
          panel,
          thread: caller,
        });
        active.set(board, {
          ...key,
          thread: caller,
          timer: setTimeout(() => stop(key, "One hour limit"), 3600000),
        });
        log(board, "map.initial", { rev: scene.rev, scene: snapshot(scene) });
        changed(board);
        return key;
      },
      startTraceResult: async ({
        thread: caller,
        board,
        panel,
      }: {
        thread: string;
        board: string;
        panel: string;
      }) => {
        const current = active.get(board);
        if (!current || current.thread !== caller || current.panel !== panel)
          return null;
        return { board, panel, session: current.session };
      },
      stopTrace: async ({
        thread: caller,
        board,
        session,
        panel,
      }: {
        thread: string;
        board: string;
        session: string;
        panel?: string;
      }) => {
        if (boards.deleting(board)) return null;
        const current = active.get(board);
        const owner =
          !!panel &&
          !!current &&
          current.session === session &&
          current.thread === caller &&
          current.panel === panel;
        // A repeated confirmed-owner stop is idempotent after the recording
        // left active, even when the thread no longer selects this map.
        if (panel && current?.session !== session) {
          const row = get.get(board, session);
          const known = owners.get(ownerKey(board, session));
          if (
            row &&
            row.ended !== null &&
            known?.panel === panel &&
            known.thread === caller
          )
            return null;
        }
        // The recording's own panel may stop it after the thread moved to
        // another map, without gaining access to that map's Sessions reads.
        if (!owner) await boards.bound(caller, board);
        if (panel && current?.session === session && current.panel !== panel)
          throw Error("Recording belongs to another panel.");
        stop({ board, session }, "Stopped");
        return null;
      },
      deleteTrace: async ({
        thread: caller,
        board,
        session,
      }: {
        thread: string;
        board: string;
        session: string;
      }) => {
        await boards.bound(caller, board);
        remove({ board, session });
        changed(board);
        return null;
      },
      record: async (row: z.infer<typeof panelEvent> & { thread: string }) => {
        await boards.bound(row.thread, row.board);
        writer(row.board, row)?.(
          "panel." + row.name,
          { ...row.data, panel: row.panel, clientAt: row.at, order: row.order },
          row.level,
          row.png,
        );
        return null;
      },
      trace: async (q: z.infer<typeof traceQuery> & { thread: string }) => {
        const { thread: caller, ...key } = q;
        await boards.bound(caller, key.board);
        return events(key);
      },
      traceEvent: async (q: EventQuery & { thread: string }) => {
        const { thread: caller, ...key } = q;
        await boards.bound(caller, key.board);
        return detail(key);
      },
      traceImage: async (q: EventQuery & { thread: string }) => {
        const { thread: caller, ...key } = q;
        await boards.bound(caller, key.board);
        return image(key);
      },
    },
  };
}
