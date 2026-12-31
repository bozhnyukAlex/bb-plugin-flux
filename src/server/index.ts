import { randomUUID } from "node:crypto";

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  captureContract,
  type CaptureRequest,
  captureRequest,
  captureTags,
} from "../shared/capture";
import { vectors } from "../shared/examples/vectors";
import { place } from "../shared/layout/place";
import { plan, positions } from "../shared/layout/plan";
import { reviewEdit, reviewLayout } from "../shared/layout/review";
import { builtins, customId, customTemplate } from "../shared/library/catalog";
import { type Patch, patch, scene } from "../shared/scene";
import { mapView } from "../shared/view";
import { voicePreferences } from "../shared/voice-settings";
import { material, memoryCommand, thread } from "../shared/work";
import {
  plan as planChange,
  projection,
  registerAgentTools,
} from "./agent-tools";
import { createBoards } from "./boards";
import { registerBrowser } from "./browser";
import { registerConversation } from "./conversation";
import { lookup } from "./editor";
import {
  board,
  changeRow,
  type HistoryStep,
  historyStep,
  sceneStore,
  type Writer,
} from "./history";
import { changedIds } from "./reconcile";
import { createTrace, snapshot as mapSnapshot, traceContract } from "./trace";
import { createWork, workContract } from "./work";
export const rpcContract = defineRpcContract({
  ...workContract,
  ...traceContract,
  ...captureContract,
  voiceCall: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      call: z.uuid(),
    }),
    output: z.null(),
  },
  voiceCallEnd: {
    input: z.strictObject({
      thread,
      panel: z.uuid(),
      call: z.uuid(),
    }),
    output: z.null(),
  },
  voiceSettings: {
    input: z.null(),
    output: z.strictObject({
      configured: z.boolean(),
      preferences: voicePreferences,
    }),
  },
  saveVoiceSettings: { input: voicePreferences, output: z.null() },
  library: { input: z.null(), output: z.array(customTemplate) },
  saveTemplate: { input: customTemplate, output: z.null() },
  removeTemplate: { input: customId, output: z.null() },
  layout: { input: plan, output: positions },
  read: {
    input: z.strictObject({
      thread,
      board: thread,
      visit: z.string().min(1).optional(),
    }),
    output: board,
  },
  patch: {
    input: z.strictObject({
      thread,
      board: thread,
      operation: z.uuid().optional(),
      edit: patch,
      actor: z.enum(["voice", "user"]).optional(),
    }),
    output: board.safeExtend({ prior: scene.optional() }),
  },
  changes: {
    input: z.strictObject({
      thread,
      board: thread,
      before: z.number().int().positive().optional(),
    }),
    output: z.array(changeRow),
  },
  history: {
    input: z.strictObject({
      thread,
      board: thread,
      operation: z.uuid().optional(),
      edit: historyStep,
    }),
    output: board,
  },
  frame: {
    input: z.strictObject({
      thread,
      board: thread,
      panel: z.uuid(),
      generation: z.number().int().nonnegative(),
      ticket: z.uuid(),
      png: z.string().nullable(),
    }),
    output: z.null(),
  },
});

export default function plugin(
  bb: BbPluginApi,
  options: {
    browsers?: ReturnType<typeof import("./browser").browserWindows>;
  } = {},
) {
  const store = sceneStore(bb.storage);
  const { read, state, commit, remove, changes } = store;
  const owners: {
    trace?: ReturnType<typeof createTrace>;
    work?: ReturnType<typeof createWork>;
  } = {};
  const boards = createBoards(bb, {
    read,
    at: store.at,
    scene: remove,
    trace: (b) => owners.trace?.eraseBoard(b),
    work: (b) => owners.work?.eraseBoard(b),
  });
  store.guard((boardId) => boards.assertAlive(boardId));
  const trace = createTrace(bb, read, boards);
  owners.trace = trace;
  boards.setRecordingPanel((board, thread) =>
    trace.recordingPanel(board, thread),
  );
  boards.setPanelClosed((thread, panel) => trace.stopPanel(thread, panel));
  const work = createWork(bb, trace.log, boards);
  owners.work = work;
  boards.recoverDeletions();
  registerBrowser(
    bb,
    read,
    (thread, board) => boards.authorize(thread, board),
    options.browsers,
  );
  const kv = bb.storage.kv;
  const prefix = "template:";
  async function library() {
    const keys = await kv.list(prefix);
    const items = await Promise.all(keys.map((key) => kv.get(key)));
    return items
      .filter((value) => value !== undefined)
      .map((value) => customTemplate.parse(value));
  }
  const savedFactory = (thread: string, project: string) => ({
    async switchMap(input: {
      boardId: string;
      source: string;
      generation: number;
      opening?: number;
      panel?: string;
      viewBoard?: string;
      viewReady?: boolean;
      call?: string;
    }) {
      return boards.switchCheck(
        thread,
        input.boardId,
        input.source,
        input.generation,
        input.panel,
        input.viewBoard,
        input.viewReady,
        input.call,
        input.opening,
      );
    },
    async switchStatus(input: {
      id: string;
      boardId: string;
      panel?: string;
      call?: string;
    }) {
      return boards.switchStatus(thread, input);
    },
    switchBegin(input: {
      id: string;
      boardId: string;
      source: string;
      generation: number;
      opening?: number;
      panel?: string;
      call?: string;
    }) {
      if (input.panel && input.call)
        boards.registerVoiceOperation(
          thread,
          input.panel,
          input.call,
          input.id,
          input.source,
          input.generation,
          input.opening,
          input.boardId,
        );
    },
    switchFail(input: { id: string; error: string }) {
      boards.failVoiceOperation(thread, input.id, input.error);
    },
    watchSwitch(
      input: { id: string; boardId: string; panel?: string; call?: string },
      listener: () => void,
    ) {
      return boards.watchVoiceOperation(thread, input, listener);
    },
    switchLive(input: { panel?: string; call?: string }) {
      return boards.voiceCallLive(thread, input.panel, input.call);
    },
    async list() {
      return { boards: await boards.listProject(project, thread) };
    },
    async canvas(
      boardId: string,
      action: string,
      targets: string[],
      option: string,
    ) {
      if (action === "search" || action === "describe")
        return lookup([...builtins, ...(await library())], action, option);
      if (action === "list")
        return { boards: await boards.listProject(project, thread) };
      await boards.authorize(thread, boardId, project);
      const s = store.read(boardId);
      const { view, saved: marks } = projection(s);
      if (action === "review") {
        if (targets.length > 1)
          throw Error("Choose one visible child level or use [] here.");
        let branch = view;
        if (targets.length === 1) {
          const id = targets[0];
          if (!view.nodes.has(id) || !view.children.has(id))
            throw Error("Choose one visible child level or use [] here.");
          branch = projection(s, id).view;
        }
        return {
          boardId,
          rev: s.rev,
          layout: reviewLayout(s, branch, { subtree: option === "subtree" }),
        };
      }
      if (action === "inspect") {
        if (targets.length > 1) throw Error("Inspect one visible target.");
        const id = targets[0];
        const data = id
          ? (view.inspect(id) ?? marks.find((a) => a.id === id))
          : {
              ...view.describe(),
              drawings: marks.map(({ id, title, parts }) => ({
                id,
                title,
                parts: parts.map((p) => p.kind),
              })),
            };
        if (!data) throw Error("Unknown object on this level.");
        return { boardId, rev: s.rev, ...data };
      }
      throw Error("Unknown canvas action.");
    },
    async change(
      boardId: string,
      change: Parameters<typeof planChange>[2],
      rev: number,
    ) {
      await boards.authorize(thread, boardId, project);
      const current = store.read(boardId);
      const base = store.at(boardId, rev, current);
      const context = projection(base);
      const content = planChange(base, context, change, (source, quote) =>
        work.read(boardId, source.slice(7)).body.includes(quote),
      );
      const result = write(
        boardId,
        content,
        { actor: "bb:" + thread },
        "voice",
        randomUUID(),
      );
      const ids = changedIds(current, result);
      const edited = new Set(ids);
      return {
        boardId,
        rev: result.rev,
        ids,
        nodes: result.nodes
          .filter((n) => edited.has(n.id))
          .map(({ id, title, x, y, group }) => ({ id, title, x, y, group })),
        links: result.links.filter((l) => edited.has(l.id)),
        ...(change.action === "graph"
          ? {
              layout: reviewEdit(
                null,
                "saved",
                () => context.view,
                () => mapView(result, undefined),
              ),
            }
          : {}),
      };
    },
    async memory(
      boardId: string,
      command: import("../shared/work").MemoryCommand,
    ) {
      await boards.authorize(thread, boardId, project);
      return work.rpc.memory({ thread, board: boardId, command });
    },
    async tasks(
      boardId: string,
      request: string,
      command: import("../shared/work").TaskCommand,
    ) {
      await boards.authorize(thread, boardId, project);
      return work.rpc.tasks({ thread, board: boardId, request, command });
    },
  });
  const voice = registerConversation(
    bb,
    library,
    trace.writer,
    savedFactory,
    (thread, board) => boards.view(thread, board),
    {
      open: (thread, panel, tools) =>
        boards.openVoiceCall(thread, panel, tools),
      close: (thread, panel, call) =>
        boards.closeVoiceCall(thread, panel, call),
    },
    (thread, board) => boards.opening(thread, board),
  );

  function write(
    boardId: string,
    edit: Patch | HistoryStep,
    writer: Writer = { actor: "user" },
    source = "panel",
    operation?: string,
  ) {
    const emit = trace.writer(boardId);
    const meta = {
      source,
      actor: writer.actor,
      worker: writer.worker,
      run: writer.run,
      boardId,
      target: "direction" in edit ? edit.target : undefined,
      operation,
      base: edit.rev,
      direction: "direction" in edit ? edit.direction : undefined,
    };
    try {
      boards.assertAlive(boardId);
      const next = applyEdit(boardId, edit, writer);
      if (next.rev !== edit.rev || "layout" in edit) boards.touch(boardId);
      if (next.rev !== edit.rev)
        bb.realtime.publish("change:" + boardId, {
          rev: next.rev,
          speak: "say" in edit && Boolean(edit.say),
        });
      if (emit)
        emit(next.rev === edit.rev ? "map.unchanged" : "map.saved", {
          ...meta,
          rev: next.rev,
          scene: mapSnapshot(next),
        });
      return next;
    } catch (error) {
      emit?.(
        "map.rejected",
        {
          ...meta,
          error: error instanceof Error ? error.message : "Invalid edit",
        },
        "error",
      );
      throw error;
    }
  }
  function applyEdit(
    boardId: string,
    edit: Patch | HistoryStep,
    writer: Writer,
  ) {
    if ("addAnnotations" in edit)
      for (const group of edit.addAnnotations ?? [])
        for (const p of group.parts) {
          if (
            p.kind === "note" &&
            p.source.startsWith("memory:") &&
            !work.read(boardId, p.source.slice(7)).body.includes(p.quote)
          )
            throw Error("Quote does not match the saved material.");
        }
    return commit(boardId, edit, writer);
  }

  registerAgentTools(
    bb,
    store,
    work,
    boards,
    library,
    trace,
    (boardId, patch, writer, operation) =>
      write(boardId, patch, writer, "agent", operation),
  );

  // Each visible panel instance and its view generation owns its own queue.
  type Finish = (result: string | Error) => void;
  type Panel = CaptureRequest & {
    key: string;
    queue: Map<string, Finish>;
  };
  const panels = new Map<string, Panel>();
  const tickets = new Map<string, { panel: Panel; finish: Finish }>();
  const panelKey = (input: CaptureRequest) => captureTags(input)[0];
  const invalidate = (panel: CaptureRequest) =>
    bb.rpc.experimental_invalidate(captureTags(panel));
  function snapshot(threadId: string, boardId: string, signal?: AbortSignal) {
    const candidates = [...panels.values()].filter(
      (panel) => panel.thread === threadId && panel.board === boardId,
    );
    if (!candidates.length)
      throw Error("Open the Flux tab in this thread to take a snapshot.");
    if (signal?.aborted) throw Error("Snapshot cancelled.");
    // Spread concurrent requests across panels instead of sharing one ticket.
    const panel = candidates.reduce((best, next) =>
      next.queue.size < best.queue.size ? next : best,
    );
    return new Promise<string>((resolve, reject) => {
      const ticket = randomUUID();
      const cancel = () => finish(Error("Snapshot cancelled."));
      const finish: Finish = (result) => {
        if (!panel.queue.delete(ticket)) return;
        tickets.delete(ticket);
        signal?.removeEventListener("abort", cancel);
        if (result instanceof Error) reject(result);
        else resolve(result);
        if (panels.get(panel.key) === panel) invalidate(panel);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      panel.queue.set(ticket, finish);
      tickets.set(ticket, { panel, finish });
      invalidate(panel);
    });
  }
  bb.rpc.register(rpcContract, {
    ...trace.rpc,
    ...work.rpc,
    ...voice,
    voiceCall: async ({
      thread: caller,
      panel,
      call,
    }: {
      thread: string;
      panel: string;
      call: string;
    }) => {
      await boards.project(caller);
      boards.activateVoiceCall(caller, panel, call);
      return null;
    },
    voiceCallEnd: async ({
      thread: caller,
      panel,
      call,
    }: {
      thread: string;
      panel: string;
      call: string;
    }) => {
      boards.closeVoiceCall(caller, panel, call);
      return null;
    },
    library,
    saveTemplate: async (entry) => {
      if (Buffer.byteLength(JSON.stringify(entry)) > 256 * 1024)
        throw Error(
          "Template exceeds BB storage limit (256 KB). Select fewer objects.",
        );
      await kv.set(prefix + entry.id, entry);
      return null;
    },
    removeTemplate: async (id) => {
      await kv.delete(prefix + id);
      return null;
    },
    layout: async (input) => place(input),
    read: async ({ thread: caller, board: boardId, visit }) => {
      await boards.authorize(caller, boardId);
      boards.rememberVisitHead(boardId, visit);
      return state(boardId);
    },
    changes: async ({ thread: caller, board: boardId, before }) => {
      await boards.authorize(caller, boardId);
      return changes(boardId, before);
    },
    history: async ({ thread: caller, board: boardId, edit, operation }) => {
      await boards.authorize(caller, boardId);
      if (work.jobs.role(caller))
        throw Error(
          "Delegated Flux threads use native tools with an active run ID.",
        );
      return write(
        boardId,
        edit,
        { actor: "bb:" + caller },
        "panel",
        operation,
      );
    },
    patch: async ({
      thread: caller,
      board: boardId,
      edit,
      actor,
      operation,
    }) => {
      await boards.authorize(caller, boardId);
      if (work.jobs.role(caller))
        throw Error(
          "Delegated Flux threads use native tools with an active run ID.",
        );
      // Only a rebased voice edit needs the missing baseline on the panel.
      // Keep it outside the saved scene, broadcasts and diagnostic recording.
      const prior =
        actor === "voice" &&
        (edit.nodes || edit.links || edit.move || edit.drop)
          ? read(boardId)
          : undefined;
      const next = write(
        boardId,
        edit,
        { actor: actor === "voice" ? "voice" : "bb:" + caller },
        "panel",
        operation,
      );
      return prior && prior.rev !== edit.rev ? { ...next, prior } : next;
    },
    captureQueue: async (input: CaptureRequest) => {
      await boards.bound(input.thread, input.board);
      const panel = panels.get(panelKey(input));
      return [...(panel?.queue.keys() ?? [])];
    },
    frame: async ({
      thread: caller,
      board: boardId,
      panel: panelId,
      generation,
      ticket,
      png,
    }) => {
      await boards.bound(caller, boardId);
      const entry = tickets.get(ticket);
      if (
        !entry ||
        entry.panel.thread !== caller ||
        entry.panel.board !== boardId ||
        entry.panel.panel !== panelId ||
        entry.panel.generation !== generation ||
        panels.get(entry.panel.key) !== entry.panel
      )
        return null;
      if (png && png.length > 2500000)
        entry.finish(Error("The snapshot exceeds the PNG size limit."));
      else if (!png || !/^iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(png))
        entry.finish(Error("Flux could not render the snapshot."));
      else entry.finish(png);
      return null;
    },
  });
  bb.rpc.experimental_whileWatched("captureQueue", async (input, signal) => {
    if (!("input" in input) || signal.aborted) return;
    const parsed = captureRequest.safeParse(input.input);
    if (!parsed.success) return;
    const request = parsed.data;
    try {
      await boards.bound(request.thread, request.board);
    } catch {
      return;
    }
    if (signal.aborted) return;
    const key = panelKey(request);
    const panel: Panel = { ...request, key, queue: new Map() };
    const previous = panels.get(key);
    if (previous) {
      panels.delete(key);
      for (const [ticket, finish] of previous.queue) {
        tickets.delete(ticket);
        finish(
          Error("The Flux panel disconnected before the snapshot was ready."),
        );
      }
    }
    panels.set(key, panel);
    signal.addEventListener(
      "abort",
      () => {
        if (panels.get(key) === panel) panels.delete(key);
        for (const [ticket, finish] of panel.queue) {
          tickets.delete(ticket);
          finish(
            Error("The Flux panel disconnected before the snapshot was ready."),
          );
        }
        panel.queue.clear();
      },
      { once: true },
    );
  });
  bb.cli.register({
    name: "flux",
    summary:
      "Manage the project's Flux maps. Pass an explicit map ID for map content. See the Flux skill.",
    commands: [
      {
        name: "sessions",
        summary:
          "List recent diagnostic recordings for this thread's selected map",
        usage: "bb flux sessions",
      },
      {
        name: "trace",
        summary: "Inspect recorded Flux events and frames of the selected map",
        usage:
          "bb flux trace ID [--json] [--errors] [--after SEQ] | --event SEQ | --image SEQ | --run RUN",
      },
      {
        name: "remember",
        summary: "Store a sourced material on a map outside map history",
        usage: "bb flux remember BOARD_ID '<JSON>'",
      },
      {
        name: "memory",
        summary: "Find or read materials on a map",
        usage:
          "bb flux memory BOARD_ID [query] | memory BOARD_ID --id ID [offset]",
      },
      {
        name: "vector",
        summary:
          "List vector examples or pass an ID to get the full node as JSON",
        usage: "bb flux vector [id]",
      },
      {
        name: "read",
        summary: "Read a map's scene and revision as JSON",
        usage: "bb flux read BOARD_ID",
      },
      {
        name: "patch",
        summary: "Edit objects by ID on an explicit map",
        usage:
          'bb flux patch BOARD_ID \'{"rev":1,"move":[{"id":"api","x":20,"y":0}]}\'',
      },
      {
        name: "snapshot",
        summary:
          "Capture the selected map's visible panel as a Base64-encoded PNG",
        usage: "bb flux snapshot | base64 -D > scene.png",
      },
    ],
    async run(argv, ctx) {
      const worker = thread.parse(ctx.threadId);
      await boards.ready;
      const [cmd, ...rest] = argv;
      const isWorker = await work.jobs.isWorker(worker);
      async function authorizeContent(boardId: string) {
        if (isWorker) {
          const run = work.jobs.active(worker);
          if (!run)
            throw Error(
              "Delegated Flux threads require an active run ID for map content.",
            );
          await work.jobs.resolve(worker, run.project, run.id, boardId);
          return;
        }
        await boards.authorize(worker, boardId);
      }
      if (cmd === "sessions" || cmd === "trace") {
        if (cmd === "sessions" && rest.length)
          throw Error("Usage: bb flux sessions");
        if (cmd === "trace" && rest.length < 1)
          throw Error("Usage: bb flux trace ID [options]");
        const selected = boards.selected(worker);
        if (!selected)
          throw Error("Select a map in this thread before reading sessions.");
        await boards.bound(worker, selected);
        return { exitCode: 0, stdout: await trace.cli(selected, argv) };
      }
      if (cmd === "remember") {
        if (isWorker)
          throw Error(
            "CLI remember is not available in a delegated Flux thread. Use flux_publish.",
          );
        if (rest.length !== 2)
          throw Error("Usage: bb flux remember BOARD_ID '<JSON>'");
        const [boardId, json] = rest;
        await authorizeContent(boardId);
        const id = work.publish(
          boardId,
          worker,
          "agent",
          material.parse(JSON.parse(json)),
        );
        return { exitCode: 0, stdout: JSON.stringify({ boardId, id }) };
      }
      if (cmd === "memory") {
        if (rest.length < 1)
          throw Error(
            "Usage: bb flux memory BOARD_ID [query] | memory BOARD_ID --id ID [offset]",
          );
        const [boardId, ...args] = rest;
        await authorizeContent(boardId);
        const result = work.memory(
          boardId,
          worker,
          memoryCommand.parse(
            args[0] === "--id"
              ? { action: "read", id: args[1], offset: Number(args[2] ?? 0) }
              : {
                  action: "search",
                  query: args[0],
                  offset: Number(args[1] ?? 0),
                },
          ),
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({ boardId, ...result }),
        };
      }
      if (cmd === "vector" && rest.length <= 1) {
        const id = rest[0];
        const result = id
          ? vectors.find((v) => v.id === id)
          : vectors.map(({ id, title, detail }) => ({ id, title, detail }));
        if (!result)
          return {
            exitCode: 1,
            stderr:
              "Unknown example " +
              id +
              ". Run bb flux vector to list examples.",
          };
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
      if (cmd === "read" && rest.length === 1) {
        const boardId = rest[0];
        await authorizeContent(boardId);
        const s = read(boardId);
        trace.log(boardId, "map.read", { source: "cli", rev: s.rev });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ boardId, ...s }),
        };
      }
      if (cmd === "patch" && rest.length === 2) {
        if (isWorker)
          throw Error(
            "CLI patch is not available in a delegated Flux thread. Use native Flux tools with your active run ID.",
          );
        const [boardId, json] = rest;
        await authorizeContent(boardId);
        const s = write(
          boardId,
          patch.parse(JSON.parse(json)),
          { actor: "bb:" + worker },
          "cli",
          randomUUID(),
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            boardId,
            rev: s.rev,
            nodes: s.nodes.length,
            links: s.links.length,
          }),
        };
      }
      if (cmd === "snapshot" && rest.length === 0) {
        const selected = boards.selected(worker);
        if (!selected)
          throw Error("Select a map in this thread before taking a snapshot.");
        await boards.bound(worker, selected);
        const emit = trace.writer(selected);
        const start = performance.now();
        try {
          const png = await snapshot(worker, selected, ctx.signal);
          emit?.("map.snapshot", {
            source: "cli",
            durationMs: Math.round(performance.now() - start),
          });
          return { exitCode: 0, stdout: png };
        } catch (e) {
          emit?.(
            "map.snapshotFailed",
            {
              source: "cli",
              durationMs: Math.round(performance.now() - start),
            },
            "error",
          );
          throw e;
        }
      }
      return {
        exitCode: 1,
        stderr:
          "bb flux read BOARD_ID | patch BOARD_ID '<JSON>' | memory BOARD_ID [...] | remember BOARD_ID '<JSON>' | sessions | trace ID | snapshot | vector [id]",
      };
    },
  });
}
