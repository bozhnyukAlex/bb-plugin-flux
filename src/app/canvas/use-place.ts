import type { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";

import type { rpcContract } from "../../server";
import type { PlaceState, PlaceView } from "../../shared/place";
import type { Scene } from "../../shared/scene";
import { fallbackLevel, levelPath, levelValid, restoreLevel } from "./place";
import type { Level } from "./use-camera";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export function useBoardPlace({
  thread,
  board,
  scene,
  rpc,
  report,
  visit,
}: {
  thread: string;
  board: string;
  scene?: Scene;
  rpc: Rpc;
  report: (error: unknown) => void;
  visit?: string;
}) {
  const [level, setLevelState] = useState<Level>({});
  const levelRef = useRef(level);
  levelRef.current = level;
  const [placeReady, setPlaceReady] = useState(false);
  const [savedPlace, setSavedPlace] = useState<PlaceState | null>();
  const [ready, setReady] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const restored = useRef(false);
  const blockedRef = useRef(false);
  const placeClock = useRef(0);
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const setLevel = useCallback((next: Level) => {
    levelRef.current = next;
    setLevelState(next);
  }, []);
  const recordPlace = useCallback(
    (to: Level, view: PlaceView | null) => {
      if (!restored.current || blockedRef.current) return;
      const at = Math.max(Date.now(), placeClock.current + 1);
      placeClock.current = at;
      void rpc
        .call("savePlace", {
          thread,
          board,
          place: {
            path: levelPath(to),
            view: view ? { x: view.x, y: view.y, k: view.k } : null,
            at,
          },
        })
        .catch(report);
    },
    [board, report, rpc, thread],
  );
  useEffect(() => {
    let active = true;
    restored.current = false;
    blockedRef.current = false;
    placeClock.current = 0;
    setPlaceReady(false);
    setReady(false);
    setBlocked(false);
    setSavedPlace(undefined);
    setLevel({});
    const opening = visitRef.current;
    void rpc
      .call("place", {
        thread,
        board,
        ...(opening ? { visit: opening } : {}),
      })
      .then(
        (saved) => {
          if (!active) return;
          if (saved)
            placeClock.current = Math.max(placeClock.current, saved.at);
          setSavedPlace(saved);
          setPlaceReady(true);
        },
        (failure) => {
          if (!active) return;
          blockedRef.current = true;
          setBlocked(true);
          setPlaceReady(true);
          report(failure);
        },
      );
    return () => {
      active = false;
    };
  }, [board, report, rpc, setLevel, thread]);
  useEffect(() => {
    if (!scene || !placeReady || restored.current || blockedRef.current) return;
    restored.current = true;
    if (!savedPlace) {
      setReady(true);
      return;
    }
    const result = restoreLevel(scene, savedPlace);
    setLevel(result.level);
    setReady(true);
    if (result.fellBack)
      report(
        "The saved level was removed. Returned to the nearest available level.",
      );
  }, [placeReady, report, savedPlace, scene, setLevel]);
  useEffect(() => {
    if (!scene || !ready || blockedRef.current) return;
    if (levelValid(scene, level)) return;
    // Fallback is local to this panel and never overwrites another panel's place.
    setLevel(fallbackLevel(scene, level));
    report(
      "The open level was removed. Returned to the nearest available level.",
    );
  }, [level, ready, report, scene, setLevel]);
  return {
    level,
    levelRef,
    ready,
    blocked,
    setLevel,
    recordPlace,
  };
}
