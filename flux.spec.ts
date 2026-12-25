import { test, expect } from "@playwright/test";
import { demo } from "./demo";
import { apply, empty, patch } from "./scene";

test.use({ channel: "chrome", viewport: { width: 1480, height: 940 } });
test("the BB panel supports gestures, selection, conflict handling and animation controls", async ({
  page,
}) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  // Exercise the real plugin UI without writing to the user's board.
  let current = apply(empty, patch.parse({ ...demo, rev: 0 }));
  let stale = false;
  await page.route("**/plugins/flux/rpc/**", async (route) => {
    const method = new URL(route.request().url()).pathname.split("/").pop();
    if (method === "patch") {
      if (stale)
        return route.fulfill({
          status: 409,
          json: { ok: false, error: { message: "The map has changed" } },
        });
      current = apply(
        current,
        patch.parse(route.request().postDataJSON().edit),
      );
    } else if (method !== "read") return route.abort();
    await route.fulfill({ json: { ok: true, result: current } });
  });
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  const root = page.locator(".flux-root");
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const gateway = root.getByRole("button", { name: "AI Gateway", exact: true });
  await expect(gateway).toBeVisible();
  await gateway.click();
  await expect(root.locator(".flux-info")).toContainText("POST /chat");
  const rect = await gateway.boundingBox();
  if (!rect) throw Error("Node not found");
  async function drag(dx: number) {
    await page.mouse.move(
      rect!.x + rect!.width / 2,
      rect!.y + rect!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      rect!.x + rect!.width / 2 + dx,
      rect!.y + rect!.height / 2 - 4,
      { steps: 5 },
    );
    await page.mouse.up();
  }
  await drag(36);
  await expect.poll(() => current.rev).toBe(2);
  expect(current.nodes[1].x).toBeGreaterThan(370);
  stale = true;
  await drag(-25);
  await expect(root.getByRole("alert")).toBeVisible();
  expect(current.rev).toBe(2);
  await root.getByRole("button", { name: "Close", exact: true }).click();
  const zoom = root.locator(".flux-zoom");
  const initial = await zoom.innerText();
  await zoom.getByLabel("Zoom in").click();
  await expect(zoom).not.toHaveText(initial);
  await zoom.getByLabel("Fit all").click();
  await root.getByLabel("Pause animations").click();
  await expect(root.locator("animateMotion")).toHaveCount(0);
  await root.getByLabel("Resume animations").click();
  await expect(root.locator("animateMotion")).toHaveCount(6);
  await root.getByLabel("Toggle full screen / Esc").click();
  await expect
    .poll(() => page.evaluate(() => !!document.fullscreenElement))
    .toBe(true);
});

test("zoom opens the targeted node at any depth", async ({ page }) => {
  const { BB_SERVER_URL: base, BB_THREAD_ID: id } = process.env;
  if (!id || !base)
    throw Error("Run this test in a BB thread with Flux installed");
  const current = apply(
    empty,
    patch.parse({
      ...demo,
      rev: 0,
      nodes: [
        ...demo.nodes!,
        {
          id: "access_keys",
          parent: "cache",
          kind: "table",
          x: 0,
          y: 0,
          title: "keys",
          color: "mint",
          columns: [{ name: "token_id", type: "uuid", key: "PK" }],
        },
        {
          id: "fn",
          parent: "access_keys",
          kind: "function",
          title: "verify()",
          x: 0,
          y: 0,
          color: "ice",
        },
      ],
    }),
  );
  await page.route("**/plugins/flux/rpc/**", (route) =>
    route.fulfill({ json: { ok: true, result: current } }),
  );
  await page.goto(new URL("/threads/" + id, base).href, {
    waitUntil: "domcontentloaded",
  });
  const root = page.locator(".flux-root");
  await page.getByRole("button", { name: "Flux", exact: true }).click();
  const layer = root.locator(".flux-map");
  const target = root.locator('[data-node="cache"]');
  await target.hover();
  const original = await root.locator(".flux-zoom").innerText();
  await page.mouse.wheel(0, -550);
  await expect(layer).toHaveAttribute("data-level", "cache");
  await expect(root.getByText("token_id", { exact: true })).toBeVisible();
  await expect(target).toHaveCount(0);
  const overview = await root.locator(".flux-zoom").innerText();
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, -45);
    await page.waitForTimeout(100);
  }
  await expect(root.locator(".flux-zoom")).toHaveText(overview);
  await root.locator('[data-node="access_keys"]').dblclick();
  await expect(layer).toHaveAttribute("data-level", "access_keys", {
    timeout: 2000,
  });
  await root.getByLabel("Up one level").click();
  await expect(layer).toHaveAttribute("data-level", "cache");
  await page.waitForTimeout(450);
  await layer.hover();
  await page.mouse.wheel(0, 200);
  await expect(layer).toHaveAttribute("data-level", "");
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, 25);
    await page.waitForTimeout(100);
  }
  await expect(root.locator(".flux-zoom")).toHaveText(original);
  // Keyboard + wheel produces the same ctrlKey wheel events as a trackpad pinch.
  await target.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect(layer).toHaveAttribute("data-level", "cache");
  await root.getByLabel("Up one level").click();
  await target.locator("[data-inside]").click();
  await expect(layer).toHaveAttribute("data-level", "cache");
  await root.getByLabel("Up one level").click();
  await root.locator('[data-node="gateway"]').hover();
  await page.mouse.wheel(0, -650);
  await expect(layer).toHaveAttribute("data-level", "");
  await expect(root.locator(".flux-zoom")).not.toHaveText(original);
});
