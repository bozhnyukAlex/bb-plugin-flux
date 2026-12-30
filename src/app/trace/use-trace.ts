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

export function useTrace(
  thread: string,
  board: string,
  report: (error: unknown) => void,
) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [panel] = useState(() => crypto.randomUUID());
  const [owner, setOwner] = useState<Recording>();
  const [sessions, setSessions] = useState<TraceSession[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useRef(0);
  const boardRef = useRef(board);
  boardRef.current = board;
  const starting = useRef<{
    promise: Promise<Recording>;
    board: string;
    cancelled: boolean;
  } | null>(null);
  const refresh = useCallback(async () => {
    if (!board) return;
    const request = ++id.current;
    const requested = board;
    const list = await rpc.call("sessions", { thread, board: requested });
    if (id.current === request && boardRef.current === requested) {
      setSessions(list);
      setError("");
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
  useEffect(() => {
    if (owner && owner.board !== board) setOwner(undefined);
  }, [board, owner]);
  useRealtime("sessions:" + board, () => {
    if (board) void refresh().catch(report);
  });
  const active = sessions.find((s) => s.ended === null);
  const recording = active?.id === owner?.session ? owner : undefined;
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
    let order = 0;
    return (name, data = {}, level = "info", png) => {
      if (enabled.current !== recording) return;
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
  useEffect(() => {
    if (!owner) return;
    const owned = owner;
    const stop = () => {
      void rpc
        .call("stopTrace", {
          thread,
          board: owned.board,
          session: owned.session,
        })
        .catch(report);
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [owner, rpc, report, thread]);
  const stopSession = useCallback(
    async (owned: Recording) => {
      try {
        await rpc.call("stopTrace", {
          thread,
          board: owned.board,
          session: owned.session,
        });
      } catch (error) {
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
  const stopOwn = useCallback(async () => {
    const pending = starting.current;
    if (pending) {
      pending.cancelled = true;
      let started: Recording;
      try {
        started = await pending.promise;
      } catch {
        if (starting.current === pending) starting.current = null;
        return;
      }
      if (starting.current === pending) starting.current = null;
      await stopSession(started);
      setOwner(undefined);
      return;
    }
    if (!owner) return;
    await stopSession(owner);
    setOwner(undefined);
  }, [owner, starting, stopSession]);
  async function control(
    action: "start" | "stop" | "delete",
    session?: string,
  ) {
    if (!board) return;
    setBusy(true);
    setError("");
    try {
      if (action === "start") {
        const requested = board;
        const task = {
          promise: rpc.call("startTrace", {
            thread,
            board: requested,
            panel,
          }),
          board: requested,
          cancelled: false,
        };
        starting.current = task;
        try {
          const started = await task.promise;
          if (starting.current === task) starting.current = null;
          if (task.cancelled) return;
          if (boardRef.current !== requested) {
            // The panel moved to another map while the request was in flight.
            await stopSession(started).catch(() => {});
            return;
          }
          setOwner(started);
        } catch (error) {
          if (starting.current === task) starting.current = null;
          throw error;
        }
      } else if (session)
        await rpc.call(action === "stop" ? "stopTrace" : "deleteTrace", {
          thread,
          board,
          session,
        });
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
    emit,
    control,
    stopOwn,
    refresh: () =>
      refresh().catch(() => setError("Could not load recordings.")),
    busy,
    error,
  };
}
export type Trace = ReturnType<typeof useTrace>;
