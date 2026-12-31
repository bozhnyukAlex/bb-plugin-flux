import type { PlaceState } from "../../shared/place";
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

export function levelValid(scene: Scene, level: Level): boolean {
  if (!level.id) return true;
  return validLevel(scene, level.id, level.back?.id);
}

function validLevel(scene: Scene, id: string, parent?: string): boolean {
  const node = scene.nodes.find((n) => n.id === id);
  if (!node) return false;
  if (parent === undefined ? node.parent !== undefined : node.parent !== parent)
    return false;
  return scene.nodes.some((n) => n.parent === id);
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
  if (!fellBack && saved) level = { ...level, view: saved.view ?? null };
  return { level, fellBack };
}

export function fallbackLevel(scene: Scene, level: Level): Level {
  return restoreLevel(scene, { path: levelPath(level), view: null }).level;
}

export function placeCamera(value: Camera | null): Camera | null {
  return value ? { x: value.x, y: value.y, k: value.k } : null;
}
