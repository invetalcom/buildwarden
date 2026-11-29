/** The run was cancelled while its turn was being prepared, so no worker was started. */
export class RunStartCancelledError extends Error {
  constructor() {
    super("Run cancelled by user.");
    this.name = "RunStartCancelledError";
  }
}

/**
 * One attempt to start a turn of a run, from the moment it begins preparing until its worker is
 * registered or the start fails. A stop marks only this attempt, so a later start of the same run,
 * such as a follow-up sent after the stop, still launches.
 */
export interface RunStartAttempt extends Disposable {
  readonly runId: string;
  cancelled: boolean;
}
