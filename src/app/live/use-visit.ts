import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type {
  BoardBoundary,
  BoardHighlight,
  BoardSummary,
  BoardVisit,
} from "../../shared/boards";

const queues = new Map<string, Promise<void>>();

function queued<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export function useBoardVisit({
  thread,
  board,
  visible,
  rev,
}: {
  thread: string;
  board: string;
  visible: boolean;
  rev: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [summary, setSummary] = useState<BoardSummary | null>(null);
  const [highlight, setHighlight] = useState<BoardHighlight[] | null>(null);
  const [confirm, setConfirm] = useState<BoardBoundary | null>(null);
  const [changedAfter, setChangedAfter] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const summaryRef = useRef<BoardSummary | null>(null);
  const ignoredRevRef = useRef(0);
  summaryRef.current = summary;
  if (summary) ignoredRevRef.current = Math.max(ignoredRevRef.current, rev);
  const revRef = useRef(rev);
  revRef.current = rev;
  const seenRef = useRef({ rev: 0, event: 0 });
  const lastRevRef = useRef(rev);
  const readyRef = useRef(false);
  const pendingWorkspaceEvent = useRef(0);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The server visit marker is shared by the map across threads and panels.
  const key = board;
  const boundaryRef = useRef<{ rev: number; token: number } | null>(null);
  const boundaryToken = useRef(0);
  const invalidatedRef = useRef<Set<string>>(new Set());
  const setSummaryState = useCallback((next: BoardSummary | null) => {
    summaryRef.current = next;
    setSummary(next);
  }, []);
  const markSeen = useCallback(
    (boundary: BoardBoundary) =>
      queued(key, () =>
        rpc.call("markBoardSeen", {
          thread,
          board,
          rev: boundary.rev,
          event: boundary.event,
        }),
      ),
    [key, rpc, thread, board],
  );
  const collectChangesAfter = useCallback(
    async (fromRev: number, token: number) => {
      try {
        const ids = new Set<string>();
        let before: number | undefined;
        for (;;) {
          const rows = await rpc.call("changes", {
            thread,
            board,
            ...(before === undefined ? {} : { before }),
          });
          let done = false;
          for (const row of rows) {
            if (row.rev <= fromRev) {
              done = true;
              break;
            }
            for (const id of row.ids) ids.add(id);
          }
          if (done || rows.length < 50) break;
          const lowest = rows.at(-1)?.rev;
          if (lowest === undefined || lowest <= fromRev) break;
          before = lowest;
        }
        if (boundaryRef.current?.token !== token) return;
        if (ids.size) {
          for (const id of ids) invalidatedRef.current.add(id);
          setChangedAfter(new Set(invalidatedRef.current));
        }
      } catch {
        // Keep the previous invalidation set; later changes are checked again.
      }
    },
    [rpc, thread, board],
  );
  const armBoundary = useCallback(
    (fromRev: number) => {
      const token = ++boundaryToken.current;
      boundaryRef.current = { rev: fromRev, token };
      invalidatedRef.current = new Set();
      setChangedAfter(new Set());
      void collectChangesAfter(fromRev, token);
    },
    [collectChangesAfter],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    readyRef.current = false;
    pendingWorkspaceEvent.current = 0;
    boundaryRef.current = null;
    boundaryToken.current++;
    invalidatedRef.current = new Set();
    setChangedAfter(new Set());
    if (!visible) {
      setConfirm(null);
      return;
    }
    let active = true;
    seenRef.current = { rev: 0, event: 0 };
    lastRevRef.current = revRef.current;
    queued<BoardVisit>(key, () => rpc.call("visitBoard", { thread, board }))
      .then((visit) => {
        if (!active || !visible || !mounted.current) return;
        seenRef.current = { ...visit.head };
        lastRevRef.current = revRef.current;
        ignoredRevRef.current = visit.head.rev;
        readyRef.current = true;
        const displayed = pendingWorkspaceEvent.current;
        pendingWorkspaceEvent.current = 0;
        setSummaryState(visit.summary);
        if (visit.summary) armBoundary(visit.summary.to.rev);
        setConfirm(visit.head);
        if (displayed > seenRef.current.event) {
          seenRef.current.event = displayed;
          void markSeen({ rev: seenRef.current.rev, event: displayed }).catch(
            () => {},
          );
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      readyRef.current = false;
    };
  }, [
    visible,
    board,
    thread,
    key,
    rpc,
    setSummaryState,
    armBoundary,
    markSeen,
  ]);
  // Confirm only after the shown response has rendered.
  useEffect(() => {
    if (!visible || !confirm) return;
    const boundary = confirm;
    setConfirm(null);
    void markSeen(boundary).catch(() => {});
  }, [visible, confirm, markSeen]);
  // A visible panel publishes the scene revision it actually rendered.
  useEffect(() => {
    const previous = lastRevRef.current;
    lastRevRef.current = rev;
    if (!visible || !readyRef.current || rev === previous) return;
    if (summaryRef.current || rev <= ignoredRevRef.current) return;
    if (rev > seenRef.current.rev) {
      seenRef.current.rev = rev;
      void markSeen({ rev, event: seenRef.current.event }).catch(() => {});
    }
  }, [rev, visible, markSeen]);
  // A workspace response confirms only the event boundary it actually showed.
  const confirmWorkspace = useCallback(
    (event: number) => {
      if (!visible) return;
      if (!readyRef.current) {
        pendingWorkspaceEvent.current = Math.max(
          pendingWorkspaceEvent.current,
          event,
        );
        return;
      }
      if (event <= seenRef.current.event) return;
      seenRef.current.event = event;
      void markSeen({
        rev: seenRef.current.rev,
        event,
      }).catch(() => {});
    },
    [visible, markSeen],
  );
  // Realtime notifications only wake the workspace; they never confirm events.
  useRealtime("change:" + board, () => {
    const boundary = boundaryRef.current;
    if (!visible || !boundary) return;
    void collectChangesAfter(boundary.rev, boundary.token);
  });
  const showChanges = useCallback(() => {
    const current = summaryRef.current;
    if (!current) return;
    setHighlight(current.highlight);
    setSummaryState(null);
    const boundary = boundaryRef.current;
    if (boundary) void collectChangesAfter(boundary.rev, boundary.token);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setHighlight(null);
      boundaryRef.current = null;
      invalidatedRef.current = new Set();
      setChangedAfter(new Set());
    }, 20000);
  }, [setSummaryState, collectChangesAfter]);
  const dismiss = useCallback(() => {
    clearTimeout(timer.current);
    setHighlight(null);
    setSummaryState(null);
    boundaryRef.current = null;
    boundaryToken.current++;
    invalidatedRef.current = new Set();
    setChangedAfter(new Set());
  }, [setSummaryState]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    summary,
    highlight,
    changedAfter,
    showChanges,
    dismiss,
    confirmWorkspace,
  };
}
