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

export function useTrace(board: string, report: (error: unknown) => void) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [panel] = useState(() => crypto.randomUUID());
  const [owner, setOwner] = useState<Recording>();
  const [sessions, setSessions] = useState<TraceSession[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++id.current;
    const list = await rpc.call("sessions", board);
    if (id.current === request) {
      setSessions(list);
      setError("");
    }
  }, [board, rpc]);
  useEffect(() => {
    void refresh().catch(report);
  }, [refresh, report, connection]);
  useRealtime("sessions:" + board, () => {
    void refresh().catch(report);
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
  }, [recording, rpc, report]);
  useEffect(() => {
    if (!owner) return;
    const stop = () => {
      void rpc
        .call("stopTrace", { board, session: owner.session })
        .catch(report);
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [owner, board, rpc, report]);
  async function control(
    action: "start" | "stop" | "delete",
    session?: string,
  ) {
    setBusy(true);
    setError("");
    try {
      if (action === "start")
        setOwner(await rpc.call("startTrace", { board, panel }));
      else if (session)
        await rpc.call(action === "stop" ? "stopTrace" : "deleteTrace", {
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
    board,
    sessions,
    active,
    recording,
    emit,
    control,
    refresh: () =>
      refresh().catch(() => setError("Could not load recordings.")),
    busy,
    error,
  };
}
export type Trace = ReturnType<typeof useTrace>;
