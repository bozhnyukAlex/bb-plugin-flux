import {
  useRealtime,
  useRealtimeConnectionState,
  type useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type {
  BoardCard,
  BoardSwitchGuard,
  BoardSwitchResult,
} from "../../shared/boards";
import { switchPanelBoard } from "./board-switch";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type BoardSnapshot = {
  board: string | null;
  generation: number;
  opening?: number;
  lease?: number;
  boards: BoardCard[];
};
type SwitchStatus = {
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
};

export function usePanelBoards(
  threadId: string,
  rpc: Rpc,
  report: (error: unknown) => void,
  stopOwnRef: { current: () => Promise<void> },
) {
  const [panel] = useState(() => crypto.randomUUID());
  const [generation, setGeneration] = useState(0);
  const [opening, setOpening] = useState<number | undefined>(undefined);
  const attemptRef = useRef(0);
  const [intent, setIntent] = useState(0);
  const requestRef = useRef(0);
  const currentKind = useRef<"manual" | "voice" | null>(null);
  const stateRequest = useRef(0);
  const [board, setBoard] = useState<string | null>();
  const boardRef = useRef<string | null | undefined>(board);
  boardRef.current = board;
  const pending = useRef<string | null>(null);
  const [maps, setMaps] = useState<BoardCard[]>([]);
  const [knownBoards, setKnownBoards] = useState<readonly string[] | null>(
    null,
  );
  const [switching, setSwitching] = useState(false);
  const switchingRef = useRef(false);
  const switches = useRef(0);
  const alive = useRef(true);
  const needsRefresh = useRef(false);
  const addKnownBoard = useCallback((id: string) => {
    setKnownBoards((current) =>
      !current || current.includes(id) ? current : [...current, id],
    );
  }, []);
  // A confirmed snapshot is the only source of the (board, generation) pair.
  const applySnapshot = useCallback(
    (
      nextBoard: string | null,
      value: number | undefined,
      boards?: BoardCard[],
      nextOpening?: number,
    ) => {
      if (typeof value !== "number") return false;
      setGeneration(value);
      setOpening(typeof nextBoard === "string" ? nextOpening : undefined);
      setBoard(nextBoard);
      boardRef.current = nextBoard;
      if (typeof nextBoard === "string") addKnownBoard(nextBoard);
      if (boards) {
        setMaps(boards);
        setKnownBoards(boards.map((item) => item.id));
      }
      return true;
    },
    [addKnownBoard],
  );
  // Manual attempts whose completion was not confirmed by the server yet.
  // Each record is kept until an explicit idempotent revocation succeeds.
  const revocations = useRef(
    new Map<number, { thread: string; panel: string; intent: number }>(),
  );
  const flushRef = useRef<Promise<void>>(Promise.resolve());
  const flushRevocations = useCallback(async () => {
    const run = flushRef.current
      .catch(() => {})
      .then(async () => {
        for (const record of [...revocations.current.values()]) {
          try {
            await rpc.call("cancelBoardSwitch", {
              thread: record.thread,
              panel: record.panel,
              generation: record.intent,
            });
            if (revocations.current.get(record.intent) === record)
              revocations.current.delete(record.intent);
          } catch (error) {
            report(error);
          }
        }
      });
    flushRef.current = run.catch(() => {});
    return run;
  }, [report, rpc]);
  const rememberRevocation = useCallback(
    (intent: number) => {
      revocations.current.set(intent, { thread: threadId, panel, intent });
    },
    [panel, threadId],
  );
  const fetchConfirmed = useCallback(
    async (intent?: number) => {
      const request = requestRef.current;
      const state = ++stateRequest.current;
      const snapshot = await rpc.call("boardState", {
        thread: threadId,
        panel,
        ...(intent === undefined ? {} : { generation: intent }),
      });
      if (
        !alive.current ||
        state !== stateRequest.current ||
        request !== requestRef.current
      )
        return { stale: true as const, boards: snapshot.boards };
      const confirmed = await rpc.call("confirmPanel", {
        thread: threadId,
        panel,
        lease: snapshot.lease,
      });
      if (
        !alive.current ||
        state !== stateRequest.current ||
        request !== requestRef.current
      )
        return { stale: true as const, boards: confirmed.boards };
      return { stale: false as const, confirmed };
    },
    [panel, rpc, threadId],
  );
  const refreshMaps = useCallback(
    async (intent?: number) => {
      if (revocations.current.size) await flushRevocations();
      const result = await fetchConfirmed(intent);
      if (result.stale) return result.boards;
      const { confirmed } = result;
      applySnapshot(
        confirmed.board,
        confirmed.generation,
        confirmed.boards,
        confirmed.opening,
      );
      return confirmed.boards;
    },
    [applySnapshot, fetchConfirmed, flushRevocations],
  );
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (connection !== "connected" || previous === "connected") return;
    void (async () => {
      if (revocations.current.size) await flushRevocations();
      if (!alive.current) return;
      await refreshMaps().catch(report);
    })();
  }, [connection, flushRevocations, refreshMaps, report]);
  function beginSwitch() {
    switches.current++;
    switchingRef.current = true;
    setSwitching(true);
  }
  function endSwitch() {
    switches.current--;
    if (switches.current === 0) {
      switchingRef.current = false;
      setSwitching(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void refreshMaps().catch((error) => {
      if (alive.current) {
        setBoard(null);
        report(error);
      }
    });
    return () => {
      alive.current = false;
      // Unregister this live view so another panel of the thread can manage it.
      void rpc.call("closePanel", { thread: threadId, panel }).catch(() => {});
    };
  }, [panel, refreshMaps, report, rpc, threadId]);
  const reconcile = useCallback(async () => {
    if (!alive.current || switchingRef.current || pending.current) return;
    if (!needsRefresh.current) return;
    needsRefresh.current = false;
    await refreshMaps().catch(() => {});
  }, [refreshMaps]);
  useRealtime("board:" + threadId, () => {
    needsRefresh.current = true;
    void reconcile();
  });
  useRealtime("boards", () => {
    if (switchingRef.current) {
      needsRefresh.current = true;
      return;
    }
    void refreshMaps().catch(() => {});
  });
  function nextIntent() {
    const next = ++attemptRef.current;
    setIntent(next);
    return next;
  }
  async function reconcileSnapshot(request: number, intent?: number) {
    if (requestRef.current !== request) return undefined;
    const result = await fetchConfirmed(intent);
    if (result.stale || requestRef.current !== request) return undefined;
    const { confirmed } = result;
    applySnapshot(
      confirmed.board,
      confirmed.generation,
      confirmed.boards,
      confirmed.opening,
    );
    return confirmed;
  }
  async function reconcileBoard(request: number) {
    try {
      await reconcileSnapshot(request);
    } catch {
      // Keep the last confirmed pair when reconciliation is unavailable.
    }
  }
  async function reconcileManual(
    request: number,
    next: string,
    value: unknown,
  ): Promise<BoardSwitchResult> {
    let state: BoardSnapshot | undefined;
    let failed = false;
    try {
      state = await reconcileSnapshot(request);
    } catch {
      failed = true;
    }
    if (requestRef.current !== request)
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    if (failed)
      return {
        ok: false,
        error: "The map switch outcome is unknown. Check the current view.",
      };
    if (!state)
      return {
        ok: false,
        error: "The map switch outcome is unknown. Check the current view.",
      };
    if (state.board === next) {
      const card = state.boards.find((item) => item.id === next);
      return {
        ok: true,
        board: next,
        archived: card?.archived,
        name: card?.name,
        generation: state.generation,
        reconciled: true,
      };
    }
    report(value);
    return {
      ok: false,
      board: typeof state.board === "string" ? state.board : undefined,
      error:
        value instanceof Error
          ? value.message
          : "The map switch did not apply. Check the current view.",
    };
  }
  async function reconcileGuarded(
    request: number,
    next: string,
    guard: BoardSwitchGuard,
    value: unknown,
  ): Promise<BoardSwitchResult> {
    let status: SwitchStatus | undefined;
    try {
      status = await rpc.call("boardSwitchStatus", {
        thread: threadId,
        panel,
        id: guard.id,
        call: guard.call,
        boardId: next,
      });
    } catch {
      status = undefined;
    }
    if (requestRef.current !== request)
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    if (
      status?.status === "applied" &&
      status.board === next &&
      status.from === guard.from &&
      status.sourceGeneration === guard.generation &&
      status.currentBoard === next &&
      status.generation !== undefined &&
      status.currentGeneration === status.generation
    ) {
      applySnapshot(next, status.generation, undefined, status.currentOpening);
      return {
        ok: true,
        board: next,
        archived: status.archived,
        name: status.name,
        generation: status.generation,
        reconciled: true,
      };
    }
    if (
      status &&
      status.currentGeneration !== undefined &&
      (typeof status.currentBoard === "string" || status.currentBoard === null)
    )
      applySnapshot(
        status.currentBoard,
        status.currentGeneration,
        undefined,
        status.currentOpening,
      );
    report(value);
    if (status?.status === "failed")
      return {
        ok: false,
        board:
          typeof status.currentBoard === "string"
            ? status.currentBoard
            : undefined,
        error:
          status.error ??
          (value instanceof Error ? value.message : "Map switch failed."),
      };
    return {
      ok: false,
      board:
        typeof status?.currentBoard === "string"
          ? status.currentBoard
          : undefined,
      error:
        value instanceof Error
          ? value.message
          : "The map switch outcome is unknown. Check the current view.",
    };
  }
  async function runSwitch(
    next: string,
    guard?: BoardSwitchGuard,
    signal?: AbortSignal,
  ): Promise<BoardSwitchResult> {
    const voice = !!guard;
    if (signal?.aborted) return { ok: false, error: "Map switch cancelled." };
    // A started manual choice keeps priority over a late voice switch, even
    // before its reservation reaches the server.
    if (voice && currentKind.current === "manual")
      return {
        ok: false,
        error: "The view changed. Switch again from the current map.",
      };
    if (next === boardRef.current && pending.current === null) {
      const currentMap = maps.find((item) => item.id === next);
      return {
        ok: true,
        board: next,
        already: true,
        archived: currentMap?.archived,
        name: currentMap?.name,
      };
    }
    report("");
    const request = ++requestRef.current;
    const attempt = nextIntent();
    currentKind.current = voice ? "voice" : "manual";
    pending.current = next;
    let reconciled: Promise<void> | undefined;
    let intent: number | undefined;
    let consumed = false;
    let staleResponse = false;
    let aborted = signal?.aborted === true;
    let reservedTicket: number | null | undefined;
    let outcome: BoardSwitchResult = {
      ok: false,
      error: "Map switch failed.",
    };
    const onAbort = () => {
      aborted = true;
      if (staleResponse) return;
      rememberRevocation(attempt);
      void flushRevocations();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    beginSwitch();
    try {
      if (revocations.current.size) void flushRevocations();
      const reservation = await rpc.call("reserveBoardSwitch", {
        thread: threadId,
        panel,
        generation: attempt,
        ...(guard ? { guard } : {}),
      });
      reservedTicket = reservation.ticket;
      if (!alive.current)
        return { ok: false, error: "The Flux panel is no longer visible." };
      if (requestRef.current !== request) {
        // A delayed reservation of an older request has no side effects.
        staleResponse = true;
        return {
          ok: false,
          error: "The view changed. Switch again from the current map.",
        };
      }
      if (reservation.ticket === null) {
        await reconcileBoard(request);
        return {
          ok: false,
          error: signal?.aborted
            ? "Map switch cancelled."
            : "The view changed. Switch again from the current map.",
        };
      }
      const reserved = reservation.ticket;
      if (signal?.aborted) return { ok: false, error: "Map switch cancelled." };
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        active: () => alive.current && !signal?.aborted,
        open: () => {
          if (signal?.aborted) throw Error("Map switch cancelled.");
          return rpc
            .call("openBoard", {
              thread: threadId,
              board: next,
              generation: attempt,
              panel,
              ticket: reserved,
              ...(guard ? { guard } : {}),
            })
            .then((selected) => {
              consumed = true;
              return selected;
            });
        },
        apply: (selected) => {
          if (
            requestRef.current !== request ||
            signal?.aborted ||
            !alive.current
          )
            return;
          if (!selected.selected) {
            reconciled = reconcileBoard(request);
            outcome = {
              ok: false,
              error: "The view changed. Switch again from the current map.",
            };
            return;
          }
          applySnapshot(
            selected.id,
            selected.generation,
            undefined,
            selected.opening,
          );
          outcome = {
            ok: true,
            board: selected.id,
            archived: selected.archived,
            name: selected.name,
            generation: selected.generation,
          };
        },
      });
      if (reconciled) await reconciled;
      if (signal?.aborted) return { ok: false, error: "Map switch cancelled." };
      return outcome;
    } catch (value) {
      if (requestRef.current === request) {
        intent = attempt;
        if (signal?.aborted) {
          outcome = { ok: false, error: "Map switch cancelled." };
        } else if (guard) {
          outcome = await reconcileGuarded(request, next, guard, value);
        } else {
          outcome = await reconcileManual(request, next, value);
        }
      }
      return outcome;
    } finally {
      try {
        // A sent RPC is not a consumed reservation: keep an unconfirmed
        // completion until the server confirms the idempotent revocation.
        if (
          !staleResponse &&
          ((!consumed && !outcome.ok && reservedTicket !== null) || aborted)
        ) {
          rememberRevocation(attempt);
          void flushRevocations();
        }
        if (alive.current && requestRef.current === request) {
          pending.current = null;
          currentKind.current = null;
          await refreshMaps(intent).catch(report);
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (requestRef.current === request) currentKind.current = null;
        endSwitch();
        await reconcile();
      }
    }
  }
  async function switchBoard(next: string) {
    await runSwitch(next);
  }
  async function switchBoardGuarded(
    next: string,
    guard?: BoardSwitchGuard,
    signal?: AbortSignal,
  ) {
    return runSwitch(next, guard, signal);
  }
  async function newBoard() {
    report("");
    const request = ++requestRef.current;
    const attempt = nextIntent();
    currentKind.current = "manual";
    pending.current = "new";
    let intent: number | undefined;
    let consumed = false;
    let staleResponse = false;
    let reservedTicket: number | null | undefined;
    beginSwitch();
    try {
      if (revocations.current.size) void flushRevocations();
      const reservation = await rpc.call("reserveBoardSwitch", {
        thread: threadId,
        panel,
        generation: attempt,
      });
      reservedTicket = reservation.ticket;
      if (!alive.current) return;
      if (requestRef.current !== request) {
        staleResponse = true;
        return;
      }
      if (reservation.ticket === null) {
        await reconcileBoard(request);
        return;
      }
      const reserved = reservation.ticket;
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        active: () => alive.current,
        open: () =>
          rpc
            .call("createBoard", {
              thread: threadId,
              generation: attempt,
              panel,
              ticket: reserved,
            })
            .then((created) => {
              consumed = true;
              return created;
            }),
        apply: (created) => {
          if (requestRef.current !== request || !alive.current) return;
          if (!created.selected) {
            void reconcileBoard(request);
            return;
          }
          applySnapshot(
            created.id,
            created.generation,
            undefined,
            created.opening,
          );
        },
      });
    } catch (value) {
      if (requestRef.current === request) {
        intent = attempt;
        await reconcileBoard(request);
        report(value);
      }
      return;
    } finally {
      try {
        // Keep an unconfirmed manual completion until the server confirms its
        // idempotent revocation; a newer attempt is never touched.
        if (!staleResponse && !consumed && reservedTicket !== null) {
          rememberRevocation(attempt);
          void flushRevocations();
        }
        if (alive.current && requestRef.current === request) {
          pending.current = null;
          currentKind.current = null;
          await refreshMaps(intent).catch(report);
        }
      } finally {
        if (requestRef.current === request) currentKind.current = null;
        endSwitch();
        await reconcile();
      }
    }
  }
  async function renameBoard(name: string) {
    if (!boardRef.current) return;
    await rpc.call("renameBoard", {
      thread: threadId,
      board: boardRef.current,
      name,
    });
    await refreshMaps();
  }
  async function archiveBoard(board: string, archived: boolean) {
    await rpc.call("archiveBoard", { thread: threadId, board, archived });
    await refreshMaps();
  }
  async function deleteBoard(board: string) {
    await rpc.call("deleteBoard", { thread: threadId, board });
    setKnownBoards((current) =>
      current ? current.filter((id) => id !== board) : current,
    );
    await refreshMaps();
  }
  return {
    panel,
    generation,
    opening,
    intent,
    board,
    maps,
    knownBoards,
    switching,
    switchingRef,
    refreshMaps,
    switchBoard,
    switchBoardGuarded,
    newBoard,
    renameBoard,
    archiveBoard,
    deleteBoard,
  };
}
