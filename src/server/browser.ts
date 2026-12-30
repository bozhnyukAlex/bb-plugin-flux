import { createRequire } from "node:module";
import { join } from "node:path";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { z } from "zod";

import {
  browserBar,
  type BrowserNode,
  browserSize,
  type Scene,
} from "../shared/scene";

const point = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
const input = z.discriminatedUnion("type", [
  browserSize.extend({ type: z.literal("resize") }),
  point.extend({
    type: z.enum(["move", "down", "up"]),
    clicks: z.int().min(1).max(3).optional(),
  }),
  point.extend({
    type: z.literal("wheel"),
    dx: z.number().min(-10000).max(10000),
    dy: z.number().min(-10000).max(10000),
  }),
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({
    type: z.literal("key"),
    key: z
      .string()
      .regex(
        /^(?:(?:Shift|Control|Meta|Alt)\+)*(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/,
      ),
  }),
  z.strictObject({ type: z.enum(["back", "forward", "reload"]) }),
]);
export type PageInput = z.infer<typeof input>;

function viewport({ width, height }: z.infer<typeof browserSize>) {
  return { width, height: height - browserBar };
}

const streamOptions = { format: "jpeg", quality: 90 } as const;
async function interact(page: Page, cdp: CDPSession, event: PageInput) {
  switch (event.type) {
    case "resize": {
      const current = page.viewportSize();
      const next = viewport(event);
      if (current?.width === next.width && current.height === next.height)
        return;
      // Chrome may keep the old capture dimensions until the page paints again.
      await cdp.send("Page.stopScreencast");
      await page.setViewportSize(next);
      return cdp.send("Page.startScreencast", streamOptions);
    }
    case "back":
      return page.goBack({ waitUntil: "commit" });
    case "forward":
      return page.goForward({ waitUntil: "commit" });
    case "reload":
      return page.reload({ waitUntil: "commit" });
    case "text":
      return page.keyboard.insertText(event.text);
    case "key":
      return page.keyboard.press(event.key);
  }
  const size = page.viewportSize()!;
  await page.mouse.move(
    event.x * (size.width - 1),
    event.y * (size.height - 1),
  );
  if (event.type === "wheel") return page.mouse.wheel(event.dx, event.dy);
  if (event.type === "down" || event.type === "up")
    return page.mouse[event.type]({ clickCount: event.clicks });
}

type ChromeProfile = "temporary" | (() => string);

// Playwright resolves its driver files next to its installed package, outside the BB bundle.
async function launch(source: ChromeProfile) {
  const { chromium }: typeof import("playwright-core") = createRequire(
    import.meta.url,
  )("playwright-core");
  const temporary = source === "temporary";
  const directory = temporary ? "" : join(source(), "chrome");
  return chromium.launchPersistentContext(directory, {
    channel: "chrome",
    headless: true,
    chromiumSandbox: true,
    acceptDownloads: false,
    // Only the saved browser profile uses the system credential store.
    ignoreDefaultArgs: temporary
      ? []
      : ["--use-mock-keychain", "--password-store=basic"],
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
    },
  });
}

type Route = Parameters<BbPluginApi["http"]["experimental_websocket"]>[1];
type Socket = Parameters<NonNullable<ReturnType<Route>["onOpen"]>>[0];

export function browserWindows(source: ChromeProfile) {
  let profile: Promise<BrowserContext> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let clients = 0;

  async function dispose() {
    clearTimeout(idle);
    const current = profile;
    if (current) await (await current).close();
  }

  function connect(n: BrowserNode): ReturnType<Route> {
    let page: Page | undefined;
    let stream: CDPSession | undefined;
    let closed = false;
    let queue = Promise.resolve();
    function finish() {
      if (closed) return;
      closed = true;
      void page?.close().catch(() => {});
      if (--clients === 0) idle = setTimeout(() => void dispose(), 15000);
    }
    function fail(socket: Socket, reason: string) {
      if (closed) return;
      socket.close(1011, reason);
      finish();
    }
    return {
      async onOpen(socket) {
        clearTimeout(idle);
        clients++;
        try {
          if (!profile) {
            profile = launch(source);
            profile.then(
              (ctx) =>
                ctx.once("close", () => {
                  profile = undefined;
                }),
              () => {
                profile = undefined;
              },
            );
          }
          const context = await profile;
          if (closed) return;
          const tab = await context.newPage();
          if (closed) {
            await tab.close();
            return;
          }
          page = tab;
          tab.once("close", () => fail(socket, "Tab closed"));
          tab.once("crash", () => fail(socket, "Chrome tab crashed"));
          tab.on("framenavigated", (frame) => {
            if (frame === tab.mainFrame() && !closed)
              socket.send(new URL(frame.url()).origin);
          });
          await tab.setViewportSize(viewport(n));
          const cdp = await context.newCDPSession(tab);
          cdp.on("Page.screencastFrame", ({ sessionId, data }) => {
            if (closed) return;
            socket.send(Buffer.from(data, "base64"));
            void cdp
              .send("Page.screencastFrameAck", { sessionId })
              .catch(() => fail(socket, "Chrome stream interrupted"));
          });
          await cdp.send("Page.startScreencast", streamOptions);
          stream = cdp;
          await tab.goto(n.url, { waitUntil: "commit" });
        } catch {
          fail(
            socket,
            page
              ? "Could not open the page"
              : "Could not launch Chrome for Flux",
          );
        }
      },
      onMessage(socket, data) {
        if (closed || !page || !stream) return;
        try {
          if (typeof data !== "string") throw Error();
          const event = input.parse(JSON.parse(data));
          const tab = page;
          const cdp = stream;
          queue = queue
            .then(async () => {
              if (!closed) await interact(tab, cdp, event);
            })
            .catch(() => fail(socket, "Could not send input to the tab"));
        } catch {
          fail(socket, "Invalid browser command");
        }
      },
      onClose: finish,
      onError: finish,
    };
  }
  return { connect, dispose };
}

export function registerBrowser(
  bb: BbPluginApi,
  read: (boardId: string) => Scene,
  authorize: (thread: string, board: string) => Promise<unknown>,
  windows = browserWindows(() => bb.storage.experimental_directory()),
) {
  bb.onDispose(windows.dispose);
  bb.http.experimental_websocket(
    "/browser",
    ({ url, headers }) => {
      const thread = url.searchParams.get("thread") ?? "";
      const board = url.searchParams.get("board") ?? "";
      const id = url.searchParams.get("node");
      if (!headers.get("origin"))
        return {
          onOpen: (s) => s.close(1008, "Browser window not found on the map"),
        };
      let connection: ReturnType<typeof windows.connect> | undefined;
      let failed = false;
      return {
        async onOpen(socket) {
          try {
            if (
              !/^[A-Za-z0-9_-]+$/.test(thread) ||
              !/^[A-Za-z0-9_-]+$/.test(board)
            )
              throw Error("Invalid map identity.");
            await authorize(thread, board);
            // Only the saved scene of the authorized map supplies the URL.
            const n = read(board).nodes.find((item) => item.id === id);
            if (!n || n.kind !== "browser")
              throw Error("Browser window not found on the map.");
            connection = windows.connect(n);
            await connection.onOpen?.(socket);
          } catch {
            failed = true;
            socket.close(1008, "Browser window not found on the map");
          }
        },
        onMessage(socket, data) {
          if (!failed) connection?.onMessage?.(socket, data);
        },
        onClose(socket, event) {
          if (!failed) connection?.onClose?.(socket, event);
        },
        onError(socket, error) {
          if (!failed) connection?.onError?.(socket, error);
        },
      };
    },
    { auth: "local" },
  );
}
