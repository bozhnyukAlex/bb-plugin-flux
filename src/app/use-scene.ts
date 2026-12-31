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
  useLayoutEffect,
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
import { createEditQueue } from "./edit-queue";

type CommitResult = BoardState & { prior?: Scene };

type SceneOptions = {
  threadId: string;
  board: string;
  panel: string;
  generation: number;
  visible: boolean;
  visit?: string;
  captureGate?: RefObject<boolean>;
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
  board: boardId,
  panel,
  generation,
  visible,
  visit,
  captureGate,
  svg,
  onSay,
  emit,
  report,
}: SceneOptions) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [scene, setScene] = useState<BoardState>();
  const [readFailed, setReadFailed] = useState(false);
  const [enqueue] = useState(createEditQueue);
  const activeBoard = useRef(boardId);
  activeBoard.current = boardId;
  const activePanel = useRef(panel);
  activePanel.current = panel;
  const activeGeneration = useRef(generation);
  activeGeneration.current = generation;

  const accept = useCallback(
    (next: BoardState, forBoard = activeBoard.current) => {
      if (activeBoard.current !== forBoard) return;
      if (next.boardId !== forBoard) return;
      setScene((old) =>
        old && old.boardId === next.boardId && old.rev > next.rev ? old : next,
      );
    },
    [],
  );
  const read = useCallback(async () => {
    const requested = boardId;
    try {
      const result = await rpc.call("read", {
        thread: threadId,
        board: requested,
        ...(visit ? { visit } : {}),
      });
      if (activeBoard.current === requested) setReadFailed(false);
      accept(result, requested);
      return result;
    } catch (error) {
      if (activeBoard.current === requested) setReadFailed(true);
      throw error;
    }
  }, [accept, rpc, threadId, boardId, visit]);
  useEffect(() => {
    setReadFailed(false);
    setScene((old) => (old && old.boardId !== boardId ? undefined : old));
    if (visible) void read().catch(report);
  }, [read, visible, connection, report, boardId]);
  useRealtime("change:" + boardId, (event) => {
    if (!visible) return;
    const info = event as { rev: number; speak: boolean };
    void read().then((next) => {
      if (
        next.boardId === activeBoard.current &&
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
  const [captureReady, setCaptureReady] = useState(false);
  // The gate is updated by the parent during render before this layout effect.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- read the mutable gate each commit
  useLayoutEffect(() => {
    setCaptureReady(
      !!(captureGate ? captureGate.current : true) && !!scene && !!svg.current,
    );
  });
  const canCapture = visible && shown && captureReady;
  const { data: tickets } = experimental_useRpcQuery({
    contract: captureContract,
    method: "captureQueue",
    input: { thread: threadId, board: boardId, panel, generation },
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
    const forPanel = panel;
    const forGeneration = generation;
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
        if (
          !document.hidden &&
          capturing.current.has(ticket) &&
          activeBoard.current === boardId &&
          activePanel.current === forPanel &&
          activeGeneration.current === forGeneration
        )
          await rpc.call("frame", {
            thread: threadId,
            board: boardId,
            panel: forPanel,
            generation: forGeneration,
            ticket,
            png,
          });
      };
      void capture().catch(report);
    }
  }, [
    canCapture,
    tickets,
    threadId,
    boardId,
    panel,
    generation,
    svg,
    rpc,
    report,
  ]);
  // Keep the original revision of a drag so it cannot overwrite a concurrent change.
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
    return enqueue(scene, edit, (current) => commit(current).catch(recover));
    async function commit(current: BoardState) {
      if (edit === "undo" && !target && !current.canUndo) return current;
      if (edit === "redo" && !current.canRedo) return current;
      report("");
      const started = performance.now();
      const requested = boardId;
      const response: CommitResult =
        typeof edit === "string"
          ? await rpc.call("history", {
              thread: threadId,
              board: requested,
              operation,
              edit: {
                rev: current.rev,
                direction: edit,
                ...(target ? { target } : {}),
              },
            })
          : await rpc.call("patch", {
              thread: threadId,
              board: requested,
              edit,
              actor,
              operation,
            });
      if (activeBoard.current !== requested) return current;
      const { prior, ...next } = response;
      emit?.("acknowledged", {
        operation,
        base: prior?.rev,
        rev: next.rev,
        durationMs: Math.round(performance.now() - started),
      });
      accept(next, requested);
      return response;
    }
    async function recover(e: unknown) {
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
          return current;
        }
      }
      report(e);
      return undefined;
    }
  }

  return {
    scene,
    send,
    connected: connection === "connected",
    readFailed,
  };
}
