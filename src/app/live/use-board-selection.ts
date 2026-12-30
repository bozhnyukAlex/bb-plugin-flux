import type { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { BoardInfo } from "../../shared/boards";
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
  const requestRef = useRef(0);
  const [board, setBoard] = useState<string | null>();
  const boardRef = useRef<string | null | undefined>(board);
  boardRef.current = board;
  const pending = useRef<string | null>(null);
  const [maps, setMaps] = useState<BoardInfo[]>([]);
  const alive = useRef(true);
  const syncGeneration = useCallback((value: number | undefined) => {
    if (typeof value === "number" && value > generationRef.current) {
      generationRef.current = value;
      setGeneration(value);
    }
  }, []);
  const refreshMaps = useCallback(async () => {
    const list = await rpc.call("boards", threadId);
    const stored = list.find((item) => item.selected)?.generation;
    if (stored !== undefined) syncGeneration(stored);
    if (alive.current) setMaps(list);
    return list;
  }, [rpc, threadId, syncGeneration]);
  useEffect(() => {
    alive.current = true;
    let current = true;
    Promise.all([rpc.call("boardFor", threadId), refreshMaps()]).then(
      ([selected]) => {
        if (current) setBoard(selected);
      },
      (value) => {
        if (current) report(value);
      },
    );
    return () => {
      current = false;
      alive.current = false;
    };
  }, [rpc, threadId, refreshMaps, report]);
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
    try {
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        open: () =>
          rpc.call("openBoard", {
            thread: threadId,
            board: next,
            generation: attempt,
          }),
        apply: (selected) => {
          if (requestRef.current !== request) return;
          syncGeneration(selected.generation);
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
      if (requestRef.current === request) {
        pending.current = null;
        await refreshMaps().catch(report);
      }
    }
  }
  async function newBoard() {
    report("");
    const request = ++requestRef.current;
    const attempt = nextGeneration();
    pending.current = "new";
    try {
      await switchPanelBoard({
        stopOwn: () => stopOwnRef.current(),
        open: () =>
          rpc.call("createBoard", {
            thread: threadId,
            generation: attempt,
          }),
        apply: (created) => {
          if (requestRef.current !== request) return;
          syncGeneration(created.generation);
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
      if (requestRef.current === request) {
        pending.current = null;
        await refreshMaps().catch(report);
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
    refreshMaps,
    switchBoard,
    newBoard,
    renameBoard,
  };
}
