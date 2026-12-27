import {
  allowsImages,
  type CanvasRequest,
  type Choice,
  type FromCanvas,
} from "../../shared/conversation";

type View = {
  key: string;
  context: object;
  details: () => object;
  run: (command: CanvasRequest["command"]) => {
    info?: object;
    image?: () => Promise<string>;
    review?: () => string[];
    commit?: boolean;
    navigate?: boolean;
  };
  pause: () => void;
  progress: (audible: boolean) => void;
  cancelCamera: () => void;
};

type Pointer = { pointing: string; pointedPart?: number };

// One instance per socket. Navigation replaces the mounted map, not the call.
export class CanvasChannel {
  private view?: View;
  private version = 0;
  private committed?: () => void;
  private context = "";
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private loud = 0;
  private quiet = 0;
  private speaking = false;
  private seen = new Set<string>();
  private pointing?: Pointer;
  private referenced?: Pointer;

  constructor(
    private send: (frame: FromCanvas) => void,
    private access: Choice["access"],
  ) {}

  get images() {
    return allowsImages(this.access);
  }

  bind(view: View) {
    if (this.closed) return;
    const changed = this.view?.key !== view.key;
    if (changed) {
      this.view?.cancelCamera();
      this.version++;
      this.pointing = undefined;
      this.referenced = undefined;
    }
    this.view = view;
    this.committed?.();
    if (changed) this.publish(true);
    else if (this.current() !== this.context) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.publish(false), 180);
    }
  }

  private current() {
    return JSON.stringify({
      ...(this.referenced ?? { pointing: null }),
      ...this.view?.context,
    });
  }
  private publish(full: boolean) {
    clearTimeout(this.timer);
    if (!this.view || this.closed) return;
    const context = this.current();
    if (!full && this.context === context) return;
    this.context = context;
    this.send({
      type: "view",
      version: this.version,
      text: full
        ? JSON.stringify({
            ...(this.referenced ?? { pointing: null }),
            ...this.view.context,
            ...this.view.details(),
          })
        : context,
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
    if (this.loud === 5 && !this.speaking) this.interrupt();
    if (this.quiet >= 24) this.speaking = false;
    this.view?.progress(output > 0.004);
  }

  interrupt() {
    if (this.closed || !this.view) return;
    if (!this.speaking) {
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

  async dispatch({ id, version, command }: CanvasRequest) {
    if (this.closed || this.seen.has(id)) return;
    this.seen.add(id);
    let text: string, image: string | undefined, advanced: number | undefined;
    try {
      if (!this.view || version !== this.version)
        throw Error("Stale action. Inspect the new view.");
      if (command.action === "snapshot" && !this.images)
        throw Error("Snapshots disabled.");
      if (this.committed) throw Error("Canvas is updating.");
      const result = this.view.run(command);
      // A complex scene can take several frames to render. Only the next
      // layout effect knows which scenario and links are actually displayed.
      if (result.commit)
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            this.committed = undefined;
            reject(Error("Canvas update timed out."));
          }, 3000);
          this.committed = () => {
            this.committed = undefined;
            clearTimeout(timeout);
            resolve();
          };
        });
      if (this.closed) return;
      const feedback: { warnings?: string[]; reviewError?: string } = {};
      try {
        if (result.review) {
          if (version !== this.version)
            throw Error("View changed before drawing review.");
          feedback.warnings = result.review();
        }
        const automatic =
          result.review &&
          (this.access === "after-draw" ||
            (this.access === "on-warning" && feedback.warnings?.length));
        if (result.image && (command.action === "snapshot" || automatic)) {
          const frame = await result.image();
          if (version !== this.version)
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
        command.action === "draft_map" ||
        (command.action === "inspect" && !command.targets.length);
      text = JSON.stringify({
        ok: true,
        ...feedback,
        ...(this.referenced ?? { pointing: null }),
        ...this.view.context,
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
    this.committed?.();
    clearTimeout(this.timer);
    this.view?.cancelCamera();
    this.view = undefined;
  }
}
