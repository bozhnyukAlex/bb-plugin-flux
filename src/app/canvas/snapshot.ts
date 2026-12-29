export async function renderFrame(svg: SVGSVGElement, voice = false) {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  // Serialized SVGs restart their clocks. Bake each layer's local transform
  // and paint into this copy while the live map keeps running.
  const effects = "[data-layer] :is(animate,animateMotion,animateTransform)";
  const originals = svg.querySelectorAll(effects);
  clone.querySelectorAll(effects).forEach((effect, i) => {
    const source = originals[i].parentNode as SVGGElement;
    const target = effect.parentElement!;
    const attribute = effect.getAttribute("attributeName");
    if (attribute === "opacity" || attribute === "stroke-dashoffset") {
      target.setAttribute(
        attribute,
        getComputedStyle(source).getPropertyValue(attribute),
      );
    } else {
      const parent = (source.parentNode as SVGGElement).getCTM()!;
      // At zero scale the entire subtree is collapsed and the parent has no inverse.
      if (parent.a * parent.d !== parent.b * parent.c) {
        const { a, b, c, d, e, f } = parent
          .inverse()
          .multiply(source.getCTM()!);
        target.setAttribute(
          "transform",
          `matrix(${a} ${b} ${c} ${d} ${e} ${f})`,
        );
      }
    }
    effect.remove();
  });
  // Keep frames and static labels, excluding browser content, form input and
  // any text mirrored from a widget into another object.
  clone
    .querySelectorAll(
      "foreignObject, [data-bound-text] :is([data-detail],[data-label],title)",
    )
    .forEach((el) => el.remove());
  clone.querySelectorAll("[data-decoration]").forEach((el) => el.remove());
  if (voice) {
    clone
      .querySelectorAll("[data-private], [data-original]")
      .forEach((el) => el.remove());
    clone.querySelector("[data-backdrop]")?.setAttribute("fill", "#0e1723");
  } else {
    const grid = clone.querySelector("[data-saved-grid]");
    if (grid) {
      const { x, y, k } = JSON.parse(grid.getAttribute("data-saved-grid")!);
      const pitch = 28 * k * Math.max(1, Math.ceil(0.5 / k));
      for (const [field, value] of Object.entries({
        x,
        y,
        width: pitch,
        height: pitch,
      }))
        grid.setAttribute(field, String(value));
    }
    clone.querySelectorAll("[data-draft]").forEach((el) => el.remove());
    clone
      .querySelectorAll("[data-original]")
      .forEach((el) => el.removeAttribute("display"));
    clone
      .querySelectorAll("[data-original-position]")
      .forEach((el) =>
        el.setAttribute(
          "transform",
          el.getAttribute("data-original-position")!,
        ),
      );
  }
  const { width, height } = svg.getBoundingClientRect();
  if (!width || !height) throw Error("Cannot capture a hidden map.");
  const scale = Math.min(2, 1440 / width, 1440 / height);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone
    .querySelectorAll("[data-link] animateMotion")
    .forEach((m) => m.parentElement?.remove());
  const xml = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("Could not capture the map.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").split(",")[1];
}
