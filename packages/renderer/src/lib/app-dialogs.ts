import type { ConfirmDialogState } from "../components/app/app-model";

/** How the app window shows questions and errors to any component, without passing callbacks through every page. */
export interface AppDialogHost {
  confirm: (request: ConfirmDialogState) => Promise<boolean>;
  showError: (message: string) => void;
}

let host: AppDialogHost | null = null;

/** Called by the app window while it is mounted. Returns the cleanup. */
export const registerAppDialogHost = (next: AppDialogHost): (() => void) => {
  host = next;
  return () => {
    if (host === next) host = null;
  };
};

/** Asks in the app's own dialog. Resolves to false while no window can ask, so nothing happens unconfirmed. */
export const confirmAction = (request: ConfirmDialogState): Promise<boolean> =>
  host ? host.confirm(request) : Promise.resolve(false);

/** Shows an error notification in the app window. */
export const notifyError = (message: string): void => {
  if (host) host.showError(message);
  else console.error(message);
};
