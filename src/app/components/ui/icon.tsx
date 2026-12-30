const paths = {
  Edit: "M4 20h4L19 9l-4-4L4 16ZM14 6l4 4",
  History: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
  Eraser:
    "M4 16 15 5a2 2 0 0 1 3 0l3 3a2 2 0 0 1 0 3L12 20H7l-3-3zM9 11l6 6M12 20h10",
  Wave: "M2 10v4m4-8v12m4-16v20m4-16v12m4-10v8m4-6v4",
  Key: "M14 13a5 5 0 1 0-3-3L2 19v3h4l2-2v-3h3zM16 7h.01",
  Settings: "M4 6h7m4 0h5M4 12h2m4 0h10M4 18h10m4 0h2M11 4v4m-5 2v4m8 2v4",
  MicOff:
    "M2 2l20 20M9 5a3 3 0 0 1 6 0v5M9 9v3a3 3 0 0 0 4 3M5 11a7 7 0 0 0 11 6M19 11a7 7 0 0 1-.7 3M12 18v4M9 22h6",
  HangUp: "M2 13q10-10 20 0v4h-5l-1-4q-4-1.6-8 0l-1 4H2Z",
  Undo: "M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v3",
  Redo: "m15 4 6 6-6 6M21 10H10a6 6 0 0 0-6 6v3",
  Shapes: "M12 2l5 8H7ZM3 14h7v7H3Zm18 3.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
  Forward: "M4 12h16M13 5l7 7-7 7",
  Reload:
    "M21 4v6h-6M3 20v-6h6M20 10a8.2 8.2 0 0 0-15-3M4 14a8.2 8.2 0 0 0 15 3",
  Globe:
    "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2c-5 5-5 15 0 20 5-5 5-15 0-20Z",
  Back: "M20 12H4M11 5l-7 7 7 7",
  Mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v4M9 22h6",
  ArrowUp: "M12 20V4m-7 7 7-7 7 7",
  VolumeX: "M3 9h4l5-5v16l-5-5H3ZM16 9l6 6M16 15l6-6",
  Volume2: "M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8M19 5q6 7 0 14",
  Scan: "M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M8 8h8v8H8Z",
  Maximize: "M3 10V3h7m4 0h7v7m0 4v7h-7m-4 0H3v-7",
  Plus: "M5 12h14M12 5v14",
  Minus: "M5 12h14",
  Play: "M6 3l14 9-14 9Z",
  Pause: "M8 4v16M16 4v16",
  X: "M5 5l14 14m0-14L5 19",
  Layers: "M12 2 22 7 12 12 2 7ZM2 12l10 5 10-5M2 17l10 5 10-5",
};
export type IconName = keyof typeof paths;
export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
