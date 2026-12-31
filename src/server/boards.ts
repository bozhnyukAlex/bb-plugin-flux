import { randomUUID } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";

import {
  type BoardCard,
  type BoardInfo,
  boardName,
  type BoardSwitchGuard,
  type BoardSwitchResult,
  type BoardThumbnail,
  type BoardVisit,
  stableBoardValue,
} from "../shared/boards";
import { halfHeight, halfWidth } from "../shared/layout/geometry";
import { type PlaceInput, placeInput, type PlaceState } from "../shared/place";
import type { Scene } from "../shared/scene";

export const boardMigrations = [
  `CREATE TABLE boards (
     id TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL,
     archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
     last_activity INTEGER NOT NULL
   )`,
  "CREATE INDEX boards_project ON boards(project, created)",
  `CREATE TABLE board_bindings (
     thread TEXT PRIMARY KEY, board TEXT NOT NULL, project TEXT NOT NULL
   )`,
  "CREATE INDEX board_bindings_board ON board_bindings(board)",
  `CREATE TABLE board_legacy (
     key TEXT PRIMARY KEY, state TEXT NOT NULL, project TEXT, board TEXT,
     reason TEXT, at INTEGER NOT NULL
   )`,
  "CREATE TABLE board_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  `CREATE TABLE board_facts (
     thread TEXT PRIMARY KEY, project TEXT, deleted INTEGER NOT NULL DEFAULT 0,
     at INTEGER NOT NULL
   )`,
  `CREATE TABLE board_run_access (
     run TEXT NOT NULL, board TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY(run, board)
   )`,
  "CREATE TABLE board_tombstones (board TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  `CREATE TABLE worker_roles (
     thread TEXT PRIMARY KEY, project TEXT, at INTEGER NOT NULL
   )`,
  "ALTER TABLE runs ADD COLUMN initiator TEXT",
  "ALTER TABLE runs ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE board_bindings ADD COLUMN generation INTEGER NOT NULL DEFAULT 0",
  "CREATE TABLE board_places (board TEXT PRIMARY KEY, place TEXT NOT NULL)",
  `CREATE TABLE board_visits (
     board TEXT PRIMARY KEY, rev INTEGER NOT NULL, event INTEGER NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE TABLE board_events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL,
     kind TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL
   )`,
  "CREATE INDEX board_events_board ON board_events(board, seq)",
  "ALTER TABLE board_tombstones ADD COLUMN cleaned INTEGER NOT NULL DEFAULT 1",
];

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type PanelRequest = {
  panel?: string;
  lease?: number;
  ticket?: number;
  guard?: BoardSwitchGuard;
};

const legacyTables = [
  ["scenes", "thread"],
  ["history", "thread"],
  ["changes", "thread"],
  ["materials", "board"],
  ["watching", "board"],
  ["runs", "board"],
  ["recordings", "board"],
] as const;

export function initializeLegacySnapshot(db: Db) {
  if (db.prepare("SELECT 1 FROM board_meta WHERE key='legacy_snapshot'").get())
    return;
  db.transaction(() => {
    if (
      db.prepare("SELECT 1 FROM board_meta WHERE key='legacy_snapshot'").get()
    )
      return;
    const keys = db
      .prepare(
        legacyTables
          .map(([table, column]) => `SELECT ${column} AS key FROM ${table}`)
          .join(" UNION "),
      )
      .all() as { key: string }[];
    const insert = db.prepare(
      "INSERT OR IGNORE INTO board_legacy(key,state,at) VALUES(?,'pending',?)",
    );
    const now = Date.now();
    for (const { key } of keys) insert.run(key, now);
    db.prepare(
      "INSERT INTO board_meta(key,value) VALUES('legacy_snapshot',?)",
    ).run(String(now));
  })();
}

type ThreadRow = {
  id: string;
  projectId: string;
  visibility?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
};

const liveStates = [
  "starting",
  "running",
  "queued",
  "stopping",
  "stop unconfirmed",
  "unconfirmed",
];
const activeSql = liveStates.map((s) => "'" + s + "'").join(",");

export function createBoards(
  bb: BbPluginApi,
  deps: {
    read(board: string): Scene;
    at(board: string, rev: number, current?: Scene): Scene;
    scene(board: string): void;
    work(board: string): void;
    trace(board: string): void;
  },
) {
  const db = bb.storage.database();
  const api = bb.sdk.threads;
  const { read, at, ...erase } = deps;
  initializeLegacySnapshot(db);
  let chain = Promise.resolve();
  const locks = new Map<string, Promise<void>>();
  function exclusive<T>(board: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = locks.get(board) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    const tail = next.then(
      () => {},
      () => {},
    );
    locks.set(board, tail);
    void tail.then(() => {
      if (locks.get(board) === tail) locks.delete(board);
    });
    return next;
  }

  function schedule(key?: string) {
    const next = chain.then(() => migrateLegacy(bb, db, key));
    chain = next.catch((error) => {
      bb.log.error(
        "Flux legacy map migration stopped before completion: " +
          (error instanceof Error ? error.name : "unknown error"),
      );
    });
    return next;
  }

  // The synchronous deletion fact is recorded before any async reconciliation.
  bb.events.on("thread.deleted", ({ thread }) => {
    const project =
      "projectId" in thread && typeof thread.projectId === "string"
        ? thread.projectId
        : null;
    const prior = db
      .prepare<[string], { project: string | null }>(
        "SELECT project FROM board_facts WHERE thread=?",
      )
      .get(thread.id);
    const legacy = db
      .prepare<
        [string],
        { state: string; project: string | null; board: string | null }
      >("SELECT state,project,board FROM board_legacy WHERE key=?")
      .get(thread.id);
    const boardProject = legacy?.board
      ? db
          .prepare<[string], { project: string }>(
            "SELECT project FROM boards WHERE id=?",
          )
          .get(legacy.board)?.project
      : null;
    const knownProject = legacy?.project ?? boardProject ?? null;
    const conflict =
      !!project &&
      ((!!prior?.project && prior.project !== project) ||
        (!!knownProject && knownProject !== project));
    if (conflict) {
      db.prepare(
        "UPDATE board_legacy SET state='closed',reason='conflict',at=? WHERE key=? AND state IN ('pending','migrated')",
      ).run(Date.now(), thread.id);
      bb.log.warn("Flux closed a legacy map after conflicting project facts.");
    }
    db.prepare(
      `INSERT INTO board_facts(thread,project,deleted,at) VALUES(?,?,1,?)
       ON CONFLICT(thread) DO UPDATE SET
         project=CASE
           WHEN board_facts.project IS NOT NULL AND excluded.project IS NOT NULL
             AND board_facts.project<>excluded.project THEN board_facts.project
           ELSE coalesce(excluded.project, board_facts.project)
         END,
         deleted=1, at=excluded.at`,
    ).run(thread.id, project ?? prior?.project ?? null, Date.now());
    // Deleting a BB thread removes only its own binding. The map stays.
    const removedBinding = db
      .prepare("SELECT 1 FROM board_bindings WHERE thread=?")
      .get(thread.id);
    db.prepare("DELETE FROM board_bindings WHERE thread=?").run(thread.id);
    if (removedBinding) bumpEpoch(thread.id);
    notifyThreadOperations(thread.id);
    if (legacy?.state === "pending" && !conflict) schedule(thread.id);
  });

  schedule();

  const publish = (project?: string) => {
    if (project) bb.realtime.publish("boards:" + project, null);
  };
  const publishList = () => bb.realtime.publish("boards", null);
  let recordingPanel: (
    board: string,
    thread?: string,
  ) => string | undefined = () => undefined;
  let panelClosedListener: (thread: string, panel: string) => void = () => {};
  const deletions = new Map<string, Promise<void>>();
  // A panel lease is issued at registration start before any SDK lookup. Only
  // a live panel confirms it after the response; newer confirmations win.
  type PanelState = {
    lease: number;
    closed: boolean;
    confirmed: boolean;
  };
  const panels = new Map<string, Map<string, PanelState>>();
  const activePanel = new Map<string, string>();
  const confirmedLease = new Map<string, number>();
  const latest = new Map<string, number>();
  const latestOwner = new Map<
    string,
    { ticket: number; panel?: string; voice?: boolean; operation?: string }
  >();
  const generations = new Map<string, Map<string, number>>();
  const confirmed = new Map<string, Map<string, number>>();
  // The server owns the active call ID of each panel. Connections carry their
  // mode, while permissions are granted per call and revoked individually.
  type VoiceConnection = {
    thread: string;
    panel: string;
    call: string;
    tools: boolean;
  };
  const voiceConnections = new Map<string, VoiceConnection>();
  const voiceCalls = new Map<string, Set<string>>();
  const pendingSwitches = new Map<
    number,
    {
      thread: string;
      voice: boolean;
      panel?: string;
      generation?: number;
      operation?: string;
    }
  >();
  type VoiceOperation = {
    thread: string;
    panel: string;
    call: string;
    id: string;
    from: string;
    generation: number;
    ticket: number;
    target?: string;
    status: "unknown" | "reserved" | "applied" | "failed";
    opening?: number;
    appliedGeneration?: number;
    archived?: boolean;
    name?: string;
    error?: string;
    released?: boolean;
  };
  const voiceOperations = new Map<string, VoiceOperation>();
  // Deletion invalidates every earlier opening of the thread even when a new
  // binding starts again with the same board and numeric generation.
  const bindingEpochs = new Map<string, number>();
  const operationListeners = new Map<string, Set<() => void>>();
  const completedAttempts = new Map<string, Map<string, number>>();
  const operationKey = (thread: string, id: string) => thread + "\0" + id;
  const connectionKey = (thread: string, panel: string, call: string) =>
    operationKey(thread + "\0" + panel, call);
  function notifyOperation(thread: string, id: string) {
    const listeners = operationListeners.get(operationKey(thread, id));
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  }
  function notifyThreadOperations(thread: string) {
    for (const operation of voiceOperations.values())
      if (operation.thread === thread)
        notifyOperation(operation.thread, operation.id);
  }
  function watchVoiceOperation(
    thread: string,
    input: { id: string; panel?: string; call?: string; boardId?: string },
    listener: () => void,
  ) {
    const key = operationKey(thread, input.id);
    let listeners = operationListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      operationListeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (!listeners!.size && operationListeners.get(key) === listeners) {
        operationListeners.delete(key);
        if (voiceOperations.get(key)?.released) voiceOperations.delete(key);
      }
    };
  }
  function failOperation(
    thread: string,
    id: string,
    error: string,
    onlyReserved = true,
  ) {
    const operation = voiceOperations.get(operationKey(thread, id));
    if (!operation) return;
    if (operation.status === "failed") return;
    if (onlyReserved && operation.status !== "reserved") return;
    operation.status = "failed";
    operation.error = error;
    // A terminal failure withdraws the right to apply its ticket on the
    // server boundary; a late Open, New or already running handler cannot use it.
    if (operation.ticket > 0) {
      const pending = pendingSwitches.get(operation.ticket);
      if (
        pending &&
        pending.thread === thread &&
        pending.operation === operation.id
      )
        pendingSwitches.delete(operation.ticket);
      revokeTicket(thread, operation.ticket, operation.panel);
    }
    notifyOperation(thread, id);
  }
  function panelCompleted(thread: string, panel: string, attempt: number) {
    let byThread = completedAttempts.get(thread);
    if (!byThread) {
      byThread = new Map();
      completedAttempts.set(thread, byThread);
    }
    const previous = byThread.get(panel);
    if (previous !== undefined && previous >= attempt) return;
    byThread.set(panel, attempt);
  }
  function completedAttempt(thread: string, panel: string) {
    return completedAttempts.get(thread)?.get(panel);
  }
  let order = 0;
  let leaseSeq = 0;
  function registerPanel(thread: string, panel: string) {
    let byThread = panels.get(thread);
    if (!byThread) {
      byThread = new Map();
      panels.set(thread, byThread);
    }
    let entry = byThread.get(panel);
    if (!entry) {
      entry = { lease: ++leaseSeq, closed: false, confirmed: false };
      byThread.set(panel, entry);
    }
    return entry;
  }
  function panelEntry(thread: string, panel: string) {
    return panels.get(thread)?.get(panel);
  }
  function panelLive(thread: string, panel?: string) {
    if (!panel) return false;
    const entry = panelEntry(thread, panel);
    return !!entry && entry.confirmed && !entry.closed;
  }
  function callActive(thread: string, panel?: string, call?: string) {
    if (!panel || !call || !panelLive(thread, panel)) return false;
    return !!voiceCalls.get(thread + "\0" + panel)?.has(call);
  }
  function voiceCallLive(thread: string, panel?: string, call?: string) {
    return callActive(thread, panel, call);
  }
  function grantVoiceCall(thread: string, panel: string, call: string) {
    const key = thread + "\0" + panel;
    let calls = voiceCalls.get(key);
    if (!calls) {
      calls = new Set();
      voiceCalls.set(key, calls);
    }
    calls.add(call);
    return call;
  }
  function openVoiceCall(thread: string, panel: string, tools: boolean) {
    const call = randomUUID();
    voiceConnections.set(connectionKey(thread, panel, call), {
      thread,
      panel,
      call,
      tools,
    });
    if (tools) grantVoiceCall(thread, panel, call);
    return call;
  }
  function activateVoiceCall(thread: string, panel: string, call: string) {
    if (!panelLive(thread, panel))
      throw Error("The visible Flux panel is unavailable.");
    const connection = voiceConnections.get(connectionKey(thread, panel, call));
    if (
      !connection ||
      connection.thread !== thread ||
      connection.panel !== panel ||
      !connection.tools
    )
      throw Error("The visible Flux panel is unavailable.");
    return grantVoiceCall(thread, panel, call);
  }
  function releaseVoiceCall(thread: string, panel: string, call: string) {
    const key = thread + "\0" + panel;
    const calls = voiceCalls.get(key);
    if (calls) {
      calls.delete(call);
      if (!calls.size) voiceCalls.delete(key);
    }
  }
  function releaseMatchingOperations(
    match: (operation: VoiceOperation) => boolean,
    error: string,
  ) {
    for (const [key, operation] of [...voiceOperations]) {
      if (!match(operation)) continue;
      const waiting = (operationListeners.get(key)?.size ?? 0) > 0;
      operation.released = true;
      failOperation(operation.thread, operation.id, error, false);
      // Waiting bridges get notified before the record is removed; the last
      // unsubscribing waiter removes it afterwards.
      if (!waiting) voiceOperations.delete(key);
    }
  }
  function pruneOperations(thread: string, panel: string, call: string) {
    releaseMatchingOperations(
      (operation) =>
        operation.thread === thread &&
        operation.panel === panel &&
        operation.call === call,
      "The voice call ended.",
    );
  }
  function closeVoiceCall(thread: string, panel: string, call: string) {
    if (!call) return;
    voiceConnections.delete(connectionKey(thread, panel, call));
    releaseVoiceCall(thread, panel, call);
    pruneOperations(thread, panel, call);
  }
  function releasePanelVoiceCalls(thread: string, panel: string) {
    for (const [key, connection] of [...voiceConnections])
      if (connection.thread === thread && connection.panel === panel)
        voiceConnections.delete(key);
    voiceCalls.delete(thread + "\0" + panel);
    releaseMatchingOperations(
      (operation) => operation.thread === thread && operation.panel === panel,
      "The visible Flux panel is unavailable.",
    );
  }
  function manualPending(thread: string) {
    for (const [ticket, pending] of [...pendingSwitches]) {
      if (pending.thread !== thread || pending.voice) continue;
      if (latest.get(thread) !== ticket) continue;
      if (switching(thread, pending.panel)) return true;
      // A live manual handler keeps priority. A reservation whose handler
      // never started is reconciled here instead of blocking later voice.
      revokePending(
        thread,
        ticket,
        pending,
        "The view changed. Switch again from the current map.",
      );
    }
    return false;
  }
  function guardCurrent(
    thread: string,
    panel: string | undefined,
    guard: BoardSwitchGuard,
  ) {
    return (
      callActive(thread, panel, guard.call) &&
      selected(thread) === guard.from &&
      bindingGeneration(thread) === guard.generation
    );
  }
  function confirmGeneration(
    thread: string,
    panel: string,
    generation: number,
  ) {
    let byThread = confirmed.get(thread);
    if (!byThread) {
      byThread = new Map();
      confirmed.set(thread, byThread);
    }
    byThread.set(panel, generation);
  }
  function activeLease(thread: string) {
    return confirmedLease.get(thread) ?? 0;
  }
  async function confirmPanel(thread: string, panel: string, lease: number) {
    const assigned = panelEntry(thread, panel);
    if (!assigned || assigned.lease !== lease)
      throw Error("Panel registration is stale.");
    if (assigned.closed) throw Error("Panel is closed.");
    await chain;
    const p = await project(thread);
    const current = panelEntry(thread, panel);
    if (!current || current.lease !== lease || current.closed)
      throw Error("Panel registration is stale.");
    current.confirmed = true;
    confirmGeneration(thread, panel, bindingGeneration(thread));
    if (lease > activeLease(thread)) {
      activePanel.set(thread, panel);
      confirmedLease.set(thread, lease);
    }
    // Return the state read together with confirmation so activation and the
    // snapshot cannot be separated by an older in-flight selection.
    const board = selected(thread);
    const opening = bindingEpoch(thread);
    return {
      board,
      generation: bindingGeneration(thread),
      ...(board !== null && opening !== undefined ? { opening } : {}),
      lease,
      boards: projectCards(p, thread, lease),
    };
  }
  function closePanel(thread: string, panel: string) {
    const entry = registerPanel(thread, panel);
    entry.closed = true;
    for (const [ticket, pending] of [...pendingSwitches]) {
      if (pending.thread !== thread || pending.panel !== panel) continue;
      pendingSwitches.delete(ticket);
      if (pending.operation)
        failOperation(
          thread,
          pending.operation,
          "The visible Flux panel is unavailable.",
          false,
        );
    }
    releasePanelVoiceCalls(thread, panel);
    panelClosedListener(thread, panel);
    if (activePanel.get(thread) !== panel) return null;
    let nextPanel: string | undefined;
    let nextLease = 0;
    for (const [id, state] of panels.get(thread) ?? []) {
      if (state.closed || !state.confirmed || state.lease <= nextLease)
        continue;
      nextPanel = id;
      nextLease = state.lease;
    }
    if (nextPanel) {
      activePanel.set(thread, nextPanel);
      confirmedLease.set(thread, nextLease);
    } else {
      activePanel.delete(thread);
      confirmedLease.delete(thread);
    }
    return null;
  }
  function noteGeneration(thread: string, panel: string, generation?: number) {
    // An explicit completed intent releases only stale pending attempts of
    // this panel; a newer attempt or another panel keeps its reservation.
    const entry = panelEntry(thread, panel);
    if (!entry || entry.closed || !entry.confirmed || generation === undefined)
      return;
    panelCompleted(thread, panel, generation);
    for (const [ticket, pending] of [...pendingSwitches]) {
      if (
        pending.thread !== thread ||
        pending.panel !== panel ||
        pending.generation !== generation
      )
        continue;
      revokePending(
        thread,
        ticket,
        pending,
        "The view changed. Switch again from the current map.",
      );
    }
  }
  function reserveBoardSwitch(
    thread: string,
    panel: string,
    generation?: number,
    guard?: BoardSwitchGuard,
  ) {
    const entry = registerPanel(thread, panel);
    const stale = (error?: string) => {
      if (error && guard && panel) {
        const key = operationKey(thread, guard.id);
        const existing = voiceOperations.get(key);
        const same =
          existing !== undefined &&
          existing.panel === panel &&
          existing.call === guard.call &&
          existing.from === guard.from &&
          existing.generation === guard.generation;
        // Only the operation registered by its own command (ticket 0) may
        // fail here; an unknown ID is never created or filled from this RPC.
        if (
          existing &&
          existing.status === "reserved" &&
          existing.ticket === 0 &&
          same
        ) {
          voiceOperations.set(key, {
            thread,
            panel,
            call: guard.call,
            id: guard.id,
            from: guard.from,
            generation: guard.generation,
            ...(existing.opening === undefined
              ? {}
              : { opening: existing.opening }),
            ...(existing.target === undefined
              ? {}
              : { target: existing.target }),
            ticket: 0,
            status: "failed",
            error,
          });
          notifyOperation(thread, guard.id);
        }
      }
      return { ticket: null, generation: bindingGeneration(thread) };
    };
    if (entry.closed || !entry.confirmed)
      return stale("The visible Flux panel is unavailable.");
    if (confirmed.get(thread)?.get(panel) !== bindingGeneration(thread))
      return stale("The view changed. Switch again from the current map.");
    if (guard) {
      if (!guardCurrent(thread, panel, guard))
        return stale("The view changed. Switch again from the current map.");
      if (manualPending(thread))
        return stale("The view changed. Switch again from the current map.");
      const existing = voiceOperations.get(operationKey(thread, guard.id));
      // Only switchBegin registers a voice operation. An unknown ID is refused
      // without creating or filling it.
      if (!existing) return stale();
      // Only the initial reservation of a registered operation may issue a
      // ticket. A duplicate of an active or finished operation leaves its
      // owner and ticket untouched instead of revoking them.
      if (existing.status !== "reserved" || existing.ticket !== 0)
        return stale();
      if (
        existing &&
        (existing.opening === undefined ||
          existing.opening !== bindingEpoch(thread))
      )
        return stale("The view changed. Switch again from the current map.");
      if (
        existing?.status === "reserved" &&
        (existing.panel !== panel ||
          existing.call !== guard.call ||
          existing.from !== guard.from ||
          existing.generation !== guard.generation)
      )
        return stale();
    }
    const attempt = generation;
    if (
      attempt !== undefined &&
      panel &&
      (completedAttempt(thread, panel) ?? -1) >= attempt
    )
      return stale("The view changed. Switch again from the current map.");
    if (attempt !== undefined) {
      let byThread = generations.get(thread);
      if (!byThread) {
        byThread = new Map();
        generations.set(thread, byThread);
      }
      const previous = byThread.get(panel);
      if (previous !== undefined && attempt <= previous)
        return stale("The view changed. Switch again from the current map.");
      byThread.set(panel, attempt);
    }
    // A newer reservation supersedes older attempts that can no longer apply.
    for (const [pendingTicket, pending] of [...pendingSwitches]) {
      if (pending.thread !== thread) continue;
      pendingSwitches.delete(pendingTicket);
      if (pending.operation)
        failOperation(
          thread,
          pending.operation,
          "Map switch superseded by a newer request.",
        );
    }
    const ticket = ++order;
    latest.set(thread, ticket);
    const operationId = guard && panel ? guard.id : undefined;
    latestOwner.set(thread, {
      ticket,
      panel,
      voice: !!guard,
      ...(operationId === undefined ? {} : { operation: operationId }),
    });
    pendingSwitches.set(ticket, {
      thread,
      voice: !!guard,
      panel,
      generation: attempt,
      operation: operationId,
    });
    if (guard && panel) {
      const existing = voiceOperations.get(operationKey(thread, guard.id))!;
      voiceOperations.set(operationKey(thread, guard.id), {
        thread,
        panel,
        call: guard.call,
        id: guard.id,
        from: guard.from,
        generation: guard.generation,
        ...(existing.target === undefined ? {} : { target: existing.target }),
        ticket,
        status: "reserved",
        ...(existing.opening === undefined
          ? {}
          : { opening: existing.opening }),
      });
      notifyOperation(thread, guard.id);
    }
    return { ticket, generation: bindingGeneration(thread) };
  }
  function registerVoiceOperation(
    thread: string,
    panel: string,
    call: string,
    id: string,
    from: string,
    generation: number,
    opening?: number,
    target?: string,
  ) {
    const key = operationKey(thread, id);
    const existing = voiceOperations.get(key);
    if (existing) return;
    voiceOperations.set(key, {
      thread,
      panel,
      call,
      id,
      from,
      generation,
      ...(opening === undefined ? {} : { opening }),
      ...(target === undefined ? {} : { target }),
      ticket: 0,
      status: "reserved",
    });
    notifyOperation(thread, id);
  }
  function failVoiceOperation(thread: string, id: string, error: string) {
    failOperation(thread, id, error);
  }
  function revokeTicket(thread: string, ticket: number, panel?: string) {
    const owner = latestOwner.get(thread);
    if (
      owner?.ticket === ticket &&
      (panel === undefined || owner.panel === panel)
    )
      latestOwner.delete(thread);
    if (latest.get(thread) === ticket) latest.delete(thread);
  }
  function revokePending(
    thread: string,
    ticket: number,
    pending: { panel?: string; operation?: string },
    error: string,
  ) {
    pendingSwitches.delete(ticket);
    // Removing the pending entry alone would leave latestOwner able to
    // apply the revoked ticket later through beginAttempt.
    revokeTicket(thread, ticket, pending.panel);
    if (pending.operation) failOperation(thread, pending.operation, error);
  }
  function cancelBoardSwitch(
    thread: string,
    panel: string,
    generation?: number,
  ) {
    if (generation !== undefined) panelCompleted(thread, panel, generation);
    for (const [ticket, pending] of [...pendingSwitches]) {
      if (pending.thread !== thread || pending.panel !== panel) continue;
      if (generation !== undefined && pending.generation !== generation)
        continue;
      revokePending(thread, ticket, pending, "Map switch cancelled.");
    }
    return null;
  }
  function beginAttempt(
    thread: string,
    panel?: string,
    generation?: number,
    reserved?: number,
    expectation?: { voice: boolean; guardId?: string },
  ) {
    let lease: number | undefined;
    if (panel) {
      const entry = registerPanel(thread, panel);
      lease = entry.lease;
      if (!entry.confirmed) return { lease, ticket: undefined };
      if (reserved !== undefined) {
        const owner = latestOwner.get(thread);
        if (
          latest.get(thread) !== reserved ||
          !owner ||
          owner.ticket !== reserved ||
          owner.panel !== panel
        )
          return { lease, ticket: undefined };
        if (
          expectation &&
          ((owner.voice === true) !== expectation.voice ||
            (owner.voice && owner.operation !== expectation.guardId) ||
            (!owner.voice && expectation.guardId !== undefined))
        )
          return { lease, ticket: undefined };
        if (owner.operation) {
          const operation = voiceOperations.get(
            operationKey(thread, owner.operation),
          );
          if (!operation || operation.status === "failed") {
            pendingSwitches.delete(reserved);
            revokeTicket(thread, reserved, owner.panel);
            return { lease, ticket: undefined };
          }
        }
        // The panel may have closed after reserving; the reserved ticket still
        // belongs to that initiated switch and applies only while it is latest.
        // Consume the ticket so a repeated Open or Create cannot apply twice.
        latestOwner.delete(thread);
        return {
          lease,
          ticket: reserved,
          operation: owner.operation,
        };
      }
      if (entry.closed) return { lease, ticket: undefined };
      if (confirmed.get(thread)?.get(panel) !== bindingGeneration(thread))
        return { lease, ticket: undefined };
    }
    const key = panel ?? "";
    if (
      panel &&
      generation !== undefined &&
      (completedAttempt(thread, panel) ?? -1) >= generation
    )
      return { lease, ticket: undefined };
    let byThread = generations.get(thread);
    if (!byThread) {
      byThread = new Map();
      generations.set(thread, byThread);
    }
    const previous = byThread.get(key);
    if (
      generation !== undefined &&
      previous !== undefined &&
      generation <= previous
    )
      return { lease, ticket: undefined };
    if (generation !== undefined) byThread.set(key, generation);
    const ticket = ++order;
    latest.set(thread, ticket);
    if (panel) latestOwner.set(thread, { ticket, panel });
    else latestOwner.delete(thread);
    return { lease, ticket };
  }
  function currentAttempt(thread: string, ticket: number | undefined) {
    if (ticket === undefined || latest.get(thread) !== ticket) return false;
    return true;
  }
  const activeSwitches = new Map<string, Map<string, number>>();
  function beginSwitch(thread: string, panel?: string) {
    let byThread = activeSwitches.get(thread);
    if (!byThread) {
      byThread = new Map();
      activeSwitches.set(thread, byThread);
    }
    const key = panel ?? "";
    byThread.set(key, (byThread.get(key) ?? 0) + 1);
  }
  function endSwitch(thread: string, panel?: string) {
    const byThread = activeSwitches.get(thread);
    if (!byThread) return;
    const key = panel ?? "";
    const count = (byThread.get(key) ?? 0) - 1;
    if (count > 0) byThread.set(key, count);
    else byThread.delete(key);
    if (!byThread.size) activeSwitches.delete(thread);
  }
  function switching(thread: string, panel?: string) {
    const byThread = activeSwitches.get(thread);
    if (!byThread) return false;
    if (panel !== undefined) return (byThread.get(panel) ?? 0) > 0;
    for (const count of byThread.values()) if (count > 0) return true;
    return false;
  }
  function readPlace(board: string): PlaceState | null {
    const raw = db
      .prepare<[string], { place: string }>(
        "SELECT place FROM board_places WHERE board=?",
      )
      .get(board);
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.place);
    } catch {
      throw Error("Saved map place is invalid.");
    }
    const result = placeInput.safeParse(parsed);
    if (!result.success) throw Error("Saved map place is invalid.");
    return { boardId: board, ...result.data };
  }
  function rememberVisitHead(board: string, visit?: string) {
    if (!visit) return;
    const prior = db
      .prepare<[string], { rev: number; event: number }>(
        "SELECT rev,event FROM board_visits WHERE board=?",
      )
      .get(board);
    if (prior) return;
    // The first server-observed opening snapshot for this visit is immutable.
    db.prepare("INSERT OR IGNORE INTO board_meta(key,value) VALUES(?,?)").run(
      "visit_pending:" + board + ":" + visit,
      JSON.stringify(head(board)),
    );
  }
  async function place(thread: string, board: string, visit?: string) {
    await authorize(thread, board);
    return db.transaction(() => {
      assertAlive(board);
      rememberVisitHead(board, visit);
      return readPlace(board);
    })();
  }
  async function savePlace(thread: string, board: string, input: PlaceInput) {
    await authorize(thread, board);
    return db.transaction(() => {
      assertAlive(board);
      const existing = readPlace(board);
      if (existing && existing.at > input.at) return existing;
      const next = { boardId: board, ...input };
      db.prepare(
        "INSERT OR REPLACE INTO board_places(board,place) VALUES(?,?)",
      ).run(
        board,
        JSON.stringify({ path: input.path, view: input.view, at: input.at }),
      );
      return next;
    })();
  }
  function row(id: string) {
    if (
      db
        .prepare(
          "SELECT 1 FROM board_legacy WHERE board=? AND state='closed' AND reason='conflict'",
        )
        .get(id)
    )
      return;
    return db
      .prepare<
        [string],
        {
          id: string;
          project: string;
          name: string;
          archived: number;
          created: number;
          last_activity: number;
        }
      >("SELECT * FROM boards WHERE id=?")
      .get(id);
  }
  function bindingGeneration(thread: string) {
    return (
      db
        .prepare<[string], { generation: number }>(
          "SELECT generation FROM board_bindings WHERE thread=?",
        )
        .get(thread)?.generation ?? 0
    );
  }
  function bindingEpoch(thread: string): number | undefined {
    const binding = db
      .prepare<[string], { board: string }>(
        "SELECT board FROM board_bindings WHERE thread=?",
      )
      .get(thread);
    return binding ? (bindingEpochs.get(thread) ?? 0) : undefined;
  }
  function bumpEpoch(thread: string) {
    bindingEpochs.set(thread, (bindingEpochs.get(thread) ?? 0) + 1);
  }
  function thumbnail(id: string): BoardThumbnail {
    const scene = read(id);
    const visible = scene.nodes.filter((n) => !n.parent && !n.hidden);
    const ids = new Set(visible.map((n) => n.id));
    return {
      nodes: visible.map((n) => ({
        id: n.id,
        kind: n.kind,
        x: n.x,
        y: n.y,
        width: 2 * halfWidth(n),
        height: 2 * halfHeight(n),
        ...(n.color ? { color: n.color } : {}),
      })),
      links: scene.links
        .filter((l) => !l.hidden && ids.has(l.from) && ids.has(l.to))
        .map(({ id, from, to }) => ({ id, from, to })),
    };
  }
  function info(
    id: string,
    selected: string | null,
    generation = 0,
    lease = 0,
    opening?: number,
  ): BoardInfo | undefined {
    const r = row(id);
    if (!r) return;
    return {
      id: r.id,
      name: r.name,
      archived: !!r.archived,
      selected: selected === r.id,
      generation,
      ...(opening === undefined ? {} : { opening }),
      lease,
      createdAt: r.created,
      lastActivity: r.last_activity,
    };
  }
  function card(
    id: string,
    selected: string | null,
    generation: number,
    lease: number,
    opening?: number,
  ): BoardCard | undefined {
    const item = info(id, selected, generation, lease, opening);
    return item ? { ...item, thumbnail: thumbnail(id) } : undefined;
  }
  function selected(thread: string): string | null {
    const binding = db
      .prepare<[string], { board: string; project: string }>(
        "SELECT board,project FROM board_bindings WHERE thread=?",
      )
      .get(thread);
    if (!binding) return null;
    const item = row(binding.board);
    return item && item.project === binding.project ? binding.board : null;
  }
  async function project(thread: string) {
    try {
      const t = await api.get({ threadId: thread });
      if (t.deletedAt) throw Error("Thread is unavailable.");
      return t.projectId;
    } catch {
      throw Error("Thread is unavailable.");
    }
  }
  function deleted(board: string) {
    return !!db
      .prepare("SELECT 1 FROM board_tombstones WHERE board=?")
      .get(board);
  }
  async function settleDeletion(board: string) {
    const pending = deletions.get(board);
    if (pending) await pending;
  }
  // Callers that already hold the board's exclusive lock must not wait for a
  // Delete queued behind that same lock.
  async function authorizeLocked(
    thread: string,
    board: string,
    knownProject?: string,
  ) {
    await chain;
    if (deleted(board)) throw Error("Map unavailable.");
    const p = knownProject ?? (await project(thread));
    if (deleted(board)) throw Error("Map unavailable.");
    const r = row(board);
    if (!r || r.project !== p) throw Error("Map unavailable.");
    return r.project;
  }
  async function authorize(
    thread: string,
    board: string,
    knownProject?: string,
    ownDeletion = false,
  ) {
    await chain;
    if (ownDeletion) return authorizeLocked(thread, board, knownProject);
    await settleDeletion(board);
    if (deleted(board)) throw Error("Map unavailable.");
    const p = knownProject ?? (await project(thread));
    await settleDeletion(board);
    // Recheck after async lookups so a concurrent Delete wins.
    if (deleted(board)) throw Error("Map unavailable.");
    const r = row(board);
    if (!r || r.project !== p) throw Error("Map unavailable.");
    return r.project;
  }
  function assertAlive(board: string, projectId?: string) {
    if (deleted(board)) throw Error("Map unavailable.");
    const r = row(board);
    if (!r || (projectId !== undefined && r.project !== projectId))
      throw Error("Map unavailable.");
  }
  async function bound(thread: string, board: string) {
    await authorize(thread, board);
    if (selected(thread) !== board)
      throw Error(
        "Select this map in the thread before accessing sessions or snapshots.",
      );
    return board;
  }
  function assertCanSwitch(thread: string, board: string, panel?: string) {
    const current = selected(thread);
    if (!current || current === board) return;
    const owner = recordingPanel(current, thread);
    // A neighbouring panel may switch the thread while this recording stays;
    // only the recording's own panel must finish it before leaving the map.
    if (owner && (panel === undefined || owner === panel))
      throw Error("Stop the recording before switching maps.");
  }
  function bind(
    thread: string,
    board: string,
    p: string,
    generation?: number,
    live = false,
  ) {
    const existing = db
      .prepare<[string], { board: string; generation: number }>(
        "SELECT board,generation FROM board_bindings WHERE thread=?",
      )
      .get(thread);
    let next: number;
    if (live) {
      // The panel binding generation is server-owned and independent of the
      // client attempt number; a new binding after deletion starts at 1.
      next = existing
        ? existing.generation + (existing.board !== board ? 1 : 0)
        : 1;
    } else {
      next = generation ?? existing?.generation ?? 0;
      if (generation !== undefined && existing) {
        if (
          generation < existing.generation ||
          (generation === existing.generation && existing.board !== board)
        )
          return false;
      }
    }
    db.prepare(
      `INSERT INTO board_bindings(thread,board,project,generation)
       VALUES(?,?,?,?)
       ON CONFLICT(thread) DO UPDATE SET
         board=excluded.board, project=excluded.project,
         generation=excluded.generation`,
    ).run(thread, board, p, next);
    bb.realtime.publish("board:" + thread, null);
    return true;
  }
  function boardIds(p: string) {
    return db
      .prepare<[string], { id: string }>(
        "SELECT id FROM boards WHERE project=? ORDER BY created, rowid",
      )
      .all(p);
  }
  function projectRows(
    p: string,
    selectedThread: string,
    lease = 0,
  ): BoardInfo[] {
    const current = selected(selectedThread);
    const generation = bindingGeneration(selectedThread);
    const opening = bindingEpoch(selectedThread);
    return boardIds(p)
      .map((r) =>
        info(
          r.id,
          current,
          generation,
          lease,
          r.id === current ? opening : undefined,
        ),
      )
      .filter((item): item is BoardInfo => !!item);
  }
  function projectCards(
    p: string,
    selectedThread: string,
    lease = 0,
  ): BoardCard[] {
    const current = selected(selectedThread);
    const generation = bindingGeneration(selectedThread);
    const opening = bindingEpoch(selectedThread);
    return boardIds(p)
      .map((r) =>
        card(
          r.id,
          current,
          generation,
          lease,
          r.id === current ? opening : undefined,
        ),
      )
      .filter((item): item is BoardCard => !!item);
  }
  async function listProject(p: string, selectedThread: string, lease = 0) {
    await chain;
    return projectRows(p, selectedThread, lease);
  }
  async function list(thread: string, panel?: string) {
    const lease = panel ? registerPanel(thread, panel).lease : undefined;
    await chain;
    const p = await project(thread);
    return projectCards(p, thread, lease ?? activeLease(thread));
  }
  async function switchCheck(
    thread: string,
    board: string,
    source: string,
    generation: number,
    panel?: string,
    viewBoard?: string,
    viewReady?: boolean,
    call?: string,
    opening?: number,
  ): Promise<BoardSwitchResult> {
    await chain;
    if (!callActive(thread, panel, call))
      return {
        ok: false,
        error: "The visible Flux panel is unavailable.",
      };
    if (manualPending(thread))
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    const p = await project(thread);
    if (!callActive(thread, panel, call))
      return {
        ok: false,
        error: "The visible Flux panel is unavailable.",
      };
    if (manualPending(thread))
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    if (deleted(board)) return { ok: false, error: "Map unavailable." };
    const r = row(board);
    if (!r || r.project !== p) return { ok: false, error: "Map unavailable." };
    const current = selected(thread);
    const currentGeneration = bindingGeneration(thread);
    if (
      opening === undefined ||
      opening !== bindingEpoch(thread) ||
      current !== source ||
      currentGeneration !== generation
    )
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    if (current === board) {
      if (viewBoard === board && viewReady === true)
        return {
          ok: true,
          already: true,
          board,
          archived: !!r.archived,
          name: r.name,
          generation: currentGeneration,
        };
      return {
        ok: false,
        error: "The map switch is not confirmed yet. Check the current view.",
      };
    }
    return {
      ok: true,
      already: false,
      board,
      archived: !!r.archived,
      name: r.name,
      generation: currentGeneration,
    };
  }
  async function switchStatus(
    thread: string,
    input: {
      id: string;
      boardId: string;
      panel?: string;
      call?: string;
    },
  ): Promise<{
    status: "unknown" | "reserved" | "applied" | "failed";
    board?: string;
    from?: string;
    sourceGeneration?: number;
    generation?: number;
    archived?: boolean;
    name?: string;
    error?: string;
    currentBoard?: string | null;
    currentGeneration?: number;
    currentOpening?: number;
  }> {
    const operation = voiceOperations.get(operationKey(thread, input.id));
    if (
      !operation ||
      operation.thread !== thread ||
      (input.panel && operation.panel !== input.panel) ||
      (input.call && operation.call !== input.call)
    )
      return { status: "unknown", error: "Unknown switch." };
    const currentBoard = selected(thread);
    const currentGeneration = bindingGeneration(thread);
    const currentOpening = bindingEpoch(thread);
    const openingCurrent =
      operation.opening !== undefined && operation.opening === currentOpening;
    const identity = {
      from: operation.from,
      sourceGeneration: operation.generation,
    };
    const current = {
      currentBoard,
      currentGeneration,
      ...(currentOpening === undefined ? {} : { currentOpening }),
    };
    if (operation.status === "applied") {
      if (operation.target !== input.boardId)
        // Another switch completed for this command ID; it is not this target.
        return { status: "unknown" };
      if (
        operation.target !== currentBoard ||
        operation.appliedGeneration !== currentGeneration ||
        !openingCurrent
      ) {
        failOperation(
          thread,
          operation.id,
          "The view changed. Switch again from the current map.",
          false,
        );
        return {
          status: "failed",
          ...identity,
          ...(operation.target === undefined
            ? {}
            : { board: operation.target }),
          generation: currentGeneration,
          error: "The view changed. Switch again from the current map.",
          ...current,
        };
      }
      return {
        status: "applied",
        ...identity,
        ...(operation.target === undefined ? {} : { board: operation.target }),
        ...(operation.appliedGeneration === undefined
          ? {}
          : { generation: operation.appliedGeneration }),
        ...(operation.archived === undefined
          ? {}
          : { archived: operation.archived }),
        ...(operation.name === undefined ? {} : { name: operation.name }),
        ...current,
      };
    }
    if (operation.status === "failed") {
      if (operation.target !== undefined && operation.target !== input.boardId)
        return { status: "unknown" };
      return {
        status: "failed",
        ...identity,
        ...(operation.target === undefined ? {} : { board: operation.target }),
        generation: currentGeneration,
        ...(operation.error === undefined ? {} : { error: operation.error }),
        ...current,
      };
    }
    if (operation.target !== undefined && operation.target !== input.boardId)
      return { status: "unknown" };
    if (
      operation.status === "reserved" &&
      (operation.generation !== currentGeneration || !openingCurrent)
    ) {
      failOperation(
        thread,
        operation.id,
        "The view changed. Switch again from the current map.",
      );
      return {
        status: "failed",
        ...identity,
        ...(operation.target === undefined ? {} : { board: operation.target }),
        generation: currentGeneration,
        error: "The view changed. Switch again from the current map.",
        ...current,
      };
    }
    return {
      status: operation.status,
      ...identity,
      ...(operation.target === undefined ? {} : { board: operation.target }),
      ...(operation.appliedGeneration === undefined
        ? {}
        : { generation: operation.appliedGeneration }),
      ...(operation.archived === undefined
        ? {}
        : { archived: operation.archived }),
      ...(operation.name === undefined ? {} : { name: operation.name }),
      ...(operation.error === undefined ? {} : { error: operation.error }),
      ...current,
    };
  }
  async function panelState(
    thread: string,
    panel: string,
    generation?: number,
  ) {
    const lease = registerPanel(thread, panel).lease;
    noteGeneration(thread, panel, generation);
    await chain;
    const p = await project(thread);
    // Snapshot board, generation, opening, lease and list without another
    // async gap so the panel echoes exactly the server opening identity.
    const board = selected(thread);
    const opening = bindingEpoch(thread);
    return {
      board,
      generation: bindingGeneration(thread),
      ...(board !== null && opening !== undefined ? { opening } : {}),
      lease,
      boards: projectCards(p, thread, lease),
    };
  }
  async function create(
    thread: string,
    name?: string,
    generation?: number,
    request?: PanelRequest,
  ) {
    const { lease, ticket } = beginAttempt(
      thread,
      request?.panel,
      generation,
      request?.ticket,
      { voice: false },
    );
    beginSwitch(thread, request?.panel);
    let created = false;
    try {
      await chain;
      const p = await project(thread);
      if (!currentAttempt(thread, ticket))
        throw Error("Map selection is stale.");
      assertCanSwitch(thread, "", request?.panel);
      const existing = db
        .prepare<[string], { generation: number }>(
          "SELECT generation FROM board_bindings WHERE thread=?",
        )
        .get(thread);
      if (
        !request?.panel &&
        generation !== undefined &&
        existing &&
        generation <= existing.generation
      )
        throw Error("Map selection is stale.");
      const id = "b_" + randomUUID();
      const now = Date.now();
      const title = boardName.parse(name ?? "Untitled map");
      db.prepare(
        "INSERT INTO boards(id,project,name,archived,created,last_activity) VALUES(?,?,?,0,?,?)",
      ).run(id, p, title, now, now);
      bind(thread, id, p, generation, !!request?.panel);
      if (request?.panel)
        confirmGeneration(thread, request.panel, bindingGeneration(thread));
      created = true;
      publish(p);
      publishList();
      notifyThreadOperations(thread);
      const currentBoard = selected(thread) === id ? id : null;
      return info(
        id,
        currentBoard,
        bindingGeneration(thread),
        lease ?? activeLease(thread),
        currentBoard === id ? bindingEpoch(thread) : undefined,
      )!;
    } finally {
      endSwitch(thread, request?.panel);
      // Only the handler that actually acquired this reservation may complete
      // or revoke it; a rejected duplicate or foreign panel leaves it intact.
      if (
        request?.ticket !== undefined &&
        ticket !== undefined &&
        ticket === request.ticket
      ) {
        pendingSwitches.delete(request.ticket);
        if (!created) revokeTicket(thread, request.ticket, request.panel);
      }
    }
  }
  async function open(
    thread: string,
    board: string,
    generation?: number,
    request?: PanelRequest,
  ) {
    const guard = request?.guard;
    const operation =
      guard && request?.panel
        ? voiceOperations.get(operationKey(thread, guard.id))
        : undefined;
    if (guard && request?.panel && !operation)
      throw Error("The view changed. Switch again from the current map.");
    if (guard && operation && request?.panel) {
      if (
        operation.thread !== thread ||
        operation.panel !== request.panel ||
        operation.call !== guard.call ||
        operation.from !== guard.from ||
        operation.generation !== guard.generation
      )
        throw Error("The view changed. Switch again from the current map.");
      // The command pinned its target map at registration; a ticket for that
      // command cannot apply another map and stays untouched when refused.
      if (operation.target !== undefined && operation.target !== board)
        throw Error("The view changed. Switch again from the current map.");
    }
    let applied = false;
    const {
      lease,
      ticket,
      operation: pendingOperation,
    } = beginAttempt(thread, request?.panel, generation, request?.ticket, {
      voice: !!guard,
      ...(guard ? { guardId: guard.id } : {}),
    });
    beginSwitch(thread, request?.panel);
    const currentOperation = () =>
      pendingOperation !== undefined
        ? voiceOperations.get(operationKey(thread, pendingOperation))
        : operation;
    try {
      await chain;
      const p = await project(thread);
      const r = row(board);
      if (!r || r.project !== p) throw Error("Map unavailable.");
      // Resolve the concrete operation again just before the effect: a
      // terminal failure during the SDK check withdraws the ticket.
      const linked = currentOperation();
      const terminal =
        pendingOperation !== undefined
          ? !linked || linked.status === "failed"
          : linked?.status === "failed";
      if (
        guard &&
        request?.panel &&
        !callActive(thread, request.panel, guard.call)
      )
        throw Error("The visible Flux panel is unavailable.");
      if (currentAttempt(thread, ticket) && guard) {
        if (!callActive(thread, request?.panel, guard.call))
          throw Error("The visible Flux panel is unavailable.");
        if (
          !linked ||
          linked.opening === undefined ||
          linked.opening !== bindingEpoch(thread)
        )
          throw Error("The view changed. Switch again from the current map.");
        if (
          selected(thread) !== guard.from ||
          bindingGeneration(thread) !== guard.generation
        )
          throw Error("The view changed. Switch again from the current map.");
      }
      if (currentAttempt(thread, ticket) && !terminal) {
        assertCanSwitch(thread, board, request?.panel);
      }
      if (currentAttempt(thread, ticket) && !terminal) {
        applied = bind(thread, board, p, generation, !!request?.panel);
        if (applied) {
          if (request?.panel)
            confirmGeneration(thread, request.panel, bindingGeneration(thread));
          publish(p);
          if (linked) {
            Object.assign(linked, {
              status: "applied",
              target: board,
              appliedGeneration: bindingGeneration(thread),
              archived: !!r.archived,
              name: r.name,
            });
          }
          notifyThreadOperations(thread);
        }
      }
      if (ticket !== undefined && guard && linked && !applied && !terminal)
        failOperation(
          thread,
          linked.id,
          "The view changed. Switch again from the current map.",
        );
      const currentBoard = applied && selected(thread) === board ? board : null;
      return info(
        board,
        currentBoard,
        bindingGeneration(thread),
        lease ?? activeLease(thread),
        currentBoard === board ? bindingEpoch(thread) : undefined,
      )!;
    } catch (error) {
      const linked = currentOperation();
      if (ticket !== undefined && guard && linked)
        failOperation(
          thread,
          linked.id,
          error instanceof Error ? error.message : "Map unavailable.",
        );
      throw error;
    } finally {
      endSwitch(thread, request?.panel);
      // Only the handler that acquired the reserved ticket may complete or
      // revoke it; rejected duplicates and foreign panels are read-only.
      if (
        request?.ticket !== undefined &&
        ticket !== undefined &&
        ticket === request.ticket
      ) {
        pendingSwitches.delete(request.ticket);
        if (!applied) revokeTicket(thread, request.ticket, request.panel);
      }
    }
  }
  async function rename(thread: string, board: string, name: string) {
    await authorize(thread, board);
    const title = boardName.parse(name);
    db.prepare("UPDATE boards SET name=? WHERE id=?").run(title, board);
    publish(row(board)?.project);
    publishList();
    return null;
  }
  async function archive(thread: string, board: string, archived: boolean) {
    await authorize(thread, board);
    db.prepare("UPDATE boards SET archived=? WHERE id=?").run(
      archived ? 1 : 0,
      board,
    );
    publish(row(board)?.project);
    publishList();
    return null;
  }
  function touch(board: string) {
    const r = row(board);
    if (!r) return;
    db.prepare("UPDATE boards SET last_activity=? WHERE id=?").run(
      Date.now(),
      board,
    );
    publish(r.project);
    publishList();
  }
  function event(board: string, kind: string, ref: string, at = Date.now()) {
    db.prepare(
      `INSERT INTO board_events(board,kind,ref,at)
       SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM boards WHERE id=?)`,
    ).run(board, kind, ref, at, board);
  }
  function head(board: string): BoardBoundaryLike {
    const rev = read(board).rev;
    const event =
      db
        .prepare<[string], { seq: number }>(
          "SELECT coalesce(max(seq),0) AS seq FROM board_events WHERE board=?",
        )
        .get(board)?.seq ?? 0;
    return { rev, event };
  }
  type BoardBoundaryLike = { rev: number; event: number };
  const changePage = db.prepare<
    [string, number, number, number],
    { rev: number; actor: string; at: number; ids: string; operation: string }
  >(
    `SELECT rev,actor,at,ids,operation FROM changes
     WHERE thread=? AND rev>? AND rev<? AND ids!='[]'
     ORDER BY rev DESC LIMIT ?`,
  );
  function changesSince(board: string, from: number, to: number) {
    const rows: {
      rev: number;
      actor: string;
      at: number;
      ids: string[];
      operation: string;
    }[] = [];
    let before = to + 1;
    for (;;) {
      const page = changePage.all(board, from, before, 50);
      for (const row of page)
        rows.push({
          ...row,
          ids: JSON.parse(row.ids) as string[],
        });
      if (page.length < 50) break;
      before = page[page.length - 1]!.rev;
    }
    return rows.sort((a, b) => a.rev - b.rev);
  }
  async function visit(
    thread: string,
    board: string,
    visit?: string,
  ): Promise<BoardVisit> {
    await authorize(thread, board);
    return db.transaction(() => {
      assertAlive(board);
      const to = head(board);
      const prior = db
        .prepare<[string], { rev: number; event: number }>(
          "SELECT rev,event FROM board_visits WHERE board=?",
        )
        .get(board);
      if (!prior) {
        // Keep the initial head so a first panel that closes before its own
        // response still establishes the baseline without later changes.
        if (visit) rememberVisitHead(board, visit);
        else
          db.prepare(
            "INSERT OR IGNORE INTO board_meta(key,value) VALUES(?,?)",
          ).run("visit_pending:" + board + ":" + thread, JSON.stringify(to));
        // The first open reports no history from birth, and nothing advances
        // until the panel confirms that the state was actually shown.
        return { boardId: board, seen: null, head: to, summary: null };
      }
      const from = { rev: prior.rev, event: prior.event };
      const fromRev = Math.min(prior.rev, to.rev);
      const rows = fromRev < to.rev ? changesSince(board, fromRev, to.rev) : [];
      const counts = db
        .prepare<[string, number, number], { kind: string; n: number }>(
          `SELECT kind, count(*) AS n FROM board_events
           WHERE board=? AND seq>? AND seq<=? GROUP BY kind`,
        )
        .all(board, prior.event, to.event);
      const tasksCompleted = counts.find((c) => c.kind === "task")?.n ?? 0;
      const materialsAdded = counts.find((c) => c.kind === "material")?.n ?? 0;
      let nodesAdded = 0,
        nodesUpdated = 0,
        linksAdded = 0,
        linksUpdated = 0;
      const changed = new Set<string>();
      for (const row of rows) for (const id of row.ids) changed.add(id);
      const highlight: { id: string; signature: string }[] = [];
      if (rows.length) {
        const current = at(board, to.rev, read(board));
        const previous = at(board, fromRev, read(board));
        const oldNodes = new Set(previous.nodes.map((n) => n.id));
        const oldLinks = new Set(previous.links.map((l) => l.id));
        for (const n of current.nodes) {
          if (!oldNodes.has(n.id)) nodesAdded++;
          else if (changed.has(n.id)) nodesUpdated++;
        }
        for (const l of current.links) {
          if (!oldLinks.has(l.id)) linksAdded++;
          else if (changed.has(l.id)) linksUpdated++;
        }
        const objects = new Map<string, unknown>();
        for (const n of current.nodes) objects.set(n.id, n);
        for (const l of current.links) objects.set(l.id, l);
        for (const a of current.annotations ?? []) objects.set(a.id, a);
        for (const id of changed) {
          const object = objects.get(id);
          if (object !== undefined)
            highlight.push({ id, signature: stableBoardValue(object) });
        }
      }
      const summary =
        rows.length || tasksCompleted || materialsAdded
          ? {
              from,
              to,
              changes: rows,
              ids: [...changed],
              highlight,
              nodesAdded,
              nodesUpdated,
              linksAdded,
              linksUpdated,
              tasksCompleted,
              materialsAdded,
            }
          : null;
      return { boardId: board, seen: from, head: to, summary };
    })();
  }
  async function markSeen(
    thread: string,
    board: string,
    rev: number,
    event: number,
    visit?: string,
  ) {
    await authorize(thread, board);
    db.transaction(() => {
      assertAlive(board);
      const to = head(board);
      const prior = db
        .prepare<[string], { rev: number; event: number }>(
          "SELECT rev,event FROM board_visits WHERE board=?",
        )
        .get(board);
      const pendingKey = "visit_pending:" + board + ":" + (visit ?? thread);
      const pendingRow = db
        .prepare<[string], { value: string }>(
          "SELECT value FROM board_meta WHERE key=?",
        )
        .get(pendingKey);
      db.prepare("DELETE FROM board_meta WHERE key=?").run(pendingKey);
      const seenRev = Math.min(rev, to.rev);
      const seenEvent = Math.min(event, to.event);
      if (!prior) {
        let pending: { rev: number; event: number } | null = null;
        if (pendingRow) {
          try {
            const parsed = JSON.parse(pendingRow.value) as unknown;
            if (
              parsed &&
              typeof parsed === "object" &&
              "rev" in parsed &&
              typeof parsed.rev === "number" &&
              "event" in parsed &&
              typeof parsed.event === "number"
            )
              pending = { rev: parsed.rev, event: parsed.event };
          } catch {
            pending = null;
          }
        }
        // Combine the opening head snapshot with what the first panel actually
        // displayed, regardless of whether visit or markSeen arrived first.
        const firstRev = Math.max(
          seenRev,
          pending ? Math.min(pending.rev, to.rev) : 0,
        );
        const firstEvent = Math.max(
          seenEvent,
          pending ? Math.min(pending.event, to.event) : 0,
        );
        db.prepare(
          "INSERT INTO board_visits(board,rev,event,at) VALUES(?,?,?,?)",
        ).run(board, firstRev, firstEvent, Date.now());
        return;
      }
      const nextRev = Math.max(prior.rev, seenRev);
      const nextEvent = Math.max(prior.event, seenEvent);
      db.prepare(
        "UPDATE board_visits SET rev=?,event=?,at=? WHERE board=?",
      ).run(nextRev, nextEvent, Date.now(), board);
    })();
    return null;
  }
  function latestEvent(board: string) {
    return (
      db
        .prepare<[string], { seq: number }>(
          "SELECT coalesce(max(seq),0) AS seq FROM board_events WHERE board=?",
        )
        .get(board)?.seq ?? 0
    );
  }
  function cleanDeletion(board: string) {
    erase.trace(board);
    erase.work(board);
    erase.scene(board);
    db.prepare("UPDATE board_tombstones SET cleaned=1 WHERE board=?").run(
      board,
    );
  }
  function recoverDeletions() {
    const pendingCleanup = db
      .prepare<[], { board: string }>(
        "SELECT board FROM board_tombstones WHERE cleaned=0",
      )
      .all();
    for (const { board } of pendingCleanup) {
      try {
        cleanDeletion(board);
      } catch (error) {
        bb.log.error(
          "Flux could not finish cleaning a deleted map: " +
            (error instanceof Error ? error.name : "unknown error"),
        );
      }
    }
  }
  async function remove(thread: string, board: string) {
    const task = exclusive(board, async () => {
      await authorizeLocked(thread, board);
      const p = row(board)!.project;
      const bound = db.transaction(() => {
        if (
          db.prepare("SELECT 1 FROM board_tombstones WHERE board=?").get(board)
        )
          throw Error("Map already deleted.");
        // Stale rows from superseded workers do not keep a map deleted after
        // a later run of the same worker already finished.
        const live = `r.state IN (${activeSql}) AND (
          r.worker IS NULL OR r.id = (
            SELECT l.id FROM runs l
            WHERE l.board=r.board AND l.worker=r.worker
            ORDER BY l.rowid DESC LIMIT 1
          )
        )`;
        const active = db
          .prepare(
            `SELECT r.id FROM runs r WHERE r.board=? AND ${live} LIMIT 1`,
          )
          .get(board) as { id: string } | undefined;
        const pair = db
          .prepare(
            `SELECT a.run FROM board_run_access a JOIN runs r ON r.id=a.run
           WHERE a.board=? AND ${live} LIMIT 1`,
          )
          .get(board) as { run: string } | undefined;
        if (active || pair)
          throw Error("Stop active tasks on this map before deleting it.");
        db.prepare(
          "INSERT INTO board_tombstones(board,at,cleaned) VALUES(?,?,0)",
        ).run(board, Date.now());
        const bound = db
          .prepare<[string], { thread: string }>(
            "SELECT thread FROM board_bindings WHERE board=?",
          )
          .all(board);
        db.prepare("DELETE FROM board_bindings WHERE board=?").run(board);
        db.prepare(
          "DELETE FROM board_run_access WHERE board=? OR run IN (SELECT id FROM runs WHERE board=?)",
        ).run(board, board);
        db.prepare("DELETE FROM runs WHERE board=?").run(board);
        db.prepare("DELETE FROM board_places WHERE board=?").run(board);
        db.prepare("DELETE FROM board_visits WHERE board=?").run(board);
        db.prepare("DELETE FROM board_events WHERE board=?").run(board);
        db.prepare("DELETE FROM board_meta WHERE key LIKE ?").run(
          "visit_pending:" + board + ":%",
        );
        db.prepare("DELETE FROM boards WHERE id=?").run(board);
        return bound;
      })();
      // Epochs change only after the transaction committed, before any
      // publication or waiting-operation notification.
      for (const { thread: boundThread } of bound) bumpEpoch(boundThread);
      // Deletion invalidates every thread bound to the map. Notify waiting
      // operations immediately after the epochs change, before cleanup or
      // publication can throw or trigger another subscriber.
      const affected = new Set([thread, ...bound.map(({ thread: t }) => t)]);
      for (const boundThread of affected) notifyThreadOperations(boundThread);
      cleanDeletion(board);
      publish(p);
      publishList();
    });
    const running = task.catch(() => {});
    deletions.set(board, running);
    try {
      await task;
      return null;
    } finally {
      if (deletions.get(board) === running) deletions.delete(board);
    }
  }
  function runBoard(run: string) {
    return (
      db
        .prepare<[string], { board: string }>(
          "SELECT board FROM runs WHERE id=?",
        )
        .get(run)?.board ?? null
    );
  }
  function pairs(run: string) {
    return db
      .prepare<[string], { board: string }>(
        "SELECT board FROM board_run_access WHERE run=? ORDER BY at",
      )
      .all(run)
      .map((r) => r.board);
  }
  function allow(run: string, board: string) {
    assertAlive(board);
    if (!db.prepare("SELECT 1 FROM runs WHERE id=?").get(run))
      throw Error("Use the active run ID for this delegated Flux thread.");
    db.prepare(
      "INSERT OR IGNORE INTO board_run_access(run,board,at) VALUES(?,?,?)",
    ).run(run, board, Date.now());
  }
  function allowed(run: string, board: string) {
    const r = db
      .prepare<[string], { board: string }>("SELECT board FROM runs WHERE id=?")
      .get(run);
    if (r?.board === board) return true;
    return !!db
      .prepare("SELECT 1 FROM board_run_access WHERE run=? AND board=?")
      .get(run, board);
  }
  function role(thread: string) {
    return !!db
      .prepare("SELECT 1 FROM worker_roles WHERE thread=?")
      .get(thread);
  }
  function markWorker(thread: string, projectId?: string | null) {
    db.prepare(
      "INSERT OR IGNORE INTO worker_roles(thread,project,at) VALUES(?,?,?)",
    ).run(thread, projectId ?? null, Date.now());
  }
  function deleting(board: string) {
    return !!db
      .prepare("SELECT 1 FROM board_tombstones WHERE board=?")
      .get(board);
  }
  return {
    db,
    get ready() {
      return chain;
    },
    selected,
    view(thread: string, board: string) {
      return selected(thread) === board ? bindingGeneration(thread) : undefined;
    },
    opening(thread: string, board: string) {
      return selected(thread) === board ? bindingEpoch(thread) : undefined;
    },
    project,
    authorize,
    authorizeLocked,
    assertAlive,
    bound,
    list,
    listProject,
    panelState,
    switchCheck,
    switchStatus,
    panelLive,
    voiceCallLive,
    openVoiceCall,
    activateVoiceCall,
    closeVoiceCall,
    releasePanelVoiceCalls,
    confirmPanel,
    closePanel,
    panelClosed(thread: string, panel: string) {
      return panelEntry(thread, panel)?.closed === true;
    },
    setPanelClosed(fn: (thread: string, panel: string) => void) {
      panelClosedListener = fn;
    },
    reserveBoardSwitch,
    registerVoiceOperation,
    failVoiceOperation,
    watchVoiceOperation,
    cancelBoardSwitch,
    setRecordingPanel(
      fn: (board: string, thread?: string) => string | undefined,
    ) {
      recordingPanel = fn;
    },
    create,
    open,
    rename,
    archive,
    touch,
    exclusive,
    event,
    visit,
    rememberVisitHead,
    markSeen,
    latestEvent,
    recoverDeletions,
    remove,
    row,
    runBoard,
    pairs,
    allow,
    allowed,
    role,
    markWorker,
    deleting,
    switching,
    place,
    savePlace,
  };
}

export async function migrateLegacy(bb: BbPluginApi, db: Db, onlyKey?: string) {
  const api = bb.sdk.threads;
  const pending = onlyKey
    ? db
        .prepare<[string], { key: string }>(
          "SELECT key FROM board_legacy WHERE state='pending' AND key=? ORDER BY rowid",
        )
        .all(onlyKey)
    : db
        .prepare<[], { key: string }>(
          "SELECT key FROM board_legacy WHERE state='pending' ORDER BY rowid",
        )
        .all();
  if (!pending.length) return;
  const keys = pending.map((r) => r.key);
  const keySet = new Set(keys);
  const threads = new Map<string, ThreadRow>();
  for (let i = 0; i < keys.length; i += 200) {
    const chunk = keys.slice(i, i + 200);
    try {
      const rows = await api.list({
        threadIds: chunk,
        includeHidden: true,
        limit: chunk.length,
      });
      for (const row of rows as ThreadRow[]) {
        if (row && keySet.has(row.id)) threads.set(row.id, row);
      }
    } catch {
      // Absence from a failed listing is not evidence of deletion.
    }
  }
  const runProject = new Map<string, string>();
  for (const key of keys) {
    const rows = db
      .prepare<[string], { project: string }>(
        "SELECT DISTINCT project FROM runs WHERE board=?",
      )
      .all(key);
    if (rows.length === 1) runProject.set(key, rows[0].project);
    else if (rows.length > 1) runProject.set(key, "__conflict__");
  }
  const fact = db.prepare<
    [string],
    { project: string | null; deleted: number }
  >("SELECT project,deleted FROM board_facts WHERE thread=?");
  const worker = db.prepare("SELECT 1 FROM runs WHERE worker=? LIMIT 1");
  const insertBoard = db.prepare(
    "INSERT INTO boards(id,project,name,archived,created,last_activity) VALUES(?,?,?,0,?,?)",
  );
  const bind = db.prepare(
    "INSERT OR IGNORE INTO board_bindings(thread,board,project,generation) VALUES(?,?,?,0)",
  );
  const sceneTitle = db.prepare<[string], { body: string }>(
    "SELECT body FROM scenes WHERE thread=?",
  );
  const lastAt = db.prepare<[string], { at: number | null }>(
    "SELECT max(at) AS at FROM changes WHERE thread=?",
  );
  const close = db.prepare(
    "UPDATE board_legacy SET state='closed',reason=?,at=? WHERE key=? AND state='pending'",
  );
  const updates = legacyTables.map(([table, column]) =>
    db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`),
  );

  for (const key of keys) {
    const listed = threads.get(key);
    const factRow = fact.get(key);
    const projects = new Set<string>();
    if (listed?.projectId) projects.add(listed.projectId);
    const rp = runProject.get(key);
    if (rp && rp !== "__conflict__") projects.add(rp);
    if (factRow?.project) projects.add(factRow.project);
    if (runProject.get(key) === "__conflict__" || projects.size > 1) {
      close.run("conflict", Date.now(), key);
      bb.log.warn(
        "Flux kept a conflicting legacy map closed; project membership was not proven.",
      );
      continue;
    }
    if (projects.size === 0) {
      // Temporary lack of evidence (empty listing or SDK error) is not a
      // contradiction: keep the key pending for a later fact or restart.
      bb.log.warn(
        "Flux deferred an unconfirmed legacy map; project membership was not proven.",
      );
      continue;
    }
    const project = [...projects][0];
    let migrated = false;
    db.transaction(() => {
      const current = db
        .prepare<[string], { state: string }>(
          "SELECT state FROM board_legacy WHERE key=?",
        )
        .get(key);
      if (current?.state !== "pending") return;
      const liveFact = fact.get(key);
      if (liveFact?.project && liveFact.project !== project) {
        close.run("conflict", Date.now(), key);
        bb.log.warn(
          "Flux kept a conflicting legacy map closed; project membership was not proven.",
        );
        return;
      }
      const isWorker =
        !!worker.get(key) ||
        db.prepare("SELECT 1 FROM worker_roles WHERE thread=?").get(key);
      const liveThread =
        !!listed &&
        !listed.deletedAt &&
        !liveFact?.deleted &&
        listed.visibility !== "hidden" &&
        !isWorker;
      const id = "b_" + randomUUID();
      let name = "Untitled map";
      const saved = sceneTitle.get(key);
      if (saved) {
        try {
          const body = JSON.parse(saved.body);
          if (typeof body?.title === "string" && body.title.trim())
            name = body.title.trim().slice(0, 200);
        } catch {
          // Keep the default name for malformed legacy JSON.
        }
      }
      const now = Date.now();
      insertBoard.run(id, project, name, now, lastAt.get(key)?.at ?? now);
      // Preserve the old initiator key before moving runs to the new map ID.
      db.prepare(
        "UPDATE runs SET initiator=coalesce(initiator, board) WHERE board=?",
      ).run(key);
      for (const update of updates) update.run(id, key);
      if (liveThread) bind.run(key, id, project);
      db.prepare(
        "UPDATE board_legacy SET state='migrated',project=?,board=?,at=? WHERE key=?",
      ).run(project, id, now, key);
      migrated = true;
    })();
    void migrated;
  }
}
