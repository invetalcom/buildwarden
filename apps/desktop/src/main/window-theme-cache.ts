import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { getDefaultDesignScheme, isUiTheme, parseDesignSchemeJson, type DesignScheme } from "@buildwarden/shared";

/** Read once before window creation. Serialize subsequent writes so the latest selection wins. */
export class WindowThemeCache {
  private cached?: DesignScheme;
  private pending = Promise.resolve();

  constructor(private readonly path: string) {}

  read(): DesignScheme {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as { uiTheme?: unknown; designScheme?: unknown };
      const scheme = parseDesignSchemeJson(typeof raw.designScheme === "string" ? raw.designScheme : JSON.stringify(raw.designScheme));
      if (scheme) return this.cached = scheme;
      return getDefaultDesignScheme(isUiTheme(raw.uiTheme) ? raw.uiTheme : "dark");
    } catch {
      return getDefaultDesignScheme("dark");
    }
  }

  write(scheme: DesignScheme): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (isDeepStrictEqual(scheme, this.cached)) return;
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ uiTheme: scheme.mode, designScheme: scheme }), { flag: "wx" });
        await rename(temp, this.path);
        this.cached = scheme;
      } catch {
        // Best effort. Keep the previous file if replacement failed.
        await rm(temp, { force: true }).catch(() => undefined);
      }
    });
    return this.pending;
  }

  async flush(): Promise<void> {
    let pending;
    do {
      pending = this.pending;
      await pending;
    } while (pending !== this.pending);
  }
}
