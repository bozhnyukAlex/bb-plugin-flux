import { setImmediate } from "node:timers/promises";

import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { board } from "../../src/server/history";
import { recording, traceRow } from "../../src/shared/trace";
import {
  defaultPreferences,
  voiceChoice,
} from "../../src/shared/voice-settings";
import { createMap, threadSdk } from "../maps";

const sessions: Record<string, unknown>[] = [];
const sockets: Provider[] = [];
const offer = JSON.stringify({ type: "offer", sdp: "test-offer" });
const connected = JSON.stringify({ type: "connected" });
const key = "test-only-secret";

class Provider {
  static OPEN = 1;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(
    readonly url: string,
    readonly init: { headers: Record<string, string> },
  ) {
    sockets.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  emit(type: string, fields: Record<string, unknown> = {}) {
    this.onmessage?.({ data: JSON.stringify({ type, ...fields }) });
  }
  outputs() {
    return this.sent.flatMap((m) => {
      const item = m.item as
        { type?: string; call_id?: string; output?: string } | undefined;
      return item?.type === "function_call_output"
        ? [{ callId: item.call_id, output: item.output ?? "" }]
        : [];
    });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessions.length = 0;
  sockets.length = 0;
});

async function setup() {
  vi.stubGlobal("WebSocket", Provider);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer " + key,
    );
    if (init.body instanceof FormData) {
      sessions.push(JSON.parse(String(init.body.get("session"))));
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    }
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    const { session } = JSON.parse(String(init.body));
    sessions.push(session);
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const projects: Record<string, string> = {
    t1: "p1",
    t2: "p1",
    other: "p1",
  };
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: key },
    agentSkillIds: ["flux"],
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          projectId:
            threadId === "foreign" ? "p2" : (projects[threadId] ?? "p1"),
        }),
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({
            id,
            projectId: id === "foreign" ? "p2" : (projects[id] ?? "p1"),
          }),
        ),
    }),
  });
  plugin(host.bb);
  const h = host.harness;
  const rpc = h.behavior.callRpc;
  let current = { ...defaultPreferences };
  const A = await createMap(h, "t1", "A");
  const B = await createMap(h, "t2", "B");
  const seed = async (thread: string, boardId: string, title: string) =>
    board.parse(
      await rpc("patch", {
        thread,
        board: boardId,
        edit: {
          rev: 0,
          nodes: [
            {
              id: "seed",
              kind: "service",
              title,
              color: "ice",
              x: 0,
              y: 0,
            },
          ],
        },
      }),
    );
  await seed("t1", A.id, "A seed");
  await seed("t2", B.id, "B seed SECRET_B_9281");
  async function open(
    thread: string,
    trace?: { board: string; panel: string; session: string },
  ) {
    const client = await h.behavior.experimental_openWebSocket(
      "/conversation?" +
        new URLSearchParams(voiceChoice(current)).toString() +
        (thread ? "&thread=" + thread : ""),
    );
    await client.receive(
      JSON.stringify({
        ...JSON.parse(offer),
        ...(trace ? { trace: { ...trace, call: crypto.randomUUID() } } : {}),
      }),
    );
    await setImmediate();
    if (!client.closeCalls.length) {
      expect(JSON.parse(String(client.sent[0]))).toEqual({
        type: "answer",
        sdp: "test-answer",
      });
      await client.receive(connected);
      sockets.at(-1)!.onopen!();
    }
    return client;
  }
  return {
    h,
    bb: host.bb,
    rpc,
    A,
    B,
    open,
    async choose(
      model: "gpt-realtime-2.1" | "gpt-live-1.2",
      mode: "audio" | "canvas" | "agents",
    ) {
      const saved = {
        ...defaultPreferences,
        model,
        mode,
        snapshots: true,
      };
      current = saved;
      await rpc("saveVoiceSettings", saved);
      return saved;
    },
  };
}

function panelNodes(nodes: object[] = []) {
  return nodes.map((value) => {
    const { placement, ...node } = value as {
      placement?: { x?: number; y?: number };
      [key: string]: unknown;
    };
    return {
      ...node,
      ...(placement && typeof placement.x === "number"
        ? { x: placement.x, y: placement.y }
        : {}),
    };
  });
}

function emitTool(
  api: Provider,
  live: boolean,
  calls: { name: string; callId: string; args: object }[],
  sequence: number,
) {
  if (live) {
    const id = "d" + sequence;
    api.emit("response.event", {
      delegation_id: id,
      event_id: "created" + sequence,
      event: { type: "response.created", response: { id: "r" + sequence } },
    });
    for (const [i, call] of calls.entries())
      api.emit("response.event", {
        delegation_id: id,
        event_id: "item" + sequence + i,
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            name: call.name,
            call_id: call.callId,
            arguments: JSON.stringify(call.args),
          },
        },
      });
    api.emit("response.event", {
      delegation_id: id,
      event_id: "done" + sequence,
      event: {
        type: "response.completed",
        response: { id: "r" + sequence, status: "completed" },
      },
    });
  } else {
    api.emit("response.created", { response: { id: "r" + sequence } });
    for (const call of calls)
      api.emit("response.output_item.done", {
        response_id: "r" + sequence,
        item: {
          type: "function_call",
          name: call.name,
          call_id: call.callId,
          arguments: JSON.stringify(call.args),
        },
      });
    api.emit("response.done", {
      response: { id: "r" + sequence, status: "completed" },
    });
  }
}

async function outputsAfter(api: Provider, previous: number, count: number) {
  await vi.waitFor(() =>
    expect(api.outputs().length).toBeGreaterThanOrEqual(previous + count),
  );
  return api.outputs().slice(previous);
}

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "voice %s / %s declares board tools and reaches another map through saved data",
  async (model, mode) => {
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, mode);
      const client = await open("t1");
      const live = model === "gpt-live-1.2";
      const api = sockets[0];
      const session = sessions.at(-1) as {
        instructions?: string;
        delegation?: { responses: { instructions: string; tools: object[] } };
        tools?: object[];
      };
      const tools = (
        live ? session.delegation!.responses.tools : session.tools!
      ) as {
        name: string;
        parameters: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }[];
      const instructions = live
        ? session.delegation!.responses.instructions
        : session.instructions!;
      expect(instructions).toContain("boardId");
      const canvasTool = tools.find((t) => t.name === "canvas")!;
      expect(canvasTool.parameters.properties).toHaveProperty("boardId");
      expect(canvasTool.parameters.required).toContain("boardId");
      expect(canvasTool.parameters.properties.action).toBeTruthy();
      expect(JSON.stringify(canvasTool.parameters)).toContain('"list"');
      for (const name of [
        "edit_graph",
        "update_objects",
        "annotate",
        "draw_vector",
        "organize",
        "memory",
        "tasks",
      ]) {
        if (name === "tasks" && mode === "canvas") continue;
        const tool = tools.find((t) => t.name === name);
        if (!tool) continue;
        expect(tool.parameters.properties).toHaveProperty("boardId");
        expect(tool.parameters.required).toContain("boardId");
        if (!["memory", "tasks"].includes(name)) {
          expect(tool.parameters.properties).toHaveProperty("rev");
          expect(tool.parameters.required).toContain("rev");
        }
      }
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      const commands = () =>
        client.sent
          .map((s) => JSON.parse(String(s)))
          .filter((m) => m.type === "command");
      let seq = 0;
      let seen = 0;
      // list works without panel dispatch.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "list",
            args: { action: "list", boardId: A.id, targets: [], option: "" },
          },
        ],
        ++seq,
      );
      let out = await outputsAfter(api, seen, 1);
      seen += 1;
      const parsed = JSON.parse(out[0].output);
      expect(parsed.ok).toBe(true);
      expect(parsed.boards).toHaveLength(2);
      expect(parsed.boards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: A.id, selected: true }),
          expect.objectContaining({ id: B.id, selected: false }),
        ]),
      );
      expect(out[0].output).not.toContain("thumbnail");
      expect(out[0].output).not.toContain("SECRET_B_9281");
      expect(out[0].output).not.toContain('"seed"');
      for (const entry of parsed.boards as Record<string, unknown>[])
        expect(entry).not.toHaveProperty("thumbnail");
      expect(commands()).toHaveLength(0);

      // Inspect B through saved data: marker comes from the saved scene.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "inspectB",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        ++seq,
      );
      out = await outputsAfter(api, seen, 1);
      seen += 1;
      const inspectText = out[0].output;
      expect(JSON.parse(inspectText)).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 1,
      });
      expect(inspectText).toContain("SECRET_B_9281");
      expect(commands()).toHaveLength(0);

      // Snapshots of a hidden map are refused and never request a panel image.
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "snapB",
            args: {
              action: "snapshot",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        ++seq,
      );
      out = await outputsAfter(api, seen, 1);
      seen += 1;
      expect(JSON.parse(out[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/visible panel/),
      });
      expect(commands()).toHaveLength(0);

      // A and B edits in one response use the same local node ID and revision;
      // A goes to the panel, B to saved data, with separate results.
      emitTool(
        api,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA",
            args: {
              boardId: A.id,
              rev: 1,
              nodes: [
                {
                  id: "same",
                  template: "service",
                  title: "A same",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
          {
            name: "edit_graph",
            callId: "editB",
            args: {
              boardId: B.id,
              rev: 1,
              nodes: [
                {
                  id: "same",
                  template: "service",
                  title: "B same",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
        ],
        ++seq,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const command = commands()[0];
      // The fake panel applies the received command content before acknowledging.
      const appliedA = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const graphA = command.command as {
        action: string;
        edit: {
          nodes?: object[];
          links?: object[];
          drop?: string[];
          move?: object[];
        };
      };
      expect(graphA.action).toBe("graph");
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: appliedA.rev,
          ...(graphA.edit.nodes?.length
            ? { nodes: panelNodes(graphA.edit.nodes) }
            : {}),
          ...(graphA.edit.links?.length ? { links: graphA.edit.links } : {}),
          ...(graphA.edit.drop?.length ? { drop: graphA.edit.drop } : {}),
          ...(graphA.edit.move?.length ? { move: graphA.edit.move } : {}),
        },
      });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          text: JSON.stringify({
            ok: true,
            boardId: A.id,
            rev: appliedA.rev + 1,
          }),
        }),
      );
      out = await outputsAfter(api, seen, 2);
      seen += 2;
      const byCall = new Map(out.map((o) => [o.callId, o.output]));
      expect(JSON.parse(byCall.get("editA")!)).toMatchObject({
        ok: true,
        boardId: A.id,
        rev: 2,
      });
      expect(JSON.parse(byCall.get("editB")!)).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 2,
      });
      const sceneA = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const sceneB = board.parse(
        await rpc("read", { thread: "t1", board: B.id }),
      );
      expect(sceneA.nodes.map((n) => n.title)).toContain("A same");
      expect(sceneB.nodes.map((n) => n.title)).toContain("B same");
      expect(sceneA.nodes.map((n) => n.title)).not.toContain("B same");
      expect(sceneB.nodes.map((n) => n.title)).not.toContain("A same");

      // A B failure stays independent from A's dispatch in the same response.
      emitTool(
        api,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA2",
            args: {
              boardId: A.id,
              rev: 2,
              nodes: [
                {
                  id: "second",
                  template: "service",
                  title: "A second",
                  placement: { x: 200, y: 40 },
                },
              ],
            },
          },
          {
            name: "update_objects",
            callId: "badB",
            args: {
              boardId: B.id,
              rev: 2,
              objects: [{ id: "missing", title: "bad" }],
            },
          },
        ],
        ++seq,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(2));
      const secondCommand = commands()[1];
      const appliedA2 = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const graphA2 = secondCommand.command as {
        action: string;
        edit: { nodes?: object[] };
      };
      expect(graphA2.action).toBe("graph");
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: appliedA2.rev,
          ...(graphA2.edit.nodes?.length
            ? { nodes: panelNodes(graphA2.edit.nodes) }
            : {}),
        },
      });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: secondCommand.id,
          text: JSON.stringify({
            ok: true,
            boardId: A.id,
            rev: appliedA2.rev + 1,
          }),
        }),
      );
      out = await outputsAfter(api, seen, 2);
      seen += 2;
      const byCall2 = new Map(out.map((o) => [o.callId, o.output]));
      expect(JSON.parse(byCall2.get("editA2")!)).toMatchObject({ ok: true });
      expect(JSON.parse(byCall2.get("badB")!)).toMatchObject({
        ok: false,
        error: expect.any(String),
      });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "voice %s B requests do not leak into A's recording and thread identity is required even without recording",
  async (model) => {
    const live = model === "gpt-live-1.2";
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, "canvas");
      // Missing thread identity closes before reaching the provider.
      const missing = await h.behavior.experimental_openWebSocket(
        "/conversation?" +
          new URLSearchParams(
            voiceChoice({
              ...defaultPreferences,
              model,
              mode: "canvas",
              snapshots: true,
            }),
          ),
      );
      await missing.receive(offer);
      await setImmediate();
      expect(missing.closeCalls).toHaveLength(1);
      expect(sockets).toHaveLength(0);

      const panel = crypto.randomUUID();
      const trace = recording.parse(
        await rpc("startTrace", { thread: "t1", board: A.id, panel }),
      );
      const client = await open("t1", trace);
      const api = sockets[0];
      const commands = () =>
        client.sent
          .map((s) => JSON.parse(String(s)))
          .filter((m) => m.type === "command");
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      emitTool(
        api,
        live,
        [
          {
            name: "canvas",
            callId: "b-inspect",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
          {
            name: "edit_graph",
            callId: "b-edit",
            args: {
              boardId: B.id,
              rev: 1,
              nodes: [
                {
                  id: "hidden",
                  template: "service",
                  title: "SECRET_B_PAYLOAD_4411",
                  placement: { x: 0, y: 0 },
                },
              ],
            },
          },
          {
            name: "canvas",
            callId: "a-list",
            args: { action: "list", boardId: A.id, targets: [], option: "" },
          },
          {
            name: "edit_graph",
            callId: "a-edit",
            args: {
              boardId: A.id,
              rev: 1,
              nodes: [
                {
                  id: "visible",
                  template: "service",
                  title: "A_CONTROL_MARKER_5512",
                  placement: { x: 0, y: 0 },
                },
              ],
            },
          },
        ],
        1,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const visibleCommand = commands()[0];
      const appliedVisible = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const visibleGraph = visibleCommand.command as {
        action: string;
        edit: { nodes?: object[] };
      };
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: appliedVisible.rev,
          ...(visibleGraph.edit.nodes?.length
            ? { nodes: panelNodes(visibleGraph.edit.nodes) }
            : {}),
        },
      });
      await client.receive(
        JSON.stringify({
          type: "result",
          id: visibleCommand.id,
          text: JSON.stringify({
            ok: true,
            boardId: A.id,
            rev: appliedVisible.rev + 1,
          }),
        }),
      );
      const out = await outputsAfter(api, 0, 4);
      const byCall = new Map(out.map((o) => [o.callId, o.output]));
      expect(JSON.parse(byCall.get("b-inspect")!)).toMatchObject({
        ok: true,
        boardId: B.id,
      });
      expect(JSON.parse(byCall.get("b-edit")!)).toMatchObject({
        ok: true,
        boardId: B.id,
      });
      expect(JSON.parse(byCall.get("a-list")!)).toMatchObject({ ok: true });
      expect(JSON.parse(byCall.get("a-edit")!)).toMatchObject({
        ok: true,
        boardId: A.id,
      });
      // A context from another map never enters A's active recording.
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 2,
          text: JSON.stringify({
            boardId: B.id,
            sceneRevision: 2,
            marker: "SECRET_VIEW_B_MARKER_8821",
          }),
        }),
      );
      await client.close();
      await rpc("stopTrace", {
        thread: "t1",
        board: A.id,
        session: trace.session,
      });
      const rows = traceRow.array().parse(
        await rpc("trace", {
          thread: "t1",
          board: A.id,
          session: trace.session,
        }),
      );
      const detail = await Promise.all(
        rows.map((r) =>
          rpc("traceEvent", {
            thread: "t1",
            board: A.id,
            session: trace.session,
            seq: r.seq,
          }),
        ),
      );
      const raw = JSON.stringify(detail);
      expect(raw).toContain("A_CONTROL_MARKER_5512");
      expect(raw).not.toContain("SECRET_VIEW_B_MARKER_8821");
      expect(raw).not.toContain("SECRET_B");
      expect(raw).not.toContain("SECRET_B_PAYLOAD_4411");
      expect(raw).not.toContain(B.id);
      expect(raw).not.toContain("b-inspect");
      expect(raw).not.toContain("b-edit");
      // A foreign-project thread identity cannot reach B either.
      const foreign = await h.behavior.experimental_openWebSocket(
        "/conversation?" +
          new URLSearchParams(
            voiceChoice({
              ...defaultPreferences,
              model,
              mode: "canvas",
              snapshots: true,
            }),
          ).toString() +
          "&thread=foreign",
      );
      await foreign.receive(offer);
      await setImmediate();
      expect(foreign.closeCalls).toHaveLength(0);
      expect(JSON.parse(String(foreign.sent[0]))).toMatchObject({
        type: "answer",
      });
      await foreign.receive(connected);
      const foreignApi = sockets.at(-1)!;
      foreignApi.onopen!();
      await foreign.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      emitTool(
        foreignApi,
        live,
        [
          {
            name: "canvas",
            callId: "foreignB",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        2,
      );
      const foreignOut = await outputsAfter(foreignApi, 0, 1);
      expect(JSON.parse(foreignOut[0].output)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/unavailable/),
      });
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("combined voice edits on a hidden map keep all marks, graph changes and revision conflicts", async () => {
  const { h, rpc, A, B, choose, open } = await setup();
  try {
    await choose("gpt-realtime-2.1", "canvas");
    const client = await open("t1");
    const api = sockets[0];
    await client.receive(
      JSON.stringify({
        type: "view",
        version: 1,
        text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
      }),
    );
    const ring = (target: string) => ({
      kind: "ring",
      target,
      color: "#FF0000",
      shape: "hand",
      style: { width: 5 },
    });
    const sceneB = async () =>
      board.parse(await rpc("read", { thread: "t1", board: B.id }));
    let seq = 0;
    let seen = 0;
    const runCalls = async (
      calls: { name: string; callId: string; args: object }[],
      count: number,
    ) => {
      emitTool(api, false, calls, ++seq);
      const outputs = await outputsAfter(api, seen, count);
      seen += count;
      return new Map(
        outputs.map((output) => [
          output.callId,
          JSON.parse(output.output) as {
            ok: boolean;
            error?: string;
            rev?: number;
          },
        ]),
      );
    };

    // Two annotations on the same map/base are merged and both saved.
    const marks = await runCalls(
      [
        {
          name: "annotate",
          callId: "m1",
          args: {
            action: "put",
            groups: ["g1"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 1,
          },
        },
        {
          name: "annotate",
          callId: "m2",
          args: {
            action: "put",
            groups: ["g2"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 1,
          },
        },
      ],
      2,
    );
    expect(marks.get("m1")).toMatchObject({ ok: true, rev: 2 });
    expect(marks.get("m2")).toMatchObject({ ok: true, rev: 2 });
    let current = await sceneB();
    expect(current.rev).toBe(2);
    expect(current.annotations?.map((a) => a.id).sort()).toEqual(["g1", "g2"]);

    // A graph edit and an annotation in the same response are planned together.
    const combined = await runCalls(
      [
        {
          name: "edit_graph",
          callId: "g1",
          args: {
            boardId: B.id,
            rev: 2,
            nodes: [
              {
                id: "extra",
                template: "service",
                title: "Extra",
                placement: { x: 80, y: 80 },
              },
            ],
          },
        },
        {
          name: "annotate",
          callId: "g2",
          args: {
            action: "put",
            groups: ["g3"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 2,
          },
        },
      ],
      2,
    );
    expect(combined.get("g1")).toMatchObject({ ok: true, rev: 3 });
    expect(combined.get("g2")).toMatchObject({ ok: true, rev: 3 });
    current = await sceneB();
    expect(current.rev).toBe(3);
    const extra = current.nodes.find((node) => node.title === "Extra")!;
    expect(extra).toBeTruthy();
    expect(current.annotations?.map((a) => a.id).sort()).toEqual([
      "g1",
      "g2",
      "g3",
    ]);

    // A failure in one merged operation writes nothing at all.
    const refused = await runCalls(
      [
        {
          name: "annotate",
          callId: "bad1",
          args: {
            action: "put",
            groups: ["g4"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 3,
          },
        },
        {
          name: "annotate",
          callId: "bad2",
          args: {
            action: "put",
            groups: ["g5"],
            parts: [ring("missing")],
            boardId: B.id,
            rev: 3,
          },
        },
      ],
      2,
    );
    expect(refused.get("bad1")?.ok).toBe(false);
    expect(refused.get("bad2")?.ok).toBe(false);
    expect(refused.get("bad2")?.error).toBeTruthy();
    current = await sceneB();
    expect(current.rev).toBe(3);
    expect(current.annotations?.map((a) => a.id).sort()).toEqual([
      "g1",
      "g2",
      "g3",
    ]);

    // Temporary drawings are not saved on a hidden map; a mixed group fails
    // atomically without writing the saved mark, revision or history.
    const historyBeforeMixed = (await rpc("changes", {
      thread: "t1",
      board: B.id,
    })) as unknown[];
    const mixed = await runCalls(
      [
        {
          name: "annotate",
          callId: "mixed-saved",
          args: {
            action: "put",
            groups: ["g6"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 3,
          },
        },
        {
          name: "annotate",
          callId: "mixed-temp",
          args: {
            action: "put",
            groups: ["g7"],
            parts: [ring("seed")],
            temporary: true,
            boardId: B.id,
            rev: 3,
          },
        },
      ],
      2,
    );
    expect(mixed.get("mixed-saved")?.ok).toBe(false);
    expect(mixed.get("mixed-temp")?.ok).toBe(false);
    expect(mixed.get("mixed-saved")?.error).toMatch(/Temporary/);
    expect(mixed.get("mixed-temp")?.error).toMatch(/Temporary/);
    current = await sceneB();
    expect(current.rev).toBe(3);
    expect(current.annotations?.map((a) => a.id).sort()).toEqual([
      "g1",
      "g2",
      "g3",
    ]);
    expect(
      (await rpc("changes", { thread: "t1", board: B.id })) as unknown[],
    ).toHaveLength(historyBeforeMixed.length);

    // Clear only affects temporary drawings; on a hidden map it is rejected
    // with the whole merged group, including a saved put.
    const clearMixed = await runCalls(
      [
        {
          name: "annotate",
          callId: "clear-saved",
          args: {
            action: "put",
            groups: ["g8"],
            parts: [ring("seed")],
            boardId: B.id,
            rev: 3,
          },
        },
        {
          name: "annotate",
          callId: "clear-temp",
          args: {
            action: "clear",
            groups: [],
            parts: [],
            boardId: B.id,
            rev: 3,
          },
        },
      ],
      2,
    );
    expect(clearMixed.get("clear-saved")?.ok).toBe(false);
    expect(clearMixed.get("clear-temp")?.ok).toBe(false);
    expect(clearMixed.get("clear-saved")?.error).toMatch(/Temporary|clear/);
    expect(clearMixed.get("clear-temp")?.error).toMatch(/Temporary|clear/);
    current = await sceneB();
    expect(current.rev).toBe(3);
    expect(current.annotations?.map((a) => a.id).sort()).toEqual([
      "g1",
      "g2",
      "g3",
    ]);
    expect(
      (await rpc("changes", { thread: "t1", board: B.id })) as unknown[],
    ).toHaveLength(historyBeforeMixed.length);

    // A concurrent change to another field is merged on the observed base.
    const changesBefore = (await rpc("changes", {
      thread: "t1",
      board: B.id,
    })) as { rev: number }[];
    await rpc("patch", {
      thread: "t1",
      board: B.id,
      edit: { rev: 3, move: [{ id: extra.id, x: 100, y: 100 }] },
    });
    const merged = await runCalls(
      [
        {
          name: "update_objects",
          callId: "merge",
          args: {
            boardId: B.id,
            rev: 3,
            objects: [{ id: extra.id, title: "Voice renamed" }],
          },
        },
      ],
      1,
    );
    expect(merged.get("merge")).toMatchObject({ ok: true, rev: 5 });
    current = await sceneB();
    const renamed = current.nodes.find((node) => node.id === extra.id)!;
    expect(renamed).toMatchObject({
      title: "Voice renamed",
      x: 100,
      y: 100,
    });
    expect(
      (await rpc("changes", { thread: "t1", board: B.id })) as unknown[],
    ).toHaveLength(changesBefore.length + 2);

    // A conflicting field change is rejected without overwriting the winner.
    await rpc("patch", {
      thread: "t1",
      board: B.id,
      edit: { rev: 5, nodes: [{ ...renamed, title: "Concurrent title" }] },
    });
    const beforeConflict = (await rpc("changes", {
      thread: "t1",
      board: B.id,
    })) as unknown[];
    const conflict = await runCalls(
      [
        {
          name: "update_objects",
          callId: "conflict",
          args: {
            boardId: B.id,
            rev: 5,
            objects: [{ id: extra.id, title: "Voice conflict" }],
          },
        },
      ],
      1,
    );
    expect(conflict.get("conflict")?.ok).toBe(false);
    expect(conflict.get("conflict")?.error).toMatch(/changed|Conflict/);
    current = await sceneB();
    expect(current.rev).toBe(6);
    expect(current.nodes.find((node) => node.id === extra.id)?.title).toBe(
      "Concurrent title",
    );
    expect(
      (await rpc("changes", { thread: "t1", board: B.id })) as unknown[],
    ).toHaveLength(beforeConflict.length);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "voice %s review on a hidden map checks the requested branch without switching the panel",
  async (model) => {
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, "canvas");
      await rpc("patch", {
        thread: "t1",
        board: B.id,
        edit: {
          rev: 1,
          nodes: [
            {
              id: "area",
              kind: "service",
              title: "Area",
              color: "ice",
              x: 300,
              y: 0,
            },
            {
              id: "leaf",
              kind: "service",
              title: "Leaf",
              color: "ice",
              x: 320,
              y: 20,
              parent: "area",
            },
          ],
        },
      });
      const client = await open("t1");
      const live = model === "gpt-live-1.2";
      const api = sockets[0];
      const commands = () =>
        client.sent
          .map((s) => JSON.parse(String(s)))
          .filter((m) => m.type === "command");
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      const call = async (
        callId: string,
        targets: string[],
        sequence: number,
      ) => {
        emitTool(
          api,
          live,
          [
            {
              name: "canvas",
              callId,
              args: {
                action: "review",
                boardId: B.id,
                targets,
                option: "",
              },
            },
          ],
          sequence,
        );
        const out = await outputsAfter(api, sequence - 1, 1);
        return JSON.parse(out[0].output) as {
          ok: boolean;
          error?: string;
          layout?: { level: string | null };
        };
      };
      const root = await call("review-root", [], 1);
      expect(root).toMatchObject({ ok: true, layout: { level: null } });
      const child = await call("review-child", ["area"], 2);
      expect(child).toMatchObject({ ok: true, layout: { level: "area" } });
      expect(child.layout?.level).not.toBe(root.layout?.level);
      const missing = await call("review-missing", ["missing"], 3);
      expect(missing).toMatchObject({
        ok: false,
        error: expect.stringMatching(/Choose one visible child level/),
      });
      expect(commands()).toHaveLength(0);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each([
  ["gpt-realtime-2.1", "canvas"],
  ["gpt-realtime-2.1", "agents"],
  ["gpt-live-1.2", "canvas"],
  ["gpt-live-1.2", "agents"],
] as const)(
  "voice %s / %s keeps two panels and their recording independent while reaching another map",
  async (model, mode) => {
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, mode);
      const live = model === "gpt-live-1.2";
      const rec = recording.parse(
        await rpc("startTrace", {
          thread: "t1",
          board: A.id,
          panel: crypto.randomUUID(),
        }),
      );
      const first = await open("t1", rec);
      const second = await open("t2");
      const api1 = sockets[0];
      const api2 = sockets[1];
      await first.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      await second.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: B.id, sceneRevision: 1 }),
        }),
      );
      const commands = (client: { sent: readonly unknown[] }) =>
        client.sent
          .map((s) => JSON.parse(String(s)) as { type?: string })
          .filter((m) => m.type === "command");
      const ring = (target: string) => ({
        kind: "ring",
        target,
        color: "#FF0000",
        shape: "hand",
        style: { width: 5 },
      });
      let seen1 = 0;
      const outputs1 = async (count: number) => {
        const out = await outputsAfter(api1, seen1, count);
        seen1 += count;
        return new Map(out.map((o) => [o.callId, JSON.parse(o.output)]));
      };
      // One response edits A and B with the same local ID/rev; B calls are
      // grouped together before mergeChanges while A goes to its own panel.
      emitTool(
        api1,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA",
            args: {
              boardId: A.id,
              rev: 1,
              nodes: [
                {
                  id: "shared",
                  template: "service",
                  title: "A from panel 1",
                  placement: { x: 40, y: 40 },
                },
              ],
            },
          },
          {
            name: "edit_graph",
            callId: "editB",
            args: {
              boardId: B.id,
              rev: 1,
              nodes: [
                {
                  id: "shared",
                  template: "service",
                  title: "B from panel 1",
                  placement: { x: 0, y: 0 },
                },
              ],
            },
          },
          {
            name: "annotate",
            callId: "markB",
            args: {
              action: "put",
              groups: ["ring-b"],
              parts: [ring("seed")],
              boardId: B.id,
              rev: 1,
            },
          },
        ],
        1,
      );
      await vi.waitFor(() => expect(commands(first)).toHaveLength(1));
      expect(commands(second)).toHaveLength(0);
      const command = commands(first)[0] as {
        id: string;
        command: {
          action: string;
          edit: { nodes?: object[] };
        };
      };
      const appliedA = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      expect(command.command.action).toBe("graph");
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: appliedA.rev,
          ...(command.command.edit.nodes?.length
            ? { nodes: panelNodes(command.command.edit.nodes) }
            : {}),
        },
      });
      await first.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          text: JSON.stringify({
            ok: true,
            boardId: A.id,
            rev: appliedA.rev + 1,
          }),
        }),
      );
      const combined = await outputs1(3);
      expect(combined.get("editA")).toMatchObject({
        ok: true,
        boardId: A.id,
        rev: 2,
      });
      expect(combined.get("editB")).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 2,
      });
      expect(combined.get("markB")).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 2,
      });
      expect(commands(second)).toHaveLength(0);
      const sceneA = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      const sceneB = board.parse(
        await rpc("read", { thread: "t2", board: B.id }),
      );
      expect(
        sceneA.nodes.find((n) => n.title === "A from panel 1"),
      ).toBeTruthy();
      expect(sceneA.annotations).toBeUndefined();
      expect(
        sceneB.nodes.find((n) => n.title === "B from panel 1"),
      ).toBeTruthy();
      expect(sceneB.annotations?.map((a) => a.id)).toEqual(["ring-b"]);
      // A B failure stays separate from A's panel edit in one response.
      emitTool(
        api1,
        live,
        [
          {
            name: "edit_graph",
            callId: "editA2",
            args: {
              boardId: A.id,
              rev: 2,
              nodes: [
                {
                  id: "second",
                  template: "service",
                  title: "A second",
                  placement: { x: 200, y: 40 },
                },
              ],
            },
          },
          {
            name: "update_objects",
            callId: "badB",
            args: {
              boardId: B.id,
              rev: 2,
              objects: [{ id: "missing", title: "bad" }],
            },
          },
        ],
        2,
      );
      await vi.waitFor(() => expect(commands(first)).toHaveLength(2));
      const secondCommand = commands(first)[1] as {
        id: string;
        command: { action: string; edit: { nodes?: object[] } };
      };
      const appliedA2 = board.parse(
        await rpc("read", { thread: "t1", board: A.id }),
      );
      expect(secondCommand.command.action).toBe("graph");
      await rpc("patch", {
        thread: "t1",
        board: A.id,
        edit: {
          rev: appliedA2.rev,
          ...(secondCommand.command.edit.nodes?.length
            ? { nodes: panelNodes(secondCommand.command.edit.nodes) }
            : {}),
        },
      });
      await first.receive(
        JSON.stringify({
          type: "result",
          id: secondCommand.id,
          text: JSON.stringify({
            ok: true,
            boardId: A.id,
            rev: appliedA2.rev + 1,
          }),
        }),
      );
      const split = await outputs1(2);
      expect(split.get("editA2")).toMatchObject({
        ok: true,
        boardId: A.id,
        rev: 3,
      });
      expect(split.get("badB")).toMatchObject({
        ok: false,
        error: expect.any(String),
      });
      expect(commands(second)).toHaveLength(0);
      // A snapshot request for hidden B never reaches either panel.
      emitTool(
        api1,
        live,
        [
          {
            name: "canvas",
            callId: "snapB",
            args: {
              action: "snapshot",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        3,
      );
      const snap = await outputs1(1);
      expect(snap.get("snapB")).toMatchObject({
        ok: false,
        error: expect.stringMatching(/visible panel/),
      });
      expect(commands(first)).toHaveLength(2);
      expect(commands(second)).toHaveLength(0);
      // Panel 2 still inspects its own map without seeing panel 1's command stream.
      emitTool(
        api2,
        live,
        [
          {
            name: "canvas",
            callId: "inspectB2",
            args: {
              action: "inspect",
              boardId: B.id,
              targets: [],
              option: "",
            },
          },
        ],
        1,
      );
      await vi.waitFor(() => expect(commands(second)).toHaveLength(1));
      const secondCommandB = commands(second)[0] as {
        id: string;
        boardId?: string;
      };
      expect(secondCommandB).toMatchObject({ boardId: B.id });
      expect(commands(first)).toHaveLength(2);
      await second.receive(
        JSON.stringify({
          type: "result",
          id: secondCommandB.id,
          text: JSON.stringify({ ok: true, boardId: B.id, rev: 2 }),
        }),
      );
      const secondInspect = await outputsAfter(api2, 0, 1);
      expect(JSON.parse(secondInspect[0].output)).toMatchObject({
        ok: true,
        boardId: B.id,
        rev: 2,
      });
      // Panel 1's recording never receives B's raw data.
      const rows = JSON.stringify(
        await rpc("trace", {
          thread: "t1",
          board: A.id,
          session: rec.session,
        }),
      );
      expect(rows).not.toContain("SECRET_B_9281");
      expect(rows).not.toContain("B from panel 1");
      await rpc("stopTrace", {
        thread: "t1",
        board: A.id,
        session: rec.session,
      });
      await first.close();
      await second.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(["open", "new"] as const)(
  "voice %s stops writing A transcripts after the thread leaves and its owner can stop without reading unbound Sessions",
  async (action) => {
    const { h, bb, rpc, A, B, open } = await setup();
    try {
      const panel = crypto.randomUUID();
      const trace = recording.parse(
        await rpc("startTrace", { thread: "t1", board: A.id, panel }),
      );
      const client = await open("t1", trace);
      const api = sockets[0];
      const beforeMarker = "BEFORE_LEAVE_TRANSCRIPT_" + action + "_61";
      const afterMarker = "AFTER_LEAVE_TRANSCRIPT_" + action + "_93";
      api.emit("session.input_transcript.delta", {
        event_id: "before-" + action,
        item_id: "i1",
        response_id: "r1",
        start_ms: 1,
        end_ms: 2,
        delta: beforeMarker,
      });
      const bodies = () =>
        (
          bb.storage
            .database()
            .prepare("SELECT body FROM trace_events WHERE session=?")
            .all(trace.session) as { body: string }[]
        )
          .map((row) => row.body)
          .join("\n");
      await vi.waitFor(() => expect(bodies()).toContain(beforeMarker));
      const panel2 = crypto.randomUUID();
      const snapshot = (await rpc("boardState", {
        thread: "t1",
        panel: panel2,
      })) as { lease: number };
      await rpc("confirmPanel", {
        thread: "t1",
        panel: panel2,
        lease: snapshot.lease,
      });
      const target =
        action === "open"
          ? (
              (await rpc("openBoard", {
                thread: "t1",
                board: B.id,
                generation: 1,
                panel: panel2,
              })) as { id: string }
            ).id
          : (
              (await rpc("createBoard", {
                thread: "t1",
                name: "New target",
                generation: 1,
                panel: panel2,
              })) as { id: string }
            ).id;
      expect(await rpc("boardFor", "t1")).toBe(target);
      // The moved thread cannot read the unbound map's Sessions.
      await expect(
        rpc("sessions", { thread: "t1", board: A.id }),
      ).rejects.toThrow(/Select this map/);
      api.emit("session.input_transcript.delta", {
        event_id: "after-" + action,
        item_id: "i2",
        response_id: "r2",
        start_ms: 3,
        end_ms: 4,
        delta: afterMarker,
      });
      await setImmediate();
      expect(bodies()).toContain(beforeMarker);
      expect(bodies()).not.toContain(afterMarker);
      // The owning panel can stop A without reading its unbound Sessions.
      await rpc("stopTrace", {
        thread: "t1",
        board: A.id,
        session: trace.session,
        panel,
      });
      expect(
        bb.storage
          .database()
          .prepare("SELECT ended FROM recordings WHERE id=?")
          .get(trace.session),
      ).toEqual({ ended: expect.any(Number) });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("voice call keeps late B transcripts out of A after returning to A and the ended recording does not block later Open/New", async () => {
  const { h, bb, rpc, A, B, open } = await setup();
  try {
    const panel = crypto.randomUUID();
    const trace = recording.parse(
      await rpc("startTrace", { thread: "t1", board: A.id, panel }),
    );
    const client = await open("t1", trace);
    const api = sockets[0];
    const bodies = () =>
      (
        bb.storage
          .database()
          .prepare("SELECT body FROM trace_events WHERE session=?")
          .all(trace.session) as { body: string }[]
      )
        .map((row) => row.body)
        .join("\n");
    const beforeMarker = "A_BEFORE_RETURN_6117";
    api.emit("session.input_transcript.delta", {
      event_id: "before",
      item_id: "i1",
      response_id: "r1",
      start_ms: 1,
      end_ms: 2,
      delta: beforeMarker,
    });
    await vi.waitFor(() => expect(bodies()).toContain(beforeMarker));
    const panel2 = crypto.randomUUID();
    const snapshot = (await rpc("boardState", {
      thread: "t1",
      panel: panel2,
    })) as { lease: number };
    await rpc("confirmPanel", {
      thread: "t1",
      panel: panel2,
      lease: snapshot.lease,
    });
    // Move the shared thread A -> B -> A through the real panel protocol.
    const toB = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel2,
      generation: 1,
    })) as { ticket: number | null };
    expect(toB.ticket).not.toBeNull();
    await rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 1,
      panel: panel2,
      ticket: toB.ticket,
    });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    const backA = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel2,
      generation: 2,
    })) as { ticket: number | null };
    expect(backA.ticket).not.toBeNull();
    await rpc("openBoard", {
      thread: "t1",
      board: A.id,
      generation: 2,
      panel: panel2,
      ticket: backA.ticket,
    });
    expect(await rpc("boardFor", "t1")).toBe(A.id);
    // A delayed transcript from the previous B view must not enter A.
    const lateMarker = "B_LATE_TRANSCRIPT_8827";
    api.emit("session.input_transcript.delta", {
      event_id: "late-b",
      item_id: "i2",
      response_id: "r2",
      start_ms: 3,
      end_ms: 4,
      delta: lateMarker,
    });
    await setImmediate();
    expect(bodies()).toContain(beforeMarker);
    expect(bodies()).not.toContain(lateMarker);
    await rpc("stopTrace", {
      thread: "t1",
      board: A.id,
      session: trace.session,
      panel,
    });
    expect(
      bb.storage
        .database()
        .prepare("SELECT ended FROM recordings WHERE id=?")
        .get(trace.session),
    ).toEqual({ ended: expect.any(Number) });
    // Sessions and selection are usable for later Open and New requests.
    expect(await rpc("sessions", { thread: "t1", board: A.id })).toMatchObject([
      { id: trace.session, ended: expect.any(Number), panel: null },
    ]);
    const openB = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel2,
      generation: 3,
    })) as { ticket: number | null };
    expect(openB.ticket).not.toBeNull();
    await rpc("openBoard", {
      thread: "t1",
      board: B.id,
      generation: 3,
      panel: panel2,
      ticket: openB.ticket,
    });
    expect(await rpc("boardFor", "t1")).toBe(B.id);
    const newMap = (await rpc("reserveBoardSwitch", {
      thread: "t1",
      panel: panel2,
      generation: 4,
    })) as { ticket: number | null };
    expect(newMap.ticket).not.toBeNull();
    const created = (await rpc("createBoard", {
      thread: "t1",
      name: "After call",
      generation: 4,
      panel: panel2,
      ticket: newMap.ticket,
    })) as { id: string };
    expect(await rpc("boardFor", "t1")).toBe(created.id);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(["gpt-realtime-2.1", "gpt-live-1.2"] as const)(
  "voice %s list returns only map metadata and does not block Delete",
  async (model) => {
    const { h, rpc, A, B, choose, open } = await setup();
    try {
      await choose(model, "canvas");
      const client = await open("t1");
      const api = sockets[0];
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 1,
          text: JSON.stringify({ boardId: A.id, sceneRevision: 1 }),
        }),
      );
      emitTool(
        api,
        model === "gpt-live-1.2",
        [
          {
            name: "canvas",
            callId: "list",
            args: { action: "list", boardId: A.id, targets: [], option: "" },
          },
        ],
        1,
      );
      const [out] = await outputsAfter(api, 0, 1);
      expect(out.output).toContain(B.id);
      expect(out.output).not.toContain("SECRET_B_9281");
      expect(out.output).not.toContain('"seed"');
      expect(out.output).not.toContain("thumbnail");
      await expect(
        rpc("deleteBoard", { thread: "t1", board: B.id }),
      ).resolves.toBeNull();
      expect((await rpc("boards", "t1")) as { id: string }[]).toEqual([
        expect.objectContaining({ id: A.id }),
      ]);
    } finally {
      await h.lifecycle.dispose();
    }
  },
);
