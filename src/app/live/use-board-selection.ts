import type { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { BoardInfo } from "../../shared/boards";
import { switchPanelBoard } from "./board-switch";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const panelOrderKey = "flux.panelOrder";
function nextPanelOrder() {
  try {
    const storage =
      typeof window === "undefined" ? undefined : window.localStorage;
    if (storage) {
      const next = Number(storage.getItem(panelOrderKey) ?? "0") + 1;
      if (Number.isSafeInteger(next) && next > 0) {
        storage.setItem(panelOrderKey, String(next));
        return next;
      }
    }
  } catch {
    // Fall back to the shared in-context counter below.
  }
  const scope = globalThis as typeof globalThis & {
    __fluxPanelOrder?: number;
  };
  scope.__fluxPanelOrder = (scope.__fluxPanelOrder ?? 0) + 1;
  return scope.__fluxPanelOrder;
}

export function usePanelBoards(
  threadId: string,
  rpc: Rpc,
  report: (error: unknown) => void,
  stopOwnRef: { current: () => Promise<void> },
) {
  const [identity] = useState(() => ({
    panel: crypto.randomUUID(),
    creation: nextPanelOrder(),
  }));
  const panel = identity.panel;
  const creation = identity.creation;
  const [generation, setGeneration] = useState(0);
  const generationRef = useRef(0);
  const leaseRef = useRef<number | undefined>(undefined);
  const requestRef = useRef(0);
  const stateRequest = useRef(0);
  const [board, setBoard] = useState<string | null>();
  const boardRef = useRef<string | null | undefined>(board);
  boardRef.current = board;
  const pending = useRef<string | null>(null);
  const [maps, setMaps] = useState<BoardInfo[]>([]);
  const [switching, setSwitching] = useState(false);
  const switchingRef = useRef(false);
  const switches = useRef(0);
  const alive = useRef(true);
  const syncGeneration = useCallback((value: number | undefined) => {
    if (typeof value === "number" && value > generationRef.current) {
      generationRef.current = value;
      setGeneration(value);
    }
  }, []);
  const refreshMaps = useCallback(async () => {
    const request = requestRef.current;
    const state = ++stateRequest.current;
    const snapshot = await rpc.call("boardState", {
      thread: threadId,
      panel,
      creation,
      generation: generationRef.current,
    });
    if (
      !alive.current ||
      state !== stateRequest.current ||
      request !== requestRef.current
    )
      return snapshot.boards;
    syncGeneration(snapshot.generation);
    leaseRef.current = snapshot.lease;
    setMaps(snapshot.boards);
    setBoard(snapshot.board);
    return snapshot.boards;
  }, [creation, panel, rpc, threadId, syncGeneration]);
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
  function leasePart() {
    return leaseRef.current === undefined ? {} : { lease: leaseRef.current };
  }
  useEffect(() => {
    alive.current = true;
    void refreshMaps().catch(report);
    return () => {
      alive.current = false;
    };
  }, [refreshMaps, report]);
  function nextGeneration() {
    const next = ++generationRef.current;
    setGeneration(next);
    return next;
  }
  async function reconcileBoard(request: number) {
    try {
      const actual = await rpc.call("boardFor", threadId);
      if (requestRef.current === request) setBoard(actual);
    } catch {
      // Keep the last confirmed selection when reconciliation is unavailable.
    }
  }
  async function switchBoard(next: string) {
    if (next === boardRef.current && pending.current === null) return;
    report("");
    const request = ++requestRef.current;
    const attempt = nextGeneration();
    pending.current = next;
    let reconciled: Promise<void> | undefined;
    beginSwitch();
    try {
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        open: () =>
          rpc.call("openBoard", {
            thread: threadId,
            board: next,
            generation: attempt,
            panel,
            creation,
            ...leasePart(),
          }),
        apply: (selected) => {
          if (requestRef.current !== request) return;
          syncGeneration(selected.generation);
          if (typeof selected.lease === "number")
            leaseRef.current = selected.lease;
          if (!selected.selected) {
            reconciled = reconcileBoard(request);
            return;
          }
          setBoard(selected.id);
        },
      });
      if (reconciled) await reconciled;
    } catch (value) {
      if (requestRef.current === request) {
        await reconcileBoard(request);
        report(value);
      }
      return;
    } finally {
      try {
        if (requestRef.current === request) {
          pending.current = null;
          await refreshMaps().catch(report);
        }
      } finally {
        endSwitch();
      }
    }
  }
  async function newBoard() {
    report("");
    const request = ++requestRef.current;
    const attempt = nextGeneration();
    pending.current = "new";
    beginSwitch();
    try {
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        open: () =>
          rpc.call("createBoard", {
            thread: threadId,
            generation: attempt,
            panel,
            creation,
            ...leasePart(),
          }),
        apply: (created) => {
          if (requestRef.current !== request) return;
          syncGeneration(created.generation);
          if (typeof created.lease === "number")
            leaseRef.current = created.lease;
          setBoard(created.id);
        },
      });
    } catch (value) {
      if (requestRef.current === request) {
        await reconcileBoard(request);
        report(value);
      }
      return;
    } finally {
      try {
        if (requestRef.current === request) {
          pending.current = null;
          await refreshMaps().catch(report);
        }
      } finally {
        endSwitch();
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
  return {
    panel,
    generation,
    board,
    maps,
    switching,
    switchingRef,
    refreshMaps,
    switchBoard,
    newBoard,
    renameBoard,
  };
}
