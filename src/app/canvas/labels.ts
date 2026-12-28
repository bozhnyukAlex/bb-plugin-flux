export const mono = "ui-monospace, Menlo, monospace";

// Shared by the SVG and callout placement, in map units.
export function wireLabel(at: { x: number; y: number }, text: string) {
  return { x: at.x, y: at.y - 19, width: text.length * 8.6 + 21, height: 24 };
}

export function shorten(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + "…" : value;
}
