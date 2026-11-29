import { describe, expect, it, vi } from "vitest";
import { isAppNavigationUrl, routeLeavingNavigation } from "./main-window-navigation";
import { RENDERER_INDEX_URL, RENDERER_ORIGIN } from "./renderer-protocol";

describe("main window navigation", () => {
  it("keeps the packaged renderer and the development server on the app page", () => {
    expect(isAppNavigationUrl(RENDERER_INDEX_URL, undefined)).toBe(true);
    expect(isAppNavigationUrl(`${RENDERER_ORIGIN}/assets/app.js`, undefined)).toBe(true);
    expect(isAppNavigationUrl("http://localhost:5173/#/runs", "http://localhost:5173/")).toBe(true);
  });

  it("treats files, other origins and other schemes as leaving the app", () => {
    for (const url of [
      "file:///C:/Users/me/Downloads/page.html",
      "http://localhost:5174/",
      "https://example.com/",
      "buildwarden-app://other/index.html",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isAppNavigationUrl(url, "http://localhost:5173/"), url).toBe(false);
    }
    expect(isAppNavigationUrl("http://localhost:5173/", undefined)).toBe(false);
  });

  it("opens deep links in place, web links in the browser and refuses the rest", () => {
    const openExternal = vi.fn();
    const handlers = {
      handleDeepLink: (url: string) => url.startsWith("buildwarden://"),
      isSafeExternalUrl: (url: string) => url.startsWith("https://"),
      openExternal,
    };
    expect(routeLeavingNavigation("buildwarden://run/1", handlers)).toBe("deep-link");
    expect(routeLeavingNavigation("https://example.com/", handlers)).toBe("external");
    expect(routeLeavingNavigation("file:///etc/passwd", handlers)).toBe("blocked");
    expect(openExternal.mock.calls).toEqual([["https://example.com/"]]);
  });
});
