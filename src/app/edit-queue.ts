import type { BoardState, HistoryStep } from "../server/history";
import type { Patch } from "../shared/scene";

// Only consecutive Undo/Redo shortcuts can run ahead of the rendered scene.
// A rebased patch can include someone else's edit without adding an undo step.
export function createEditQueue() {
  let pending: Promise<BoardState | undefined> | undefined;
  let shortcut: BoardState | undefined;
  return function enqueue<T extends BoardState>(
    visible: BoardState | undefined,
    edit: Patch | HistoryStep["direction"],
    target: number | undefined,
    commit: (base: BoardState) => Promise<T | undefined>,
  ) {
    const previous = pending;
    const request = (async () => {
      if (!visible || (previous && !(await previous))) return;
      const step = typeof edit === "string" && target === undefined;
      const base =
        step && shortcut && shortcut.rev > visible.rev ? shortcut : visible;
      shortcut = undefined;
      const result = await commit(base);
      if (step) shortcut = result;
      return result;
    })().finally(() => {
      if (pending === request) pending = undefined;
    });
    pending = request;
    return request;
  };
}
