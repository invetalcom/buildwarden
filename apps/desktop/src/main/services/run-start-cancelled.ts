/** The run was cancelled while its turn was being prepared, so no worker was started. */
export class RunStartCancelledError extends Error {
  constructor() {
    super("Run cancelled by user.");
    this.name = "RunStartCancelledError";
  }
}
