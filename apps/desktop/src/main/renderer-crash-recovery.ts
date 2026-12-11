/** A second crash this soon after an automatic reload means that reloading does not help. */
export const RENDERER_CRASH_LOOP_MS = 60_000;

export interface RendererCrashRecoveryOptions {
  /** Loads the app's page again. */
  reload: () => void;
  /** Tells the user that the window keeps crashing; resolves with what they chose. */
  askAfterRepeatedCrash: () => Promise<"reload" | "quit">;
  quit: () => void;
  now?: () => number;
}

/**
 * Brings a window back whose renderer process ended. Agents run in the main process and keep working,
 * so the first crash only reloads the page. One that crashes again at once would do so forever, so
 * from there on the user decides.
 */
export const createRendererCrashRecovery = (options: RendererCrashRecoveryOptions) => {
  const now = options.now ?? Date.now;
  let lastReloadAt = Number.NEGATIVE_INFINITY;
  let asking = false;
  const reload = () => {
    lastReloadAt = now();
    options.reload();
  };
  return {
    async onRendererGone(reason: string): Promise<void> {
      if (reason === "clean-exit" || asking) return;
      if (now() - lastReloadAt >= RENDERER_CRASH_LOOP_MS) {
        reload();
        return;
      }
      asking = true;
      try {
        if (await options.askAfterRepeatedCrash() === "quit") options.quit();
        else reload();
      } finally {
        asking = false;
      }
    },
  };
};
