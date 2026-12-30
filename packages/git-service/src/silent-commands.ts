import type { SimpleGit } from "simple-git";

/**
 * Lets commands that print nothing finish as soon as their output has ended. simple-git waits another
 * 50 ms after such a command in case output is still to come, and has no setting for it. An empty chunk
 * counts as output without changing the result. It is sent only once both streams have ended: Git can
 * exit before its last output arrives, and an error that is missed would look like success. Returns the
 * same instance.
 */
export const withoutSilentCommandDelay = (git: SimpleGit): SimpleGit =>
  git.outputHandler((_command, stdout, stderr) => {
    let openStreams = 2;
    const onEnd = () => {
      openStreams -= 1;
      if (openStreams === 0) stdout.emit("data", Buffer.alloc(0));
    };
    stdout.once("end", onEnd);
    stderr.once("end", onEnd);
  });
