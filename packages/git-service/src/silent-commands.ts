import type { SimpleGit } from "simple-git";

/**
 * Lets commands that print nothing finish as soon as Git exits. simple-git waits another 50 ms after
 * such a command in case output is still to come, and has no setting for it. An empty chunk counts as
 * output without changing the result. simple-git still waits for the output streams to close, so it
 * loses nothing that Git prints. Returns the same instance.
 */
export const withoutSilentCommandDelay = (git: SimpleGit): SimpleGit =>
  git.outputHandler((_command, stdout) => {
    // simple-git starts listening right after this handler returns.
    process.nextTick(() => stdout.emit("data", Buffer.alloc(0)));
  });
