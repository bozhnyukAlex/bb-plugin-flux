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
  error?: unknown;
};

export function useTrace(
  thread: string,
  board: string,
  report: (error: unknown) => void,
  panel: string,
  switching?: { current: boolean },
) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [owner, setOwner] = useState<Recording>();
  const [sessions, setSessions] = useState<TraceSession[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useRef(0);
  const boardRef = useRef(board);
  boardRef.current = board;
  const claim = useRef<StartClaim | null>(null);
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
  const recording =
    active?.id === owner?.session && owner?.board === board ? owner : undefined;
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
  const ownerRef = useRef<Recording | undefined>(owner);
  ownerRef.current = owner;
  useEffect(() => {
    const stop = () => {
      const owned = ownerRef.current;
      if (!owned) return;
      void rpc
        .call("stopTrace", {
          thread,
          board: owned.board,
          session: owned.session,
          panel: owned.panel,
        })
        .catch(report);
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [rpc, report, thread]);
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
      if (!request) return undefined;
      const task = (async () => {
        try {
          const started = await request;
          pending.request = undefined;
          pending.session = started.session;
          pending.error = undefined;
          return started;
        } catch (error) {
          pending.request = undefined;
          pending.error = error;
          // An unbound panel cannot read the old map's Sessions to recover.
          if (boardRef.current !== pending.board) return undefined;
          // An accepted start may lose its reply; check the board before
          // allowing a switch away from it.
          const list = await rpc.call("sessions", {
            thread,
            board: pending.board,
          });
          const active = list.find(
            (session) => session.ended === null && session.panel === panel,
          );
          if (!active) return undefined;
          pending.session = active.id;
          pending.error = undefined;
          return { board: pending.board, panel, session: active.id };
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
    const pending = claim.current;
    if (!pending) {
      if (!owner) return;
      await stopSession(owner);
      setOwner(undefined);
      return;
    }
    pending.cancelled = true;
    const started = await settle(pending);
    if (!started) {
      if (claim.current === pending) claim.current = null;
      return;
    }
    setOwner((current) =>
      current?.board === started.board && current.session === started.session
        ? current
        : started,
    );
    // Keep ownership until the server confirms this recording ended.
    await stopSession(started);
    if (claim.current === pending) claim.current = null;
    setOwner((current) =>
      current?.board === started.board && current.session === started.session
        ? undefined
        : current,
    );
  }, [owner, settle, stopSession]);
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
        claim.current = pending;
        const started = await settle(pending);
        if (!started) {
          if (claim.current === pending) claim.current = null;
          throw pending.error ?? Error("Recording update failed.");
        }
        pending.session = started.session;
        if (pending.cancelled) return;
        if (boardRef.current !== requested) {
          // The panel moved to another map while the request was in flight.
          try {
            await stopSession(started);
            if (claim.current === pending) claim.current = null;
          } catch {
            // Keep the claim so a later switch retries stopping A.
          }
          return;
        }
        setOwner(started);
      } else if (session) {
        await rpc.call(action === "stop" ? "stopTrace" : "deleteTrace", {
          thread,
          board,
          session,
        });
        if (claim.current?.session === session) claim.current = null;
        setOwner((current) =>
          current?.session === session ? undefined : current,
        );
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
