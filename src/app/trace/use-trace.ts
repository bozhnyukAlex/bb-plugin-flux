import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { rpcContract } from "../../server";
import type { Emit, Recording, TraceSession } from "../../shared/trace";

type StartClaim = {
  board: string;
  cancelled: boolean;
  session?: string;
  request?: Promise<Recording>;
  settling?: Promise<Recording | undefined>;
  uncertain?: boolean;
  error?: unknown;
};

export function useTrace(
  thread: string,
  board: string,
  report: (error: unknown) => void,
  panel: string,
  switching?: { current: boolean },
  knownBoards?: readonly string[] | null,
) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [owned, setOwned] = useState<Recording[]>([]);
  const ownedRef = useRef<Recording[]>([]);
  const setOwnedList = useCallback((next: Recording[]) => {
    ownedRef.current = next;
    setOwned(next);
  }, []);
  const addOwned = useCallback(
    (started: Recording) => {
      if (
        ownedRef.current.some(
          (item) =>
            item.session === started.session && item.board === started.board,
        )
      )
        return;
      setOwnedList([...ownedRef.current, started]);
    },
    [setOwnedList],
  );
  const removeOwned = useCallback(
    (session: string) => {
      if (!ownedRef.current.some((item) => item.session === session)) return;
      setOwnedList(ownedRef.current.filter((item) => item.session !== session));
    },
    [setOwnedList],
  );
  const [sessions, setSessions] = useState<TraceSession[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useRef(0);
  const boardRef = useRef(board);
  const knownBoardsRef = useRef(knownBoards);
  knownBoardsRef.current = knownBoards;
  const isDeleted = useCallback((target: string) => {
    const listed = knownBoardsRef.current;
    return listed != null && !listed.includes(target);
  }, []);
  const viewRef = useRef(0);
  if (boardRef.current !== board) {
    boardRef.current = board;
    viewRef.current++;
  }
  const claims = useRef<StartClaim[]>([]);
  const addClaim = useCallback((pending: StartClaim) => {
    claims.current = [...claims.current, pending];
  }, []);
  const removeClaim = useCallback((pending: StartClaim) => {
    claims.current = claims.current.filter((item) => item !== pending);
  }, []);
  useEffect(() => {
    if (!knownBoards) return;
    const present = new Set(knownBoards);
    const keptOwned = ownedRef.current.filter((item) =>
      present.has(item.board),
    );
    if (keptOwned.length !== ownedRef.current.length) setOwnedList(keptOwned);
    const keptClaims = claims.current.filter((pending) =>
      present.has(pending.board),
    );
    if (keptClaims.length !== claims.current.length) {
      for (const pending of claims.current)
        if (!present.has(pending.board)) pending.cancelled = true;
      claims.current = keptClaims;
    }
  }, [knownBoards, setOwnedList]);
  const refresh = useCallback(async () => {
    if (!board) return;
    const request = ++id.current;
    const requested = board;
    try {
      const list = await rpc.call("sessions", { thread, board: requested });
      if (id.current === request && boardRef.current === requested) {
        setSessions(list);
        setError("");
      }
    } catch (error) {
      // A read that raced another panel's thread switch is stale, not a UI error.
      if (id.current !== request || boardRef.current !== requested) return;
      if (error instanceof Error && /Select this map/.test(error.message))
        return;
      throw error;
    }
  }, [board, thread, rpc]);
  useEffect(() => {
    setSessions([]);
    id.current++;
    if (board) void refresh().catch(report);
  }, [refresh, report, board]);
  useEffect(() => {
    // A reconnect keeps the recording owner; only the data is refreshed.
    if (board) void refresh().catch(report);
  }, [connection, refresh, report, board]);
  useRealtime("sessions:" + board, () => {
    if (board) void refresh().catch(report);
  });
  const active = sessions.find((s) => s.ended === null);
  // Ownership survives a thread-map change; panels only emit on the board
  // whose view they currently show and recording belongs to.
  const recording = active
    ? owned.find((item) => item.session === active.id && item.board === board)
    : undefined;
  // A call or an asynchronous PNG encoder can outlive the recording.
  const enabled = useRef<Recording | undefined>(undefined);
  useLayoutEffect(() => {
    enabled.current = recording;
    return () => {
      enabled.current = undefined;
    };
  }, [recording]);
  const emit = useMemo<Emit | undefined>(() => {
    if (!recording) return;
    const view = viewRef.current;
    let order = 0;
    return (name, data = {}, level = "info", png) => {
      if (enabled.current !== recording || viewRef.current !== view) return;
      void rpc
        .call("record", {
          ...recording,
          thread,
          name,
          // BB validates the input before serialization. Strip optional fields absent on this view.
          data: JSON.parse(JSON.stringify(data)),
          at: Date.now(),
          order: ++order,
          level,
          ...(png ? { png } : {}),
        })
        .catch(report);
    };
  }, [recording, rpc, report, thread]);
  const stopSession = useCallback(
    async (owned: Recording) => {
      try {
        await rpc.call("stopTrace", {
          thread,
          board: owned.board,
          session: owned.session,
          panel: owned.panel,
        });
      } catch (error) {
        // An owner panel that already left the map cannot read its unbound
        // Sessions; report the lost stop and keep ownership for a retry.
        if (boardRef.current !== owned.board) {
          report(error);
          throw error;
        }
        // A lost reply is reconciled against the actual server state before the
        // panel is allowed to switch away from this map.
        let sessionsOfBoard: TraceSession[];
        try {
          sessionsOfBoard = await rpc.call("sessions", {
            thread,
            board: owned.board,
          });
        } catch {
          report(error);
          throw error;
        }
        const current = sessionsOfBoard.find((s) => s.id === owned.session);
        if (current && current.ended === null) {
          report(error);
          throw error;
        }
      }
    },
    [rpc, report, thread],
  );
  const settle = useCallback(
    async (pending: StartClaim): Promise<Recording | undefined> => {
      if (pending.session)
        return { board: pending.board, panel, session: pending.session };
      if (pending.settling) return pending.settling;
      const request = pending.request;
      if (!request && !pending.uncertain) return undefined;
      const reconcile = async (): Promise<Recording | undefined> => {
        try {
          const started = await rpc.call("startTraceResult", {
            thread,
            board: pending.board,
            panel,
          });
          if (!started) {
            pending.uncertain = false;
            return undefined;
          }
          pending.session = started.session;
          pending.uncertain = false;
          pending.error = undefined;
          return started;
        } catch (error) {
          pending.uncertain = true;
          pending.error = error;
          return undefined;
        }
      };
      const task = (async () => {
        try {
          if (request) {
            try {
              const started = await request;
              pending.request = undefined;
              pending.session = started.session;
              pending.uncertain = false;
              pending.error = undefined;
              return started;
            } catch (error) {
              pending.request = undefined;
              pending.error = error;
            }
          }
          return await reconcile();
        } finally {
          pending.settling = undefined;
        }
      })();
      pending.settling = task;
      return task;
    },
    [panel, rpc, thread],
  );
  const stopOwn = useCallback(async () => {
    let failed: unknown;
    for (const pending of [...claims.current]) {
      if (isDeleted(pending.board)) {
        pending.cancelled = true;
        removeClaim(pending);
        continue;
      }
      pending.cancelled = true;
      const started = await settle(pending);
      if (isDeleted(pending.board)) {
        removeClaim(pending);
        continue;
      }
      if (started) addOwned(started);
      if (pending.uncertain) {
        failed ??= pending.error ?? Error("Recording update failed.");
        continue;
      }
      removeClaim(pending);
    }
    for (const item of [...ownedRef.current]) {
      if (isDeleted(item.board)) {
        removeOwned(item.session);
        continue;
      }
      try {
        // Keep ownership until the server confirms this recording ended.
        await stopSession(item);
        removeOwned(item.session);
      } catch (error) {
        if (isDeleted(item.board)) {
          removeOwned(item.session);
          continue;
        }
        failed ??= error;
      }
    }
    if (failed) throw failed;
  }, [addOwned, isDeleted, removeClaim, removeOwned, settle, stopSession]);
  useEffect(() => {
    const stop = () => {
      for (const item of ownedRef.current)
        void rpc
          .call("stopTrace", {
            thread,
            board: item.board,
            session: item.session,
            panel: item.panel,
          })
          .catch(report);
      for (const pending of [...claims.current]) {
        pending.cancelled = true;
        void settle(pending)
          .then((started) => {
            if (pending.uncertain) return null;
            removeClaim(pending);
            if (!started) return null;
            return rpc.call("stopTrace", {
              thread,
              board: started.board,
              session: started.session,
              panel,
            });
          })
          .catch(report);
      }
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [panel, removeClaim, report, rpc, settle, thread]);
  async function control(
    action: "start" | "stop" | "delete",
    session?: string,
  ) {
    if (!board) return;
    if (action === "start" && switching?.current) {
      setError("Map is switching.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (action === "start") {
        const requested = board;
        const pending: StartClaim = {
          board: requested,
          cancelled: false,
          request: rpc.call("startTrace", {
            thread,
            board: requested,
            panel,
          }),
        };
        addClaim(pending);
        const started = await settle(pending);
        if (isDeleted(requested)) {
          pending.cancelled = true;
          removeClaim(pending);
          return;
        }
        if (!started) {
          if (!pending.uncertain) removeClaim(pending);
          throw pending.error ?? Error("Recording update failed.");
        }
        pending.session = started.session;
        if (pending.cancelled) return;
        if (boardRef.current !== requested) {
          // The panel moved to another map while the request was in flight.
          try {
            await stopSession(started);
            removeClaim(pending);
          } catch {
            // Keep ownership so a later switch retries stopping A.
            addOwned(started);
            removeClaim(pending);
          }
          return;
        }
        addOwned(started);
        removeClaim(pending);
      } else if (session) {
        const owner = ownedRef.current.find((item) => item.session === session);
        await rpc.call(action === "stop" ? "stopTrace" : "deleteTrace", {
          thread,
          board: action === "stop" && owner ? owner.board : board,
          session,
          ...(action === "stop" && owner ? { panel: owner.panel } : {}),
        });
        claims.current = claims.current.filter(
          (pending) => pending.session !== session,
        );
        removeOwned(session);
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Recording update failed.");
    } finally {
      setBusy(false);
    }
  }
  return {
    thread,
    board,
    sessions,
    active,
    recording,
    owned,
    emit,
    control,
    stopOwn,
    refresh: () =>
      refresh().catch(() => setError("Could not load recordings.")),
    busy,
    switching: switching?.current === true,
    error,
  };
}
export type Trace = ReturnType<typeof useTrace>;
