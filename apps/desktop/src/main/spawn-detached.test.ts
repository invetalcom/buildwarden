import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { spawnDetached } from "./spawn-detached";

describe("spawnDetached", () => {
  it("resolves once the process has started", async () => {
    await expect(spawnDetached(process.execPath, ["-e", "0"], {})).resolves.toBeUndefined();
  });

  it("rejects when the executable does not exist instead of failing later", async () => {
    await expect(spawnDetached(join(tmpdir(), "buildwarden-missing-ide", "ide.exe"), [], {})).rejects.toMatchObject({ code: "ENOENT" });
  });
});
