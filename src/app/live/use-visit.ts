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
  const summaryRef = useRef<BoardSummary | null>(null);
  const ignoredRevRef = useRef(0);
  summaryRef.current = summary;
  if (summary) ignoredRevRef.current = Math.max(ignoredRevRef.current, rev);
  const revRef = useRef(rev);
  revRef.current = rev;
  const seenRef = useRef({ rev: 0, event: 0 });
  const lastRevRef = useRef(rev);
  const readyRef = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const key = thread + "\0" + board;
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
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    readyRef.current = false;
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
        setSummaryState(visit.summary);
        setConfirm(visit.head);
      })
      .catch(() => {});
    return () => {
      active = false;
      readyRef.current = false;
    };
  }, [visible, board, thread, key, rpc, setSummaryState]);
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
  useRealtime("work:" + board, (payload) => {
    if (!visible || !readyRef.current || summaryRef.current) return;
    const event = (payload as { event?: unknown } | null)?.event;
    if (typeof event === "number" && event > seenRef.current.event) {
      seenRef.current.event = event;
      void markSeen({
        rev: seenRef.current.rev,
        event,
      }).catch(() => {});
    }
  });
  const showChanges = useCallback(() => {
    const current = summaryRef.current;
    if (!current) return;
    setHighlight(current.highlight);
    setSummaryState(null);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHighlight(null), 20000);
  }, [setSummaryState]);
  const dismiss = useCallback(() => {
    clearTimeout(timer.current);
    setHighlight(null);
    setSummaryState(null);
  }, [setSummaryState]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { summary, highlight, showChanges, dismiss };
}
