import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { BoardSummary } from "../../shared/boards";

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
  const [highlight, setHighlight] = useState<string[] | null>(null);
  const summaryRef = useRef<BoardSummary | null>(null);
  summaryRef.current = summary;
  const revRef = useRef(rev);
  revRef.current = rev;
  const seenRef = useRef(0);
  const seenEventRef = useRef(0);
  const lastRevRef = useRef(rev);
  const everSummaryRef = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setSummaryState = useCallback((next: BoardSummary | null) => {
    summaryRef.current = next;
    setSummary(next);
  }, []);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    rpc
      .call("visitBoard", { thread, board })
      .then((visit) => {
        if (!active) return;
        seenRef.current = visit.head.rev;
        seenEventRef.current = visit.head.event;
        lastRevRef.current = visit.head.rev;
        everSummaryRef.current = !!visit.summary;
        setSummaryState(visit.summary);
      })
      .catch(() => {});
    return () => {
      active = false;
      const seen = everSummaryRef.current
        ? seenRef.current
        : Math.max(seenRef.current, lastRevRef.current);
      void rpc
        .call("markBoardSeen", {
          thread,
          board,
          rev: seen,
          event: seenEventRef.current,
        })
        .catch(() => {});
    };
  }, [visible, board, thread, rpc, setSummaryState]);
  useEffect(() => {
    const previous = lastRevRef.current;
    lastRevRef.current = rev;
    if (!visible || summaryRef.current || rev === previous) return;
    if (rev > seenRef.current) seenRef.current = rev;
  }, [rev, visible]);
  useRealtime("work:" + board, (payload) => {
    if (!visible || summaryRef.current) return;
    const event = (payload as { event?: unknown } | null)?.event;
    if (typeof event === "number" && event > seenEventRef.current)
      seenEventRef.current = event;
  });
  const showChanges = useCallback(() => {
    const current = summaryRef.current;
    if (!current) return;
    setHighlight(current.ids);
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
