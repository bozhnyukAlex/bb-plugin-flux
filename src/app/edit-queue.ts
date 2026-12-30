import type { BoardState, HistoryStep } from "../server/history";
import type { Patch } from "../shared/scene";

// React can render later than the next shortcut, even after the queue drains.
export function createEditQueue() {
  let pending: Promise<BoardState | undefined> | undefined;
  let confirmed: BoardState | undefined;
  return function enqueue<T extends BoardState>(
    visible: BoardState | undefined,
    edit: Patch | HistoryStep["direction"],
    commit: (base: BoardState) => Promise<T | undefined>,
  ) {
    const previous = pending;
    const request = (async () => {
      if (!visible || (previous && !(await previous))) return;
      const base =
        confirmed && confirmed.rev > visible.rev ? confirmed : visible;
      confirmed = undefined;
      const result = await commit(base);
      // History checks its exact base. An ordinary patch always adds one
      // revision, so a gap means another writer intervened. Layout can return
      // an unchanged board, which cannot prove who made the last edit.
      if (
        typeof edit === "string" ||
        (!edit.layout?.length && result?.rev === base.rev + 1)
      )
        confirmed = result;
      return result;
    })().finally(() => {
      if (pending === request) pending = undefined;
    });
    pending = request;
    return request;
  };
}
