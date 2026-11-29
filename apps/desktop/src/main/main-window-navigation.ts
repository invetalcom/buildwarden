import { isRendererUrl } from "./renderer-protocol";

/**
 * The app's own page: the packaged renderer scheme, or the development server. Every page the main
 * window shows gets the preload bridge, so nothing else may load there or in a window it opens.
 */
export const isAppNavigationUrl = (raw: string, devRendererUrl: string | undefined = process.env.ELECTRON_RENDERER_URL): boolean => {
  if (isRendererUrl(raw)) return true;
  if (!devRendererUrl) return false;
  try {
    return new URL(raw).origin === new URL(devRendererUrl).origin;
  } catch {
    return false;
  }
};

export type LeavingNavigationTarget = "deep-link" | "external" | "blocked";

/**
 * Where a link that would leave the app page goes instead of the main window or a new app window:
 * a BuildWarden deep link opens in place, a safe web link opens in the system browser, and anything
 * else is refused.
 */
export const routeLeavingNavigation = (
  url: string,
  handlers: {
    handleDeepLink: (url: string) => boolean;
    isSafeExternalUrl: (url: string) => boolean;
    openExternal: (url: string) => void;
  },
): LeavingNavigationTarget => {
  if (handlers.handleDeepLink(url)) return "deep-link";
  if (!handlers.isSafeExternalUrl(url)) return "blocked";
  handlers.openExternal(url);
  return "external";
};
