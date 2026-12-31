import type { PlaceState, PlaceView } from "../../shared/place";
import type { Scene } from "../../shared/scene";
import type { Camera } from "./geometry";
import type { Level } from "./use-camera";

export function levelPath(level: Level): string[] {
  const path: string[] = [];
  for (
    let current: Level | undefined = level;
    current?.id;
    current = current.back
  )
    path.unshift(current.id);
  return path;
}

function validLevel(scene: Scene, id: string, parent?: string): boolean {
  const node = scene.nodes.find((n) => n.id === id);
  if (!node) return false;
  if (parent === undefined ? node.parent !== undefined : node.parent !== parent)
    return false;
  return scene.nodes.some((n) => n.parent === id);
}

export function levelValid(scene: Scene, level: Level): boolean {
  if (!level.id) return true;
  return validLevel(scene, level.id, level.back?.id);
}

export function restoreLevel(
  scene: Scene,
  saved?: Pick<PlaceState, "path" | "view"> | null,
): { level: Level; fellBack: boolean } {
  const path = saved?.path ?? [];
  const valid: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const parent = i === 0 ? undefined : path[i - 1];
    if (!validLevel(scene, path[i], parent)) break;
    valid.push(path[i]);
  }
  let level: Level = {};
  for (const id of valid) level = { id, back: level };
  const fellBack = valid.length < path.length;
  if (!fellBack && saved?.view) level = { ...level, place: saved.view };
  return { level, fellBack };
}

export function fallbackLevel(scene: Scene, level: Level): Level {
  return restoreLevel(scene, { path: levelPath(level), view: null }).level;
}

export function cameraFromPlace(
  place: PlaceView,
  size: { width: number; height: number },
): Camera {
  return {
    x: size.width / 2 - place.x * place.k,
    y: size.height / 2 - place.y * place.k,
    k: place.k,
  };
}

export function placeFromCamera(
  camera: Camera | null,
  size: { width: number; height: number },
): PlaceView | null {
  if (!camera) return null;
  return {
    x: (size.width / 2 - camera.x) / camera.k,
    y: (size.height / 2 - camera.y) / camera.k,
    k: camera.k,
  };
}
