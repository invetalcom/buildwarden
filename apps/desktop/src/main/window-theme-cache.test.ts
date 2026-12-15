import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultDesignScheme } from "@buildwarden/shared";
import { expect, it } from "vitest";
import { WindowThemeCache } from "./window-theme-cache";

it("skips identical themes across restarts and preserves write order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bw-theme-cache-"));
  try {
    const path = join(dir, "theme.json");
    const dark = getDefaultDesignScheme("dark");
    const light = getDefaultDesignScheme("light");
    await new WindowThemeCache(path).write(dark);
    const before = await stat(path);
    const cache = new WindowThemeCache(path);
    await cache.write(cache.read());
    expect((await stat(path)).ino).toBe(before.ino);
    await Promise.all([cache.write(light), cache.write(dark), cache.write(light)]);
    expect(new WindowThemeCache(path).read().id).toBe(light.id);
    expect(await readdir(dir)).toEqual(["theme.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
