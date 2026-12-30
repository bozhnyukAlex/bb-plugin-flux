import { setImmediate } from "node:timers/promises";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { models, voicesFor } from "../../src/shared/conversation";
import {
  defaultPreferences,
  voiceChoice,
} from "../../src/shared/voice-settings";
import { createMap, threadSdk } from "../maps";

const sessions: object[] = [];
const offer = JSON.stringify({ type: "offer", sdp: "test-offer" });
const connected = JSON.stringify({ type: "connected" });
const key = "test-only-secret";
const path = "/conversation?model=gpt-realtime-2.1&voice=marin";
const sockets: Provider[] = [];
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
}

async function setup(secret = key) {
  vi.stubGlobal("WebSocket", Provider);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer " + key,
    );
    if (init.body instanceof FormData) {
      expect(url).toBe("https://api.openai.com/v1/realtime/calls");
      expect(init.body.get("sdp")).toBe("test-offer");
      sessions.push(JSON.parse(String(init.body.get("session"))));
      return new Response("test-answer", {
        headers: {
          Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
        },
      });
    }
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    const { session, transport } = JSON.parse(String(init.body));
    expect(transport).toEqual({ type: "webrtc", sdp: "test-offer" });
    sessions.push(session);
    return Response.json({
      session: { id: "live_test" },
      transport: { sdp: "test-answer" },
    });
  });
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: secret },
    sdk: threadSdk(),
  });
  plugin(host.bb);
  const h = host.harness;
  const { id: boardId } = await createMap(h, "map");
  return {
    ...h,
    boardId,
    async open(route: string) {
      const local = route.includes("thread=") ? route : route + "&thread=map";
      const client = await h.behavior.experimental_openWebSocket(local);
      await client.receive(offer);
      await setImmediate();
      if (!client.closeCalls.length) {
        expect(JSON.parse(String(client.sent[0]))).toEqual({
          type: "answer",
          sdp: "test-answer",
        });
        await client.receive(connected);
      }
      return client;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessions.length = 0;
  sockets.length = 0;
});

test("a missing key and unknown models fail before connecting", async () => {
  const h = await setup("");
  try {
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: false,
      preferences: defaultPreferences,
    });
    const missing = await h.open(path);
    expect(missing.sent.join("")).toContain("OpenAI API key");
    expect(missing.closeCalls).toHaveLength(1);
    const unknown = await h.open(path.replace("gpt-realtime-2.1", "other"));
    expect(unknown.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("rejects unknown and Live-only voices before connecting to Realtime", async () => {
  const h = await setup();
  try {
    for (const voice of ["yomna", "unknown"]) {
      const client = await h.open(path.replace("marin", voice));
      expect(client.closeCalls).toHaveLength(1);
    }
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "passes each built-in voice and Russian style instructions to %s",
  async (model) => {
    const h = await setup();
    try {
      const voices = voicesFor(model);
      expect(new Set(voices).size).toBe(model === "gpt-live-1.2" ? 48 : 10);
      for (const voice of voices) {
        await h.behavior.callRpc("saveVoiceSettings", {
          ...defaultPreferences,
          model,
          voices: { ...defaultPreferences.voices, [model]: voice },
        });
        const client = await h.open(
          "/conversation?model=" + model + "&voice=" + voice,
        );
        const api = sockets.at(-1)!;
        api.onopen!();
        expect(JSON.stringify(sessions.at(-1))).not.toContain('"name":"draw"');
        expect(sessions.at(-1)).toMatchObject({
          instructions: expect.stringMatching(
            /нейтральное литературное русское произношение.*короткие паузы/,
          ),
          audio: { output: { voice } },
        });
        await client.close();
      }
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test.each(models)(
  "attaches once to the negotiated %s session without relaying audio",
  async (model) => {
    const h = await setup();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model,
      });
      const client = await h.open(path.replace(models[0], model));
      const [api] = sockets;
      const live = model === models[1];
      expect(api.url).toBe(
        live
          ? "wss://api.openai.com/v1/live/sessions/live_test/attach"
          : "wss://api.openai.com/v1/realtime?call_id=rtc_test",
      );
      expect(api.init.headers.Authorization).toBe("Bearer " + key);
      expect(sessions[0]).toMatchObject({
        model,
        audio: { output: { voice: "marin" } },
      });
      expect(JSON.stringify(sessions[0])).not.toContain("format");
      expect(JSON.stringify(sessions[0])).not.toContain("gpt-transcribe");
      expect(JSON.stringify(sessions[0])).not.toContain("shared whiteboard");
      if (!live)
        expect(sessions[0]).toMatchObject({
          type: "realtime",
          audio: { input: { turn_detection: { interrupt_response: true } } },
        });
      expect(client.sent).toHaveLength(1);
      api.onopen!();
      api.emit("session.input_audio.delta", { delta: "ignored" });
      api.emit("session.output_audio.delta", { delta: "ignored" });
      api.emit("input_audio_buffer.speech_started");
      expect(client.sent.map((x) => JSON.parse(String(x)))).toEqual([
        { type: "answer", sdp: "test-answer" },
        { type: "ready" },
        { type: "interrupt" },
      ]);
      expect(api.sent).toEqual([]);
      await client.receive('{"type":"end"}');
      if (live) {
        expect(api.sent).toEqual([{ type: "session.close" }]);
        api.emit("session.closed");
      }
      expect(api.readyState).toBe(3);
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("aborts pending negotiation when the panel disconnects", async () => {
  const h = await setup();
  try {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      (_: string, init: RequestInit) =>
        new Promise((_, reject) => {
          signal = init.signal!;
          signal.addEventListener("abort", () => reject(signal!.reason));
        }),
    );
    const client = await h.behavior.experimental_openWebSocket(
      path + "&thread=map",
    );
    const pending = client.receive(offer);
    await vi.waitFor(() => expect(signal).toBeDefined());
    await client.close();
    await pending;
    expect(signal!.aborted).toBe(true);
    expect(sockets).toHaveLength(0);
    expect(client.sent).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("rejects a second offer without creating a second paid session", async () => {
  const h = await setup();
  try {
    const client = await h.open(path);
    await client.receive(offer);
    expect(sessions).toHaveLength(1);
    expect(sockets).toHaveLength(1);
    expect(client.closeCalls).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("HTTP errors never disclose the key or start a sideband", async () => {
  const h = await setup();
  try {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { error: { code: "invalid_api_key", message: key } },
        { status: 401 },
      ),
    );
    const client = await h.open(path);
    expect(client.sent.join("")).toContain("rejected");
    expect(client.sent.join("")).not.toContain(key);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  } finally {
    await h.lifecycle.dispose();
  }
});

test("provider failures are sanitized and never cause a second connection", async () => {
  const h = await setup();
  try {
    const client = await h.open(path);
    sockets[0].emit("error", {
      error: { code: "invalid_api_key", message: key },
    });
    expect(client.sent.join("")).toContain("rejected");
    expect(client.sent.join("")).not.toContain(key);
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)("an active %s call survives 30 minutes", async (model) => {
  const h = await setup();
  try {
    vi.useFakeTimers();
    const settings = { ...defaultPreferences, model };
    await h.behavior.callRpc("saveVoiceSettings", settings);
    const client = await h.open(
      "/conversation?" + new URLSearchParams(voiceChoice(settings)),
    );
    sockets[0].onopen!();
    for (let i = 0; i < 31; i++) {
      await client.receive(JSON.stringify({ type: "activity" }));
      vi.advanceTimersByTime(60000);
    }
    expect(client.closeCalls).toHaveLength(0);
    expect(sockets[0].readyState).toBe(1);
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("timeout and silence release the upstream socket", async () => {
  const h = await setup();
  try {
    vi.useFakeTimers();
    const first = await h.open(path);
    vi.advanceTimersByTime(16000);
    expect(first.closeCalls).toHaveLength(1);
    expect(sockets[0].readyState).toBe(3);
    const client = await h.open(path);
    sockets[1].onopen!();
    vi.advanceTimersByTime(299999);
    expect(client.closeCalls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(client.sent.join("")).toContain("5 minutes of silence");
    expect(client.closeCalls).toHaveLength(1);
    expect(sockets[1].readyState).toBe(3);
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each([true, false])(
  "returns a tool result before the next response (Live = %s)",
  async (live) => {
    const h = await setup();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model: live ? models[1] : models[0],
        mode: "agents",
        snapshots: true,
      });
      const client = await h.open(
        (live ? path.replace("gpt-realtime-2.1", "gpt-live-1.2") : path) +
          "&access=on-warning&work=agents",
      );
      const [api] = sockets;
      api.onopen!();
      const tools = [
        { name: "canvas" },
        {
          name: "edit_graph",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "update_objects",
          parameters: { type: "object", additionalProperties: false },
        },
        { name: "draw_vector" },
        { name: "annotate" },
        { name: "organize" },

        {
          name: "memory",
          parameters: { type: "object", additionalProperties: false },
        },
        {
          name: "tasks",
          parameters: { type: "object", additionalProperties: false },
        },
      ];
      const instructions = expect.stringMatching(
        /shared whiteboard.*first useful relationship.*materialId.*first picture/,
      );
      expect(sessions[0]).toMatchObject(
        live
          ? { instructions, delegation: { responses: { tools, instructions } } }
          : { tools, instructions },
      );
      await client.receive(
        JSON.stringify({
          type: "view",
          version: 7,
          text: JSON.stringify({ boardId: h.boardId, sceneRevision: 1 }),
        }),
      );
      expect(api.sent[0].type).toBe(
        live ? "session.thinking.append" : "conversation.item.create",
      );
      const emit = (type: string, fields: object) =>
        live
          ? api.emit("response.event", {
              delegation_id: "d",
              event_id: "event_" + type,
              event: { type, ...fields },
            })
          : api.emit(type, { ...fields, response_id: "r" });
      const command = { action: "snapshot", targets: [], option: "" };
      const png = "iVBORw0KGgo" + "A".repeat(2400000) + "=";
      emit("response.created", { response: { id: "r" } });
      for (let i = 0; i < 2; i++)
        emit("response.output_item.done", {
          item: {
            type: "function_call",
            name: "canvas",
            call_id: "read",
            arguments: JSON.stringify({ ...command, boardId: h.boardId }),
          },
        });
      expect(client.sent.length).toBe(2);
      emit(live ? "response.completed" : "response.done", {
        response: { id: "r", status: "completed", output: [] },
      });
      if (live) {
        // Replayed completion while the panel is still working.
        emit("response.completed", {
          response: { id: "r", status: "completed" },
        });
      }
      expect(client.sent.length).toBe(3);
      const msg = JSON.parse(String(client.sent[2]));
      expect(msg).toMatchObject({ type: "command", version: 7, command });
      await client.receive(
        JSON.stringify({ type: "result", id: "other", text: "invalid" }),
      );
      expect(api.sent.length).toBe(1);
      await client.receive(
        JSON.stringify({
          type: "result",
          id: msg.id,
          text: "ok",
          image: png,
        }),
      );
      const create = live ? "response.item.create" : "conversation.item.create";
      expect(api.sent.slice(1)).toMatchObject([
        {
          type: create,
          item: { type: "function_call_output", call_id: "read", output: "ok" },
        },
        {
          type: create,
          item: {
            type: "message",
            content: [
              {
                type: "input_image",
                image_url: "data:image/png;base64," + png,
              },
            ],
          },
        },
        { type: "response.create" },
      ]);
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("rejects images without permission and discards a route after the view changes", async () => {
  const h = await setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "canvas",
    });
    const client = await h.open(path + "&access=map&work=memory");
    expect(sessions[0]).toMatchObject({
      instructions: expect.stringMatching(
        /materialId.*cannot start, message or stop/,
      ),
    });
    expect(JSON.stringify(sessions[0])).not.toContain("send_message");
    const [api] = sockets;
    api.onopen!();

    const view = (version: number) =>
      client.receive(
        JSON.stringify({
          type: "view",
          version,
          text: JSON.stringify({ boardId: h.boardId, sceneRevision: 1 }),
        }),
      );
    await view(1);
    for (const action of ["snapshot", "trace"]) {
      api.emit("response.created", { response: { id: action } });
      if (action === "trace") await view(2);
      api.emit("response.output_item.done", {
        response_id: action,
        item: {
          type: "function_call",
          name: "canvas",
          call_id: action,
          arguments: JSON.stringify({
            action,
            targets: [],
            option: "",
            boardId: h.boardId,
          }),
        },
      });
      api.emit("response.done", {
        response: { id: action, status: "completed" },
      });
      await Promise.resolve();
    }
    expect(client.sent).toHaveLength(2);
    expect(JSON.stringify(api.sent)).toContain("Permission denied");
    expect(JSON.stringify(api.sent)).toContain("View changed");
    await client.close();
  } finally {
    await h.lifecycle.dispose();
  }
});

test("settings keep the API key private and reject invalid combinations", async () => {
  const h = await setup();
  try {
    const saved = {
      ...defaultPreferences,
      mode: "agents",
      snapshots: true,
      voices: { "gpt-live-1.2": "yomna", "gpt-realtime-2.1": "ash" },
    };
    await h.behavior.callRpc("saveVoiceSettings", saved);
    expect(h.inspection.realtimeSignals.at(-1)).toMatchObject({
      channel: "voice-settings",
      payload: null,
    });
    for (const bad of [
      { mode: "other" },
      { snapshots: 1 },
      { voices: { ...saved.voices, "gpt-realtime-2.1": "yomna" } },
      { openaiApiKey: "new" },
    ]) {
      await expect(
        h.behavior.callRpc("saveVoiceSettings", { ...saved, ...bad }),
      ).rejects.toThrow();
    }
    expect(await h.behavior.callRpc("voiceSettings", null)).toEqual({
      configured: true,
      preferences: saved,
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "saved canvas mode exposes memory and read-only task listing to %s",
  async (model) => {
    const h = await setup();
    try {
      const saved = { ...defaultPreferences, model, mode: "canvas" as const };
      const route = "/conversation?" + new URLSearchParams(voiceChoice(saved));
      await h.behavior.callRpc("saveVoiceSettings", saved);
      for (const url of [
        route.replace("memory", "agents"),
        route.replace("map", "on-warning"),
        route.replace("marin", "ash"),
      ]) {
        const stale = await h.open(url);
        expect(stale.sent.join("")).toContain("Voice settings changed");
      }
      expect(sockets).toHaveLength(0);
      const client = await h.open(route);
      const api = sockets[0];
      api.onopen!();
      const session = JSON.stringify(sessions.at(-1));
      expect(session).toContain('"name":"memory"');
      expect(session).toContain('"name":"tasks"');
      expect(session).toContain('"const":"list"');
      expect(session).not.toContain('"send_message"');
      expect(session).not.toContain('"snapshot"');
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);

test("changes apply to the next call only and audio only never sends map data", async () => {
  const h = await setup();
  try {
    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      snapshots: true,
    });
    const client = await h.open(path);
    sockets[0].onopen!();

    await h.behavior.callRpc("saveVoiceSettings", {
      ...defaultPreferences,
      mode: "agents",
      snapshots: true,
    });
    await client.receive(
      JSON.stringify({ type: "view", version: 1, text: "private map" }),
    );
    expect(sockets[0].sent).toHaveLength(0);
    expect(JSON.stringify(sockets[0].sent)).not.toContain("private map");
    await client.close();
    const next = await h.open(path + "&access=on-warning&work=agents");
    sockets[1].onopen!();
    expect(JSON.stringify(sessions[1])).toContain('"name":"tasks"');
    await next.close();
  } finally {
    await h.lifecycle.dispose();
  }
});
test.each([true, false])(
  "GPT-Live passes the independent executor and parallel flag (%s) to delegation",
  async (parallel) => {
    const h = await setup();
    try {
      const saved = {
        ...defaultPreferences,
        model: models[1],
        mode: "canvas" as const,
        executor: "test-executor",
        parallel,
      };
      await h.behavior.callRpc("saveVoiceSettings", saved);
      const client = await h.open(
        "/conversation?" + new URLSearchParams(voiceChoice(saved)),
      );
      expect(sessions[0]).toMatchObject({
        model: models[1],
        delegation: {
          responses: { model: "test-executor", parallel_tool_calls: parallel },
        },
      });
      await client.close();
    } finally {
      await h.lifecycle.dispose();
    }
  },
);
test("a rejected executor fails the active delegation without substituting a model", async () => {
  const h = await setup();
  try {
    const saved = {
      ...defaultPreferences,
      model: models[1],
      mode: "canvas" as const,
      executor: "missing-executor",
    };
    await h.behavior.callRpc("saveVoiceSettings", saved);
    const client = await h.open(
      "/conversation?" + new URLSearchParams(voiceChoice(saved)),
    );
    sockets[0].onopen!();
    sockets[0].emit("response.event", {
      event: {
        type: "response.failed",
        response: { error: { code: "model_not_allowed" } },
      },
    });
    expect(client.sent.join("")).toContain("isn't available");
    expect(client.closeCalls).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      delegation: { responses: { model: "missing-executor" } },
    });
  } finally {
    await h.lifecycle.dispose();
  }
});

test.each(models)(
  "only opt-in %s recordings persist transcripts, never SDP, audio or credentials",
  async (model) => {
    const h = await setup();
    const thread = "map",
      board = h.boardId,
      panel = crypto.randomUUID();
    try {
      await h.behavior.callRpc("saveVoiceSettings", {
        ...defaultPreferences,
        model,
      });
      const binding = (await h.behavior.callRpc("startTrace", {
        thread,
        board,
        panel,
      })) as { session: string };
      const client = await h.behavior.experimental_openWebSocket(
        path.replace(models[0], model) + "&thread=map",
      );
      await client.receive(
        JSON.stringify({
          ...JSON.parse(offer),
          trace: { ...binding, call: crypto.randomUUID() },
        }),
      );
      await setImmediate();
      await client.receive(connected);
      const [api] = sockets;
      api.onopen!();
      api.emit("session.input_audio.delta", { delta: "RAW_AUDIO" });
      if (model === models[1]) {
        api.emit("session.input_transcript.delta", {
          event_id: "u",
          delta: "вопрос",
          start_ms: 20,
          end_ms: 100,
        });
        api.emit("session.input_transcript.delta", {
          event_id: "u",
          delta: "DUPLICATE",
        });
        api.emit("session.output_transcript.delta", { delta: "ответ" });
      } else {
        expect(sessions[0]).toMatchObject({
          audio: { input: { transcription: { model: "gpt-transcribe" } } },
        });
        api.emit("conversation.item.input_audio_transcription.completed", {
          transcript: "вопрос",
        });
        api.emit("response.output_audio_transcript.done", {
          transcript: "ответ",
        });
      }
      const query = { thread, board, session: binding.session };
      await h.behavior.callRpc("stopTrace", query);
      api.emit("session.output_transcript.delta", { delta: "AFTER" });
      await client.close();
      const events = (await h.behavior.callRpc("trace", query)) as {
        seq: number;
      }[];
      const raw = JSON.stringify(
        await Promise.all(
          events.map(({ seq }) =>
            h.behavior.callRpc("traceEvent", { ...query, seq }),
          ),
        ),
      );
      expect(raw).toContain("вопрос");
      expect(raw).toContain("ответ");
      for (const forbidden of [
        key,
        "test-offer",
        "test-answer",
        "RAW_AUDIO",
        "DUPLICATE",
        "AFTER",
      ])
        expect(raw).not.toContain(forbidden);
    } finally {
      await h.lifecycle.dispose();
    }
  },
);
