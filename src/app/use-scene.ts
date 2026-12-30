import {
  experimental_useRpcQuery,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { rpcContract } from "../server";
import type { BoardState, HistoryStep } from "../server/history";
import { captureContract } from "../shared/capture";
import {
  apply,
  type Patch,
  type Scene,
  scene as sceneSchema,
} from "../shared/scene";
import type { Emit } from "../shared/trace";
import { renderFrame } from "./canvas/snapshot";

type CommitResult = BoardState & { prior?: Scene };

type SceneOptions = {
  threadId: string;
  visible: boolean;
  svg: RefObject<SVGSVGElement | null>;
  onSay?: (text: string) => void;
  emit?: Emit;
  report: (error: unknown) => void;
};

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

function pageVisible() {
  return !document.hidden;
}

export function useScene({
  threadId,
  visible,
  svg,
  onSay,
  emit,
  report,
}: SceneOptions) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [scene, setScene] = useState<BoardState>();
  const pending = useRef<Promise<BoardState | undefined> | null>(null);
  const lastCommit = useRef<BoardState | undefined>(undefined);

  const accept = useCallback(
    (next: BoardState) =>
      setScene((old) => (old && old.rev > next.rev ? old : next)),
    [],
  );
  const read = useCallback(async () => {
    const result = await rpc.call("read", threadId);
    accept(result);
    return result;
  }, [accept, rpc, threadId]);
  useEffect(() => {
    if (visible) void read().catch(report);
  }, [read, visible, connection, report]);
  useRealtime("change:" + threadId, (event) => {
    if (!visible) return;
    const info = event as { rev: number; speak: boolean };
    void read().then((next) => {
      if (
        onSay &&
        !document.hidden &&
        info.speak &&
        info.rev === next.rev &&
        next.say
      )
        onSay(next.say);
    }, report);
  });
  const shown = useSyncExternalStore(subscribeVisibility, pageVisible);
  const canCapture = visible && shown && !!scene;
  const { data: tickets } = experimental_useRpcQuery({
    contract: captureContract,
    method: "captureQueue",
    input: threadId,
    enabled: canCapture,
  });
  // Query refreshes can repeat tickets while a previous PNG is in flight.
  const capturing = useRef(new Set<string>());
  useEffect(() => {
    if (!canCapture || !tickets) {
      capturing.current.clear();
      return;
    }
    const previous = capturing.current;
    capturing.current = new Set(tickets);
    for (const ticket of tickets) {
      if (previous.has(ticket)) continue;
      const capture = async () => {
        let png: string | null = null;
        try {
          if (!svg.current) throw Error("Map unavailable.");
          png = await renderFrame(svg.current);
        } catch (error) {
          report(error);
        }
        if (!document.hidden && capturing.current.has(ticket))
          await rpc.call("frame", { threadId, ticket, png });
      };
      void capture().catch(report);
    }
  }, [canCapture, tickets, threadId, svg, rpc, report]);
  // Chain rapid shortcuts to the result of our previous edit. Keep the
  // original revision of a drag so it cannot overwrite a concurrent change.
  function send(
    edit: Patch | HistoryStep["direction"],
    actor: "voice" | "user" = "user",
    target?: number,
    commandId?: string,
  ): Promise<CommitResult | undefined> {
    const operation = crypto.randomUUID();
    emit?.("edit", {
      id: commandId,
      operation,
      action: typeof edit === "string" ? edit : edit.move ? "move" : "patch",
      actor,
      revision: target,
      ...(typeof edit === "string"
        ? {}
        : {
            target: [
              ...(edit.nodes ?? []),
              ...(edit.links ?? []),
              ...(edit.move ?? []),
              ...(edit.addAnnotations ?? []),
            ]
              .map((item) => item.id)
              .concat(edit.drop ?? [], edit.removeAnnotations ?? [])
              .join(", "),
          }),
      base: typeof edit === "string" ? scene?.rev : edit.rev,
    });
    const previous = pending.current;
    const request = (async () => {
      let current = previous ? await previous : scene;
      if (!current) return;
      // The queue can drain before React renders the acknowledgement. Only
      // advance a shortcut past the visible revision for our own writes.
      if (
        typeof edit === "string" &&
        !target &&
        lastCommit.current &&
        lastCommit.current.rev > current.rev
      )
        current = lastCommit.current;
      if (edit === "undo" && !target && !current.canUndo) return current;
      if (edit === "redo" && !current.canRedo) return current;
      report("");
      const started = performance.now();
      const response: CommitResult =
        typeof edit === "string"
          ? await rpc.call("history", {
              threadId,
              operation,
              edit: {
                rev: current.rev,
                direction: edit,
                ...(target ? { target } : {}),
              },
            })
          : await rpc.call("patch", { threadId, edit, actor, operation });
      const { prior, ...next } = response;
      emit?.("acknowledged", {
        operation,
        base: prior?.rev,
        rev: next.rev,
        durationMs: Math.round(performance.now() - started),
      });
      lastCommit.current = next;
      accept(next);
      return response;
    })()
      .catch(async (e) => {
        emit?.("unconfirmed", { operation }, "warning");
        const current = await read().catch(report);
        emit?.("reread", { operation, rev: current?.rev });
        // Confirm a lost reply only if the entire requested change is visible.
        if (
          typeof edit !== "string" &&
          scene &&
          current &&
          current.rev === edit.rev + 1 &&
          scene.rev === edit.rev
        ) {
          const expected = apply(scene, edit);
          if (
            JSON.stringify(expected) ===
            JSON.stringify(sceneSchema.strip().parse(current))
          ) {
            emit?.("verified", { operation, rev: current.rev });
            lastCommit.current = current;
            return current;
          }
        }
        report(e);
        return undefined;
      })
      .finally(() => {
        if (pending.current === request) pending.current = null;
      });
    pending.current = request;
    return request;
  }

  return { scene, send, connected: connection === "connected" };
}
