import type { BoardSwitchGuard, BoardSwitchResult } from "../../shared/boards";
import {
  allowsImages,
  type CanvasRequest,
  type Choice,
  type FromCanvas,
} from "../../shared/conversation";
import type { Positions } from "../../shared/layout/plan";
import type { reviewEdit } from "../../shared/layout/review";
import type { GraphEdit } from "../../shared/scene";
import type { Emit } from "../../shared/trace";
import { memorySource, type Rights, type Workspace } from "../../shared/work";

type WorkCommand = Extract<
  CanvasRequest["command"],
  { action: "memory" | "tasks" }
>;
type Result = {
  info?: object;
  image?: () => Promise<string>;
  layout?: () => ReturnType<typeof reviewEdit>;
  review?: () => string[];
  commit?: boolean;
  navigate?: boolean;
};
type View = {
  key: string;
  context: { selected?: string | null; [key: string]: unknown };
  title?: (id: string) => string | undefined;
  details: () => object;
  place?: (edit: GraphEdit) => Promise<Positions> | undefined;
  run: (
    command: Exclude<CanvasRequest["command"], WorkCommand>,
    positions: Positions | undefined,
    id: string,
  ) => Result | Promise<Result>;
  pause: () => void;
  progress: (audible: boolean) => void;
  cancelCamera: () => void;
};

type Pointer = { pointing: string; pointedPart?: number };

// One instance per socket. Navigation replaces the mounted map, not the call.
export class CanvasChannel {
  private view?: View;
  private version = 0;
  private commits = new Map<string, (committed: boolean) => void>();
  private context = "";
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private loud = 0;
  private quiet = 0;
  private speaking = false;
  private seen = new Set<string>();
  private pointing?: Pointer;
  private referenced?: Pointer;
  private switchWait?: {
    target: string;
    source: string;
    resolve: (context: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  };

  constructor(
    private send: (frame: FromCanvas) => void,
    private access: Choice["access"],
    private requestCommit: (id: string) => void,
    private work?: {
      rights: Rights;
      execute: (command: WorkCommand, boardId: string) => Promise<object>;
    },
    private emit?: Emit,
    private mapSwitch?: (
      board: string,
      guard: BoardSwitchGuard,
    ) => Promise<BoardSwitchResult>,
  ) {}

  private workspace?: Workspace;
  private workspaceBoard?: string;
  private excerpts = new Map<string, Map<number, string>>();
  setWorkspace(data: Workspace, board?: string) {
    if (!this.work || this.closed) return;
    const current = this.view?.context.boardId;
    const target = board ?? (typeof current === "string" ? current : undefined);
    if (board !== undefined && typeof current === "string" && board !== current)
      return;
    this.workspace = data;
    this.workspaceBoard = target;
    this.publish(false);
  }

  private workSummary() {
    if (!this.workspace) return;
    const board = this.view?.context.boardId;
    if (
      typeof board === "string" &&
      this.workspaceBoard !== undefined &&
      this.workspaceBoard !== board
    )
      return;
    if (typeof board === "string" && this.workspaceBoard === undefined) return;
    const { tasks, materials } = this.workspace;
    const selected = this.view?.context.selected,
      pointing = this.referenced?.pointing;
    const related = ({ targets }: { targets: string[] }) =>
      targets.some((id) => id === selected || id === pointing);
    return {
      tasks: {
        total: tasks.length,
        active: tasks
          .filter(
            (t) => t.run && ["running", "queued"].includes(t.outcome ?? ""),
          )
          .map(({ title, targets, materialId }) => ({
            title,
            targets,
            materialId,
          })),
        related: tasks.filter(related).length,
        needsInput: tasks.filter((t) => t.status === "needs input").length,
        complete: tasks.filter((t) => t.outcome === "complete").length,
      },
      memory: {
        count: materials.length,
        related: materials.filter(related).length,
        latest: materials[0]?.id,
      },
    };
  }
  canQuote(source: string, quote: string) {
    const pages = this.excerpts.get(source);
    if (!pages) return false;
    // A quote can cross adjacent pages, but never a gap in the text read.
    let text = "",
      end = 0;
    for (const [offset, body] of [...pages].sort(([a], [b]) => a - b)) {
      if (offset > end) {
        if (text.includes(quote)) return true;
        text = "";
      }
      text += body.slice(Math.max(0, end - offset));
      end = Math.max(end, offset + body.length);
    }
    return text.includes(quote);
  }
  get images() {
    return allowsImages(this.access);
  }

  bind(view: View) {
    if (this.closed) return;
    const moved = this.view?.key !== view.key;
    const previousBoard = this.view?.context.boardId;
    const nextBoard = view.context.boardId;
    const boardChanged =
      typeof previousBoard === "string" &&
      typeof nextBoard === "string" &&
      previousBoard !== nextBoard;
    const changed =
      moved || this.view?.context.selected !== view.context.selected;
    if (changed) {
      this.view?.cancelCamera();
      this.version++;
      if (moved) this.pointing = undefined;
      this.referenced = undefined;
    }
    if (boardChanged) {
      this.workspace = undefined;
      this.workspaceBoard = undefined;
      this.excerpts.clear();
    }
    this.view = view;
    if (changed) this.publish(true);
    else if (this.current() !== this.context) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.publish(false), 180);
    }
    const waiting = this.switchWait;
    if (
      waiting &&
      typeof nextBoard === "string" &&
      view.context.available !== false
    ) {
      if (nextBoard === waiting.target) {
        this.switchWait = undefined;
        waiting.resolve(view.context);
      } else if (nextBoard !== waiting.source) {
        this.switchWait = undefined;
        waiting.reject(
          Error("Map switch interrupted. Check the current view."),
        );
      }
    }
  }

  private current() {
    return JSON.stringify({
      ...(this.referenced ?? { pointing: null }),
      ...this.view?.context,
      pointingTitle:
        this.referenced && this.view?.title?.(this.referenced.pointing),
      ...this.workSummary(),
    });
  }
  private publish(force: boolean) {
    clearTimeout(this.timer);
    if (!this.view || this.closed) return;
    const context = this.current();
    if (!force && this.context === context) return;
    this.context = context;
    this.send({
      type: "view",
      version: this.version,
      text: context,
    });
  }

  point(id?: string, part?: number) {
    this.pointing = id ? { pointing: id, pointedPart: part } : undefined;
  }

  // Capture the reference at speech onset. Moving the mouse mid-sentence
  // must not change what "this" referred to.
  frame(rms: number, output: number) {
    if (this.closed) return;
    this.loud = rms > 0.04 ? this.loud + 1 : 0;
    this.quiet = this.loud ? 0 : this.quiet + 1;
    if (this.loud === 5 && !this.speaking) this.interrupt("microphone");
    if (this.quiet >= 24) this.speaking = false;
    this.view?.progress(output > 0.004);
  }

  interrupt(source = "provider") {
    if (this.closed || !this.view) return;
    if (!this.speaking) {
      this.emit?.("interrupt", {
        source,
        target: this.pointing?.pointing,
        part: this.pointing?.pointedPart,
        selected: this.view.context.selected,
        version: this.version,
        commands: [...this.commits.keys()],
      });
      this.finishCommit(false);
      this.speaking = true;
      this.referenced = this.pointing;
      this.view.pause();
      this.invalidate();
    }
  }
  invalidate() {
    if (!this.view || this.closed) return;
    this.view.cancelCamera();
    this.version++;
    if (this.current() === this.context)
      this.send({ type: "view", version: this.version, text: "" });
    else this.publish(false);
  }

  private finishCommit(committed: boolean) {
    for (const finish of this.commits.values()) finish(committed);
    this.commits.clear();
  }

  confirm(id: string) {
    if (this.commits.has(id))
      this.emit?.("rendered", { id, version: this.version });
    this.commits.get(id)?.(true);
    this.commits.delete(id);
  }

  private async switchMap(request: CanvasRequest, boardId: string | undefined) {
    const id = request.id;
    if (!this.view) throw Error("No visible map.");
    if (!boardId || !/^[A-Za-z0-9_-]+$/.test(boardId))
      throw Error("Pass a valid boardId from the map list.");
    const viewBoard =
      typeof this.view.context.boardId === "string"
        ? this.view.context.boardId
        : undefined;
    if (!viewBoard) throw Error("No visible map.");
    const from = request.fromBoard ?? viewBoard;
    if (from !== viewBoard)
      throw Error("The view changed. Switch again from the current map.");
    if (boardId === viewBoard)
      return JSON.stringify({
        ok: true,
        boardId,
        already: true,
        rev: this.view.context.sceneRevision,
        selected: this.view.context.selected ?? null,
        level: this.view.context.level ?? null,
      });
    if (!this.mapSwitch) throw Error("Map switching is unavailable.");
    const waiting = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.switchWait = {
        target: boardId,
        source: viewBoard,
        resolve,
        reject,
      };
    });
    let outcome: BoardSwitchResult;
    try {
      outcome = await this.mapSwitch(boardId, {
        id,
        from,
        generation: request.fromGeneration ?? 0,
      });
    } catch (error) {
      if (this.switchWait?.target === boardId) this.switchWait = undefined;
      throw error;
    }
    if (!outcome.ok) {
      if (this.switchWait?.target === boardId) this.switchWait = undefined;
      return JSON.stringify({
        ok: false,
        error: outcome.error ?? "Map switch failed.",
      });
    }
    const context = await waiting;
    return JSON.stringify({
      ok: true,
      boardId,
      ready: true,
      archived: outcome.archived,
      name: outcome.name,
      generation: outcome.generation,
      rev: context.sceneRevision,
      selected: context.selected ?? null,
      level: context.level ?? null,
    });
  }

  async dispatch(request: CanvasRequest) {
    const { id, version, boardId, rev, command } = request;
    if (this.closed || this.seen.has(id)) {
      this.emit?.(
        "ignored",
        { id, reason: this.closed ? "closed" : "duplicate" },
        "warning",
      );
      return;
    }
    this.seen.add(id);
    if (command.action === "switch") {
      let text: string;
      try {
        text = await this.switchMap(request, boardId);
      } catch (error) {
        text = JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : "Map switch failed.",
        });
      }
      if (!this.closed) this.send({ type: "result", id, text });
      return;
    }
    let text: string, image: string | undefined, advanced: number | undefined;
    const startKey = this.view?.key;
    try {
      if (!this.view || version !== this.version)
        throw Error("Stale action. Inspect the new view.");
      const viewBoard =
        typeof this.view.context.boardId === "string"
          ? this.view.context.boardId
          : undefined;
      if (
        !boardId ||
        !/^[A-Za-z0-9_-]+$/.test(boardId) ||
        (viewBoard !== undefined && boardId !== viewBoard)
      )
        throw Error("Stale action. Inspect the new view.");
      if (
        (command.action === "graph" || command.action === "marks") &&
        rev !== undefined &&
        typeof this.view.context.sceneRevision === "number" &&
        rev !== this.view.context.sceneRevision
      )
        throw Error("The map has changed. Inspect the current view.");
      if (command.action === "tasks" || command.action === "memory") {
        if (
          command.action === "tasks" &&
          command.edit.action !== "list" &&
          this.work?.rights !== "agents"
        )
          throw Error("BB tasks disabled.");
        if (!this.work) throw Error("Memory disabled.");
        const data = await this.work.execute(command, boardId);
        if (this.closed) return;
        if (this.view?.key !== startKey)
          throw Error("Map changed. Inspect the new view.");
        if (
          command.edit.action === "read" &&
          command.edit.id &&
          "body" in data &&
          typeof data.body === "string"
        ) {
          const key = memorySource(command.edit.id);
          const parts = this.excerpts.get(key) ?? new Map<number, string>();
          parts.set(command.edit.offset ?? 0, data.body);
          this.excerpts.set(key, parts);
        }
        this.send({
          type: "result",
          id,
          text: JSON.stringify({ ok: true, ...data }),
        });
        return;
      }
      if (command.action === "snapshot" && !this.images)
        throw Error("Snapshots disabled.");
      const sceneRevision = this.view.context.sceneRevision;
      const placement =
        command.action === "graph"
          ? this.view.place?.(command.edit)
          : undefined;
      const positions = placement ? await placement : undefined;
      if (this.closed) return;
      if (this.view?.key !== startKey)
        throw Error("Map changed. Inspect the new view.");
      if (
        version !== this.version ||
        sceneRevision !== this.view.context.sceneRevision
      )
        throw Error("Stale layout. Inspect the new view.");
      const operation = this.view.run(command, positions, id);
      const result = operation instanceof Promise ? await operation : operation;
      if (this.closed) return;
      if (this.view?.key !== startKey)
        throw Error("Map changed. Inspect the new view.");
      if (result.commit) {
        const committed = await new Promise<boolean>((finish) => {
          this.commits.set(id, finish);
          this.requestCommit(id);
        });
        if (this.closed) return;
        if (!committed)
          throw Error(
            "Confirmation interrupted. Check the current view before repeating an action.",
          );
      }
      const appliedVersion =
        result.navigate && version + 1 === this.version
          ? this.version
          : version;
      const feedback: {
        layout?: ReturnType<typeof reviewEdit>;
        warnings?: string[];
        reviewError?: string;
      } = {};
      try {
        feedback.layout = result.layout?.();
        if (result.review) {
          if (appliedVersion !== this.version)
            throw Error("View changed before drawing review.");
          feedback.warnings = result.review();
        }
        const automatic = this.images && feedback.warnings?.length;
        if (result.image && (command.action === "snapshot" || automatic)) {
          const frame = await result.image();
          if (appliedVersion !== this.version)
            throw Error(
              "View changed during snapshot. Request a new snapshot.",
            );
          image = frame;
        }
      } catch (error) {
        // A failed review does not undo the already committed edit.
        if (!result.review) throw error;
        feedback.reviewError =
          error instanceof Error ? error.message : "Drawing review failed.";
      }
      if (result.navigate && version + 1 === this.version)
        advanced = this.version;
      const updated =
        version !== this.version ||
        command.action === "graph" ||
        (command.action === "inspect" && !command.targets.length);
      text = JSON.stringify({
        ok: true,
        ...feedback,
        ...(this.referenced ?? { pointing: null }),
        ...this.view.context,
        ...(updated && this.workSummary()),
        ...(updated ? this.view.details() : result.info),
      });
    } catch (error) {
      image = undefined;
      text = JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : "Canvas action failed.",
      });
    }
    if (!this.closed) this.send({ type: "result", id, text, image, advanced });
  }
  close() {
    this.closed = true;
    this.finishCommit(false);
    clearTimeout(this.timer);
    const waiting = this.switchWait;
    this.switchWait = undefined;
    waiting?.reject(Error("Disconnected."));
    this.view?.cancelCamera();
    this.view = undefined;
  }
}
