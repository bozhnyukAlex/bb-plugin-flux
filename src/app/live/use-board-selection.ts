import { useRealtime, type useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type {
  BoardCard,
  BoardSwitchGuard,
  BoardSwitchResult,
} from "../../shared/boards";
import { switchPanelBoard } from "./board-switch";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export function usePanelBoards(
  threadId: string,
  rpc: Rpc,
  report: (error: unknown) => void,
  stopOwnRef: { current: () => Promise<void> },
) {
  const [panel] = useState(() => crypto.randomUUID());
  const [generation, setGeneration] = useState(0);
  const generationRef = useRef(0);
  const attemptRef = useRef(0);
  const requestRef = useRef(0);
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
  const syncGeneration = useCallback((value: number | undefined) => {
    if (typeof value !== "number") return;
    if (value > generationRef.current) generationRef.current = value;
    if (value > attemptRef.current) attemptRef.current = value;
    setGeneration((current) => Math.max(current, value));
  }, []);
  const refreshMaps = useCallback(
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
        return snapshot.boards;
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
        return confirmed.boards;
      syncGeneration(confirmed.generation);
      setMaps(confirmed.boards);
      setKnownBoards(confirmed.boards.map((item) => item.id));
      setBoard(confirmed.board);
      return confirmed.boards;
    },
    [panel, rpc, threadId, syncGeneration],
  );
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
  function nextGeneration() {
    const next = ++attemptRef.current;
    setGeneration((current) => Math.max(current, next));
    return next;
  }
  async function reconcileBoard(request: number) {
    try {
      const actual = await rpc.call("boardFor", threadId);
      if (requestRef.current === request) {
        if (actual) addKnownBoard(actual);
        setBoard(actual);
      }
    } catch {
      // Keep the last confirmed selection when reconciliation is unavailable.
    }
  }
  async function runSwitch(
    next: string,
    guard?: BoardSwitchGuard,
    signal?: AbortSignal,
  ): Promise<BoardSwitchResult> {
    if (signal?.aborted) return { ok: false, error: "Map switch cancelled." };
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
    const attempt = nextGeneration();
    pending.current = next;
    let reconciled: Promise<void> | undefined;
    let intent: number | undefined;
    let outcome: BoardSwitchResult = {
      ok: false,
      error: "Map switch failed.",
    };
    beginSwitch();
    try {
      const reservation = await rpc.call("reserveBoardSwitch", {
        thread: threadId,
        panel,
        generation: attempt,
        ...(guard ? { guard } : {}),
      });
      if (!alive.current)
        return { ok: false, error: "The Flux panel is no longer visible." };
      syncGeneration(reservation.generation);
      if (reservation.ticket === null) {
        if (requestRef.current === request) await reconcileBoard(request);
        return {
          ok: false,
          error: signal?.aborted
            ? "Map switch cancelled."
            : "The view changed. Switch again from the current map.",
        };
      }
      if (signal?.aborted) return { ok: false, error: "Map switch cancelled." };
      const ticket = reservation.ticket;
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        active: () => alive.current && !signal?.aborted,
        open: () => {
          if (signal?.aborted) throw Error("Map switch cancelled.");
          return rpc.call("openBoard", {
            thread: threadId,
            board: next,
            generation: attempt,
            panel,
            ticket,
            ...(guard ? { guard } : {}),
          });
        },
        apply: (selected) => {
          if (
            requestRef.current !== request ||
            signal?.aborted ||
            !alive.current
          )
            return;
          syncGeneration(selected.generation);
          if (!selected.selected) {
            reconciled = reconcileBoard(request);
            outcome = {
              ok: false,
              error: "The view changed. Switch again from the current map.",
            };
            return;
          }
          addKnownBoard(selected.id);
          setBoard(selected.id);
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
        } else {
          try {
            const actual = await rpc.call("boardFor", threadId);
            if (actual === next) {
              let state:
                | {
                    generation: number;
                    boards: BoardCard[];
                  }
                | undefined;
              try {
                state = await rpc.call("boardState", {
                  thread: threadId,
                  panel,
                });
              } catch {
                state = undefined;
              }
              if (state) {
                syncGeneration(state.generation);
                if (alive.current && requestRef.current === request)
                  setMaps(state.boards);
              }
              if (alive.current && requestRef.current === request) {
                addKnownBoard(next);
                setBoard(next);
              }
              const card = state?.boards.find((item) => item.id === next);
              outcome = {
                ok: true,
                board: next,
                archived: card?.archived,
                name: card?.name,
                generation: state?.generation,
                reconciled: true,
              };
              intent = undefined;
            } else {
              if (alive.current && requestRef.current === request) {
                if (typeof actual === "string") {
                  addKnownBoard(actual);
                  setBoard(actual);
                }
              }
              outcome = {
                ok: false,
                board: typeof actual === "string" ? actual : undefined,
                error:
                  value instanceof Error
                    ? value.message
                    : "The map switch did not apply. Check the current view.",
              };
              report(value);
            }
          } catch {
            outcome = {
              ok: false,
              error:
                "The map switch outcome is unknown. Check the current view.",
            };
            report(value);
          }
        }
      }
      return outcome;
    } finally {
      try {
        if (
          alive.current &&
          requestRef.current === request &&
          !signal?.aborted
        ) {
          pending.current = null;
          await refreshMaps(intent).catch(report);
        }
      } finally {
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
    const attempt = nextGeneration();
    pending.current = "new";
    let intent: number | undefined;
    beginSwitch();
    try {
      const reservation = await rpc.call("reserveBoardSwitch", {
        thread: threadId,
        panel,
        generation: attempt,
      });
      if (!alive.current) return;
      syncGeneration(reservation.generation);
      if (reservation.ticket === null) {
        if (requestRef.current === request) await reconcileBoard(request);
        return;
      }
      const ticket = reservation.ticket;
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        active: () => alive.current,
        open: () =>
          rpc.call("createBoard", {
            thread: threadId,
            generation: attempt,
            panel,
            ticket,
          }),
        apply: (created) => {
          if (requestRef.current !== request) return;
          syncGeneration(created.generation);
          addKnownBoard(created.id);
          setBoard(created.id);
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
        if (alive.current && requestRef.current === request) {
          pending.current = null;
          await refreshMaps(intent).catch(report);
        }
      } finally {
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
