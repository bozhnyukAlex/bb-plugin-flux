type ServerSession = {
  sent: readonly unknown[];
  receive: (data: string) => Promise<void>;
  close: () => Promise<void>;
};

type ServerHarness = {
  behavior: {
    experimental_openWebSocket: (
      path: string,
      init?: RequestInit,
    ) => Promise<ServerSession>;
  };
};

function parseFrame(data: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(String(data));
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function waitForFrame(
  session: ServerSession,
  predicate: (frame: Record<string, unknown>) => boolean,
  label: string,
) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const frame = session.sent
      .map(parseFrame)
      .find(
        (item): item is Record<string, unknown> => !!item && predicate(item),
      );
    if (frame) return frame;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw Error("Timed out waiting for " + label);
}

export function switchCommand(input: {
  id: string;
  version: number;
  boardId: string;
  fromBoard: string;
  fromGeneration: number;
  callId: string;
}) {
  if (!input.callId) throw Error("A switch command requires a live call ID.");
  return {
    type: "command" as const,
    ...input,
    command: { action: "switch" as const, targets: [], option: "" },
  };
}

// Open a real server-side voice conversation for the test host so the browser
// fixture receives the call ID owned by the board server. The provider side is
// a local WebSocket stand-in; no external network is used.
export async function openServerCall(harness: ServerHarness, path: string) {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const upstreams: {
    readyState: number;
    sent: string[];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    onerror?: (error: unknown) => void;
    send: (data: string) => void;
    close: () => void;
  }[] = [];
  class Upstream {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    sent: string[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    onerror?: (error: unknown) => void;
    constructor(readonly url: string) {
      upstreams.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
    }
  }
  try {
    globalThis.WebSocket = Upstream as unknown as typeof WebSocket;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : String(input);
      if (url.startsWith("https://api.openai.com/v1/realtime/"))
        return new Response("test-answer", {
          status: 200,
          headers: {
            Location: "https://api.openai.com/v1/realtime/calls/rtc_test",
          },
        });
      if (url.startsWith("https://api.openai.com/v1/live/"))
        return Response.json({
          session: { id: "live_test" },
          transport: { sdp: "test-answer" },
        });
      return originalFetch(input, init);
    }) as typeof fetch;
    const session = await harness.behavior.experimental_openWebSocket(path);
    await session.receive(JSON.stringify({ type: "offer", sdp: "test-offer" }));
    await waitForFrame(session, (frame) => frame.type === "answer", "answer");
    await session.receive(JSON.stringify({ type: "connected" }));
    const ready = await waitForFrame(
      session,
      (frame) => frame.type === "ready",
      "ready",
    );
    const call = ready.call;
    if (typeof call !== "string" || !call)
      throw Error("The server did not issue a call ID.");
    return {
      call,
      session,
      upstream: upstreams[0],
      close: async () => {
        await session.close();
      },
    };
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  }
}
