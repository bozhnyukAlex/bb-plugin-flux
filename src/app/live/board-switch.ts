export async function switchPanelBoard<T>(steps: {
  stopOwn: () => Promise<void>;
  active?: () => boolean;
  open: () => Promise<T>;
  apply: (value: T) => void;
}) {
  // Finish this panel's recording before synchronizing another map.
  await steps.stopOwn();
  if (steps.active && !steps.active()) return undefined;
  const value = await steps.open();
  steps.apply(value);
  return value;
}

export function assertDictationTarget(
  current: string,
  source: string,
  currentGeneration?: number,
  sourceGeneration?: number,
) {
  if (
    current !== source ||
    (currentGeneration !== undefined &&
      sourceGeneration !== undefined &&
      currentGeneration !== sourceGeneration)
  )
    throw Error("Map changed before sending dictation. Record again.");
}
