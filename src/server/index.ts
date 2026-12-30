import { randomUUID } from "node:crypto";

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { captureContract, captureTags } from "../shared/capture";
import { vectors } from "../shared/examples/vectors";
import { place } from "../shared/layout/place";
import { plan, positions } from "../shared/layout/plan";
import { customId, customTemplate } from "../shared/library/catalog";
import { type Patch, patch, scene } from "../shared/scene";
import { voicePreferences } from "../shared/voice-settings";
import { material, memoryCommand, thread } from "../shared/work";
import { registerAgentTools } from "./agent-tools";
import { registerBrowser } from "./browser";
import { registerConversation } from "./conversation";
import {
  board,
  changeRow,
  type HistoryStep,
  historyStep,
  sceneStore,
  type Writer,
} from "./history";
import { createTrace, snapshot as mapSnapshot, traceContract } from "./trace";
import { createWork, workContract } from "./work";
export const rpcContract = defineRpcContract({
  ...workContract,
  ...traceContract,
  ...captureContract,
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
  read: { input: thread, output: board },
  patch: {
    input: z.strictObject({
      threadId: thread,
      operation: z.uuid().optional(),
      edit: patch,
      actor: z.enum(["voice", "user"]).optional(),
    }),
    output: board.safeExtend({ prior: scene.optional() }),
  },
  changes: {
    input: z.strictObject({
      threadId: thread,
      before: z.number().int().positive().optional(),
    }),
    output: z.array(changeRow),
  },
  history: {
    input: z.strictObject({
      threadId: thread,
      operation: z.uuid().optional(),
      edit: historyStep,
    }),
    output: board,
  },
  frame: {
    input: z.strictObject({
      threadId: thread,
      ticket: z.uuid(),
      png: z.string().nullable(),
    }),
    output: z.null(),
  },
});

export default function plugin(bb: BbPluginApi) {
  const store = sceneStore(bb.storage);
  const { read, state, commit, remove, changes } = store;
  bb.events.on("thread.deleted", ({ thread }) => remove(thread.id));
  const trace = createTrace(bb, read);
  const work = createWork(bb, trace.log);
  registerBrowser(bb, read);
  const kv = bb.storage.kv;
  const prefix = "template:";
  async function library() {
    const keys = await kv.list(prefix);
    const items = await Promise.all(keys.map((key) => kv.get(key)));
    return items
      .filter((value) => value !== undefined)
      .map((value) => customTemplate.parse(value));
  }
  const voice = registerConversation(bb, library, trace.writer);

  function write(
    threadId: string,
    edit: Patch | HistoryStep,
    writer: Writer = { actor: "user" },
    source = "panel",
    operation?: string,
  ) {
    const emit = trace.writer(threadId);
    const meta = {
      source,
      actor: writer.actor,
      worker: writer.worker,
      run: writer.run,
      target: "direction" in edit ? edit.target : undefined,
      operation,
      base: edit.rev,
      direction: "direction" in edit ? edit.direction : undefined,
    };
    try {
      const next = applyEdit(threadId, edit, writer);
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
    threadId: string,
    edit: Patch | HistoryStep,
    writer: Writer,
  ) {
    if ("addAnnotations" in edit)
      for (const group of edit.addAnnotations ?? [])
        for (const p of group.parts) {
          if (
            p.kind === "note" &&
            p.source.startsWith("memory:") &&
            !work.read(threadId, p.source.slice(7)).body.includes(p.quote)
          )
            throw Error("Quote does not match the saved material.");
        }
    const next = commit(threadId, edit, writer);
    if (next.rev === edit.rev) return next;
    bb.realtime.publish("change:" + threadId, {
      rev: next.rev,
      speak: "say" in edit && Boolean(edit.say),
    });
    return next;
  }

  registerAgentTools(
    bb,
    store,
    work,
    library,
    trace,
    (board, patch, writer, operation) =>
      write(board, patch, writer, "agent", operation),
  );

  // One watch per thread, shared by all visible panels. The first reply
  // settles the ticket. Late replies cannot complete a different request.
  type Finish = (result: string | Error) => void;
  const panels = new Map<string, Map<string, Finish>>();
  function snapshot(threadId: string, signal?: AbortSignal) {
    const queue = panels.get(threadId);
    if (!queue)
      throw Error("Open the Flux tab in this thread to take a snapshot.");
    if (signal?.aborted) throw Error("Snapshot cancelled.");
    return new Promise<string>((resolve, reject) => {
      const ticket = randomUUID();
      const cancel = () => finish(Error("Snapshot cancelled."));
      const finish: Finish = (result) => {
        if (!queue.delete(ticket)) return;
        signal?.removeEventListener("abort", cancel);
        if (result instanceof Error) reject(result);
        else resolve(result);
        if (panels.has(threadId))
          bb.rpc.experimental_invalidate(captureTags(threadId));
      };
      signal?.addEventListener("abort", cancel, { once: true });
      queue.set(ticket, finish);
      bb.rpc.experimental_invalidate(captureTags(threadId));
    });
  }
  bb.rpc.register(rpcContract, {
    ...trace.rpc,
    ...work.rpc,
    ...voice,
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
    read: async (threadId) => state(threadId),
    changes: async ({ threadId, before }) => changes(threadId, before),
    history: async ({ threadId, edit, operation }) =>
      write(threadId, edit, undefined, "panel", operation),
    patch: async ({ threadId, edit, actor, operation }) => {
      // Only a rebased voice edit needs the missing baseline on the panel.
      // Keep it outside the saved scene, broadcasts and diagnostic recording.
      const prior =
        actor === "voice" &&
        (edit.nodes || edit.links || edit.move || edit.drop)
          ? read(threadId)
          : undefined;
      const next = write(
        threadId,
        edit,
        { actor: actor ?? "user" },
        "panel",
        operation,
      );
      return prior && prior.rev !== edit.rev ? { ...next, prior } : next;
    },
    captureQueue: async (threadId) => [...(panels.get(threadId)?.keys() ?? [])],
    frame: async ({ threadId, ticket, png }) => {
      const finish = panels.get(threadId)?.get(ticket);
      if (!finish) return null;
      // Reject the CLI request too if the panel could not produce a valid PNG.
      if (png && png.length > 2500000)
        finish(Error("The snapshot exceeds the PNG size limit."));
      else if (!png || !/^iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(png))
        finish(Error("Flux could not render the snapshot."));
      else finish(png);
      return null;
    },
  });
  bb.rpc.experimental_whileWatched("captureQueue", (read, signal) => {
    if (!("input" in read) || signal.aborted) return;
    const threadId = thread.parse(read.input);
    const queue = new Map<string, Finish>();
    panels.set(threadId, queue);
    signal.addEventListener(
      "abort",
      () => {
        panels.delete(threadId);
        for (const finish of queue.values())
          finish(
            Error("The Flux panel disconnected before the snapshot was ready."),
          );
      },
      { once: true },
    );
  });
  bb.cli.register({
    name: "flux",
    summary: "Manage the shared canvas for this thread. See the Flux skill.",
    commands: [
      {
        name: "sessions",
        summary: "List recent diagnostic recordings for this map",
        usage: "bb flux sessions",
      },
      {
        name: "trace",
        summary: "Inspect recorded Flux events and frames",
        usage:
          "bb flux trace ID [--json] [--errors] [--after SEQ] | --event SEQ | --image SEQ | --run RUN",
      },
      {
        name: "remember",
        summary: "Store a sourced material outside map history",
        usage: "bb flux remember '<JSON>'",
      },
      {
        name: "memory",
        summary: "Find or read this map’s materials",
        usage: "bb flux memory [query] | memory --id ID [offset]",
      },
      {
        name: "vector",
        summary:
          "List vector examples or pass an ID to get the full node as JSON",
        usage: "bb flux vector [id]",
      },
      {
        name: "read",
        summary: "Read the scene and its revision as JSON",
        usage: "bb flux read",
      },
      {
        name: "patch",
        summary: "Edit objects by ID",
        usage: 'bb flux patch \'{"rev":1,"move":[{"id":"api","x":20,"y":0}]}\'',
      },
      {
        name: "snapshot",
        summary: "Capture the visible map as a Base64-encoded PNG",
        usage: "bb flux snapshot | base64 -D > scene.png",
      },
    ],
    async run(argv, ctx) {
      const worker = thread.parse(ctx.threadId);
      const threadId = work.jobs.boardFor(worker);
      const [cmd, arg] = argv;
      if (worker !== threadId && (cmd === "patch" || cmd === "remember"))
        throw Error(
          "Use native Flux tools with your active run ID for delegated writes.",
        );
      if (cmd === "sessions" || cmd === "trace")
        return { exitCode: 0, stdout: await trace.cli(threadId, argv) };
      if (cmd === "remember" && argv.length === 2) {
        const id = work.publish(
          threadId,
          threadId,
          "agent",
          material.parse(JSON.parse(arg)),
        );
        return { exitCode: 0, stdout: JSON.stringify({ id }) };
      }
      if (cmd === "memory") {
        const result = work.memory(
          threadId,
          memoryCommand.parse(
            arg === "--id"
              ? { action: "read", id: argv[2], offset: Number(argv[3] ?? 0) }
              : { action: "search", query: arg, offset: Number(argv[2] ?? 0) },
          ),
        );
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
      if (cmd === "vector" && argv.length <= 2) {
        const result = arg
          ? vectors.find((v) => v.id === arg)
          : vectors.map(({ id, title, detail }) => ({ id, title, detail }));
        if (!result)
          return {
            exitCode: 1,
            stderr:
              "Unknown example " +
              arg +
              ". Run bb flux vector to list examples.",
          };
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
      if (cmd === "read" && argv.length === 1) {
        const scene = read(threadId);
        trace.log(threadId, "map.read", { source: "cli", rev: scene.rev });
        return { exitCode: 0, stdout: JSON.stringify(scene) };
      }
      if (cmd === "patch" && argv.length === 2) {
        const s = write(
          threadId,
          patch.parse(JSON.parse(arg)),
          {
            actor: "bb:" + threadId,
          },
          "cli",
          randomUUID(),
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            rev: s.rev,
            nodes: s.nodes.length,
            links: s.links.length,
          }),
        };
      }
      if (cmd === "snapshot" && argv.length === 1) {
        const emit = trace.writer(threadId);
        const start = performance.now();
        try {
          const png = await snapshot(threadId, ctx.signal);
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
        stderr: "bb flux read | patch '<JSON>' | snapshot | vector [id]",
      };
    },
  });
}
