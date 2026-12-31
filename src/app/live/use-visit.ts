import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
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
  shown,
  unavailable = false,
  visit,
}: {
  thread: string;
  board: string;
  visible: boolean;
  rev: number;
  shown: boolean;
  unavailable?: boolean;
  visit?: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [summary, setSummary] = useState<BoardSummary | null>(null);
  const [highlight, setHighlight] = useState<BoardHighlight[] | null>(null);
  const [highlightReady, setHighlightReady] = useState(false);
  const [confirm, setConfirm] = useState<BoardBoundary | null>(null);
  const [shownMarker, setShownMarker] = useState(0);
  const [changedAfter, setChangedAfter] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const summaryRef = useRef<BoardSummary | null>(null);
  const ignoredRevRef = useRef(0);
  summaryRef.current = summary;
  if (summary) ignoredRevRef.current = Math.max(ignoredRevRef.current, rev);
  const mapShown = visible && shown;
  const shownRev = mapShown ? rev : 0;
  const shownMax = useRef(0);
  const shownEventMax = useRef(0);
  const shownAny = useRef(false);
  const mapShownRef = useRef(false);
  mapShownRef.current = mapShown;
  if (mapShown) shownAny.current = true;
  if (shownRev > shownMax.current) shownMax.current = shownRev;
  const revRef = useRef(shownRev);
  revRef.current = shownRev;
  const shownRevRef = useRef(shownRev);
  shownRevRef.current = shownRev;
  const seenRef = useRef({ rev: 0, event: 0 });
  const lastRevRef = useRef(rev);
  const readyRef = useRef(false);
  const pendingWorkspaceEvent = useRef(0);
  const mounted = useRef(true);
  const pendingConfirm = useRef<
    ((boundary: BoardBoundary | null) => void) | null
  >(null);
  const deferredConfirm = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The server visit marker is shared by the map across threads and panels.
  const key = board;
  const highlightBoundary = useRef<{ rev: number; token: number } | null>(null);
  const highlightToken = useRef(0);
  const validationSeq = useRef(0);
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
          ...(visit ? { visit } : {}),
        }),
      ),
    [key, rpc, thread, board, visit],
  );
  const releaseConfirm = useCallback((boundary: BoardBoundary | null) => {
    const resolve = pendingConfirm.current;
    pendingConfirm.current = null;
    resolve?.(boundary);
  }, []);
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
        if (highlightBoundary.current?.token !== token) return false;
        if (ids.size) {
          for (const id of ids) invalidatedRef.current.add(id);
          setChangedAfter(new Set(invalidatedRef.current));
        }
        return true;
      } catch {
        // Until the changes check succeeds the highlight is not applied.
        return false;
      }
    },
    [rpc, thread, board],
  );
  const validateHighlight = useCallback(
    async (fromRev: number, token: number) => {
      const seq = ++validationSeq.current;
      setHighlightReady(false);
      const valid = await collectChangesAfter(fromRev, token);
      if (highlightBoundary.current?.token !== token) return;
      if (seq !== validationSeq.current) return;
      if (valid) setHighlightReady(true);
    },
    [collectChangesAfter],
  );
  const resetHighlight = useCallback(() => {
    clearTimeout(timer.current);
    setHighlight(null);
    setHighlightReady(false);
    highlightBoundary.current = null;
    highlightToken.current++;
    validationSeq.current++;
    invalidatedRef.current = new Set();
    setChangedAfter(new Set());
  }, []);
  const clearHighlight = useCallback(() => {
    resetHighlight();
    setSummaryState(null);
  }, [resetHighlight, setSummaryState]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    readyRef.current = false;
    deferredConfirm.current = false;
    pendingWorkspaceEvent.current = 0;
    shownMax.current = shownRevRef.current;
    shownEventMax.current = 0;
    shownAny.current = mapShownRef.current;
    setConfirm(null);
    if (!visible) {
      releaseConfirm(null);
      return;
    }
    let active = true;
    let cancelVisit: () => void = () => {};
    const cancelled = new Promise<null>((resolve) => {
      cancelVisit = () => resolve(null);
    });
    let disposed: BoardBoundary | null = null;
    const flushDisposed = async () => {
      const boundary = disposed;
      disposed = null;
      if (!boundary) return;
      try {
        await rpc.call("markBoardSeen", {
          thread,
          board,
          rev: boundary.rev,
          event: boundary.event,
          ...(visit ? { visit } : {}),
        });
      } catch {
        // A failed or lost flush must not block the next panel.
      }
    };
    seenRef.current = { rev: 0, event: 0 };
    lastRevRef.current = revRef.current;
    // A visit read and the confirmation of what it displayed form one
    // ordered map operation, so the next panel never reads before it.
    void queued<void>(key, async () => {
      if (!active || !visible || !mounted.current) {
        await flushDisposed();
        return;
      }
      let response: BoardVisit | null;
      try {
        response = await Promise.race([
          rpc.call("visitBoard", {
            thread,
            board,
            ...(visit ? { visit } : {}),
          }),
          cancelled,
        ]);
      } catch {
        await flushDisposed();
        return;
      }
      if (!response || !active || !visible || !mounted.current) {
        await flushDisposed();
        return;
      }
      const result = response;
      const boundaryRev = result.summary ? result.head.rev : shownMax.current;
      const displayed = pendingWorkspaceEvent.current;
      pendingWorkspaceEvent.current = 0;
      const boundary = {
        rev: boundaryRev,
        event: Math.max(
          result.summary ? result.head.event : 0,
          shownEventMax.current,
          displayed,
        ),
      };
      seenRef.current = { ...boundary };
      lastRevRef.current = revRef.current;
      ignoredRevRef.current = result.summary ? result.head.rev : boundaryRev;
      readyRef.current = true;
      setSummaryState(result.summary);
      if (!result.summary && !shownAny.current) {
        // Do not hold the map queue while this panel may still display
        // something; the confirmation waits for an actual display instead.
        deferredConfirm.current = true;
        setConfirm(boundary);
        return;
      }
      const confirmation = await new Promise<BoardBoundary | null>(
        (resolve) => {
          pendingConfirm.current = resolve;
          setConfirm(boundary);
        },
      );
      if (!confirmation) {
        await flushDisposed();
        return;
      }
      try {
        await rpc.call("markBoardSeen", {
          thread,
          board,
          rev: confirmation.rev,
          event: confirmation.event,
          ...(visit ? { visit } : {}),
        });
      } catch {
        // A failed or lost confirmation must not block the next panel.
      }
    });
    return () => {
      active = false;
      readyRef.current = false;
      cancelVisit();
      releaseConfirm(null);
      if (shownAny.current)
        disposed = {
          rev: shownMax.current,
          event: shownEventMax.current,
        };
      if (deferredConfirm.current && disposed) {
        const boundary = disposed;
        disposed = null;
        void queued(key, () =>
          rpc.call("markBoardSeen", {
            thread,
            board,
            rev: boundary.rev,
            event: boundary.event,
            ...(visit ? { visit } : {}),
          }),
        ).catch(() => {});
      }
    };
  }, [
    visible,
    board,
    thread,
    key,
    rpc,
    setSummaryState,
    releaseConfirm,
    visit,
  ]);
  // Confirm only after the shown response has rendered on screen.
  useEffect(() => {
    if (!visible || !confirm) return;
    if (!summaryRef.current && !shownAny.current) {
      // A panel that cannot display the state must release the shared queue
      // without confirming a boundary it never showed.
      if (!unavailable) return;
      setConfirm(null);
      releaseConfirm(null);
      return;
    }
    const boundary = confirm;
    setConfirm(null);
    if (pendingConfirm.current) releaseConfirm(boundary);
    else void markSeen(boundary).catch(() => {});
  }, [
    visible,
    confirm,
    shown,
    shownMarker,
    unavailable,
    releaseConfirm,
    markSeen,
  ]);
  // A visible panel publishes the scene revision it actually rendered.
  useEffect(() => {
    const previous = lastRevRef.current;
    lastRevRef.current = shownRev;
    if (!visible || !readyRef.current || shownRev === previous) return;
    if (summaryRef.current || shownRev <= ignoredRevRef.current) return;
    if (shownRev > seenRef.current.rev) {
      seenRef.current.rev = shownRev;
      void markSeen({
        rev: shownRev,
        event: seenRef.current.event,
      }).catch(() => {});
    }
  }, [shownRev, visible, markSeen]);
  // A workspace response confirms only the event boundary it actually showed.
  const confirmWorkspace = useCallback(
    (event: number) => {
      if (!visible) return;
      if (event > shownEventMax.current) shownEventMax.current = event;
      if (!shownAny.current) {
        shownAny.current = true;
        setShownMarker((value) => value + 1);
      }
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
    const boundary = highlightBoundary.current;
    if (!visible || !boundary) return;
    void validateHighlight(boundary.rev, boundary.token);
  });
  // Revalidate a retained highlight after visibility, reconnect or a new
  // displayed scene revision, since notifications can be missed while away.
  useEffect(() => {
    if (!visible) return;
    const boundary = highlightBoundary.current;
    if (!boundary) return;
    void validateHighlight(boundary.rev, boundary.token);
  }, [visible, connection, shownRev, validateHighlight]);
  const showChanges = useCallback(() => {
    const current = summaryRef.current;
    if (!current) return;
    const token = ++highlightToken.current;
    highlightBoundary.current = { rev: current.to.rev, token };
    invalidatedRef.current = new Set();
    setChangedAfter(new Set());
    setHighlightReady(false);
    setHighlight(current.highlight);
    setSummaryState(null);
    clearTimeout(timer.current);
    timer.current = setTimeout(resetHighlight, 20000);
    void validateHighlight(current.to.rev, token);
  }, [resetHighlight, setSummaryState, validateHighlight]);
  const dismiss = useCallback(() => {
    clearHighlight();
  }, [clearHighlight]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    summary,
    highlight,
    highlightReady,
    changedAfter,
    showChanges,
    dismiss,
    confirmWorkspace,
  };
}
