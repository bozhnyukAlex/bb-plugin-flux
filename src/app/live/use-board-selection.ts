import type { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { BoardInfo } from "../../shared/boards";
import { switchPanelBoard } from "./board-switch";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const panelOrderKey = "flux.panelOrder";
function nextPanelOrder() {
  const storage =
    typeof window === "undefined" ? undefined : window.localStorage;
  if (!storage) throw Error("Map panel order storage is unavailable.");
  const stored = storage.getItem(panelOrderKey);
  const current =
    stored === null
      ? 0
      : /^(0|[1-9][0-9]*)$/.test(stored)
        ? Number(stored)
        : NaN;
  if (!Number.isSafeInteger(current) || current < 0)
    throw Error("Map panel order storage is invalid.");
  const next = current + 1;
  if (!Number.isSafeInteger(next))
    throw Error("Map panel order storage is invalid.");
  storage.setItem(panelOrderKey, String(next));
  if (Number(storage.getItem(panelOrderKey)) !== next)
    throw Error("Map panel order storage could not be saved.");
  return next;
}

export function usePanelBoards(
  threadId: string,
  rpc: Rpc,
  report: (error: unknown) => void,
  stopOwnRef: { current: () => Promise<void> },
) {
  const [identity] = useState(() => {
    const panel = crypto.randomUUID();
    try {
      return { panel, creation: nextPanelOrder() };
    } catch (error) {
      return {
        panel,
        creation: undefined,
        creationError:
          error instanceof Error
            ? error
            : Error("Map panel order storage is unavailable."),
      };
    }
  });
  const panel = identity.panel;
  const creation = identity.creation;
  const creationError = identity.creationError;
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
  const refreshMaps = useCallback(
    async (intent?: number) => {
      if (creation === undefined)
        throw creationError ?? Error("Map panel order storage is unavailable.");
      const request = requestRef.current;
      const state = ++stateRequest.current;
      const snapshot = await rpc.call("boardState", {
        thread: threadId,
        panel,
        creation,
        ...(intent === undefined ? {} : { generation: intent }),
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
    },
    [creation, creationError, panel, rpc, threadId, syncGeneration],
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
  function leasePart() {
    return leaseRef.current === undefined ? {} : { lease: leaseRef.current };
  }
  useEffect(() => {
    alive.current = true;
    if (creation === undefined) {
      setBoard(null);
      report(creationError ?? Error("Map panel order storage is unavailable."));
    } else void refreshMaps().catch(report);
    return () => {
      alive.current = false;
    };
  }, [creation, creationError, refreshMaps, report]);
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
    if (creation === undefined) {
      report(creationError ?? Error("Map panel order storage is unavailable."));
      return;
    }
    if (next === boardRef.current && pending.current === null) return;
    report("");
    const request = ++requestRef.current;
    const attempt = nextGeneration();
    pending.current = next;
    let reconciled: Promise<void> | undefined;
    let intent: number | undefined;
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
        intent = attempt;
        await reconcileBoard(request);
        report(value);
      }
      return;
    } finally {
      try {
        if (requestRef.current === request) {
          pending.current = null;
          await refreshMaps(intent).catch(report);
        }
      } finally {
        endSwitch();
      }
    }
  }
  async function newBoard() {
    if (creation === undefined) {
      report(creationError ?? Error("Map panel order storage is unavailable."));
      return;
    }
    report("");
    const request = ++requestRef.current;
    const attempt = nextGeneration();
    pending.current = "new";
    let intent: number | undefined;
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
        intent = attempt;
        await reconcileBoard(request);
        report(value);
      }
      return;
    } finally {
      try {
        if (requestRef.current === request) {
          pending.current = null;
          await refreshMaps(intent).catch(report);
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
