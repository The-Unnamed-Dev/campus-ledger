export type ScheduleFocusRefresh = (refresh: () => void) => (() => void) | void;

export function afterTabPaint(run: () => void): () => void {
  // Leave one frame for the retained screen to become visible before starting secondary work.
  let nextFrame: number | undefined;
  const firstFrame = requestAnimationFrame(() => {
    nextFrame = requestAnimationFrame(run);
  });
  return () => {
    cancelAnimationFrame(firstFrame);
    if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
  };
}
