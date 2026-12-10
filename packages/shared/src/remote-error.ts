/**
 * Removes the wrapper Electron puts around an error from the main process ("Error invoking remote
 * method '…':"). A plain "Error:" prefix goes too; other kinds such as "TypeError:" stay, since they
 * tell a bug apart.
 */
export const stripRemoteMethodError = (message: string): string =>
  message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
