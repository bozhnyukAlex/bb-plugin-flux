export const mono = "ui-monospace, Menlo, monospace";

export function shorten(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + "…" : value;
}
