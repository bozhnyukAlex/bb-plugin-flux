import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";

import plugin from "../../src/server";
import { defaultPreferences } from "../../src/shared/voice-settings";
import { openServerCall } from "../e2e/server-call";
import { createMap, threadSdk } from "../maps";

test("the browser fixture switch uses the server-issued live call ID through real RPCs", async () => {
  const host = createFakePluginHost({
    pluginId: "flux",
    settings: { openaiApiKey: "test-only-secret" },
    sdk: threadSdk({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "p1" }),
      list: async ({ threadIds }: { threadIds?: string[] } = {}) =>
        (threadIds ?? []).map((id) =>
          makeThreadResponse({ id, projectId: "p1" }),
        ),
    }),
  });
  plugin(host.bb);
  const rpc = host.harness.behavior.callRpc;
  let call: Awaited<ReturnType<typeof openServerCall>> | undefined;
  try {
    const A = (await createMap(host.harness, "map", "A")) as { id: string };
    const B = (await createMap(host.harness, "other", "B")) as { id: string };
    const panel = crypto.randomUUID();
    await rpc("saveVoiceSettings", {
      ...defaultPreferences,
      model: "gpt-realtime-2.1",
      mode: "canvas",
      snapshots: true,
    });
    const state = (await rpc("boardState", { thread: "map", panel })) as {
      lease: number;
      opening?: number;
    };
    await rpc("confirmPanel", {
      thread: "map",
      panel,
      lease: state.lease,
    });
    const query = new URLSearchParams({
      model: "gpt-realtime-2.1",
      voice: "marin",
      access: "on-warning",
      work: "memory",
      thread: "map",
      panel,
    });
    call = await openServerCall(
      host.harness,
      "/conversation?" + query.toString(),
    );
    expect(call.call).toBeTruthy();
    expect(call.call).not.toBe("rtc_test");
    await call.session.receive(
      JSON.stringify({
        type: "view",
        version: 1,
        text: JSON.stringify({
          boardId: A.id,
          generation: 0,
          opening: state.opening,
          available: true,
        }),
      }),
    );
    await rpc("voiceCall", { thread: "map", panel, call: call.call });
    const wrongCall = await rpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: "voice-wrong",
        from: A.id,
        generation: 0,
        call: crypto.randomUUID(),
      },
    });
    expect(wrongCall).toMatchObject({ ticket: null });
    // The real server bridge creates the command and registers the operation
    // from a synthetic provider tool event with the server-issued call ID.
    const provider = call.upstream;
    const sendProvider = (event: object) => {
      provider.onmessage?.({ data: JSON.stringify(event) });
    };
    sendProvider({ type: "input_audio_buffer.speech_started" });
    sendProvider({
      type: "response.created",
      response: { id: "fixture-response" },
    });
    sendProvider({
      type: "response.output_item.done",
      response_id: "fixture-response",
      item: {
        type: "function_call",
        name: "canvas",
        call_id: "fixture-switch",
        arguments: JSON.stringify({
          action: "switch",
          boardId: B.id,
          targets: [],
          option: "",
        }),
      },
    });
    sendProvider({
      type: "response.done",
      response: { id: "fixture-response", status: "completed" },
    });
    let command:
      | {
          id: string;
          fromBoard: string;
          fromGeneration: number;
          callId: string;
          boardId: string;
          fromOpening?: number;
        }
      | undefined;
    await vi.waitFor(() => {
      command = call!.session.sent
        .map((text) => JSON.parse(String(text)) as typeof command)
        .find(
          (message) =>
            message?.fromBoard === A.id &&
            message.boardId === B.id &&
            typeof message.id === "string",
        );
      expect(command).toBeDefined();
    });
    expect(command!.fromGeneration).toBe(0);
    expect(command!.fromOpening).toBe(state.opening ?? 0);
    expect(command!.callId).toBe(call.call);
    const reservation = (await rpc("reserveBoardSwitch", {
      thread: "map",
      panel,
      generation: 1,
      guard: {
        id: command!.id,
        from: command!.fromBoard,
        generation: command!.fromGeneration,
        call: command!.callId,
      },
    })) as { ticket: number | null };
    expect(reservation.ticket).not.toBeNull();
    const opened = (await rpc("openBoard", {
      thread: "map",
      board: B.id,
      generation: 1,
      panel,
      ticket: reservation.ticket,
      guard: {
        id: command!.id,
        from: command!.fromBoard,
        generation: command!.fromGeneration,
        call: command!.callId,
      },
    })) as { id: string; selected: boolean };
    expect(opened).toMatchObject({ id: B.id, selected: true });
    expect(await rpc("boardFor", "map")).toBe(B.id);
  } finally {
    await call?.close();
    await host.harness.lifecycle.dispose();
  }
});
