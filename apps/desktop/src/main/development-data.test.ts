import { BuildWardenDatabase } from "@buildwarden/db";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEV_DB_FILE_NAME, importDevelopmentData } from "./development-data";

describe("development data", () => {
  let root: string;
  let from: string;
  let to: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bw-development-data-"));
    from = join(root, "desktop");
    to = join(root, "desktop-dev");
    mkdirSync(join(from, "data"), { recursive: true });
    mkdirSync(to);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const writeOld = (name: string, content: string): void => {
    mkdirSync(join(from, name, ".."), { recursive: true });
    writeFileSync(join(from, name), content);
  };

  it("copies the development data and leaves the installed app's data alone", async () => {
    // Still open, as it is in an app that was started from an older checkout.
    const old = new BuildWardenDatabase(join(from, "data", DEV_DB_FILE_NAME));
    await old.init();
    old.setSetting("probe", "kept");
    writeOld("Local State", "key");
    writeOld("data/secrets_dev.json", "dev secrets");
    writeOld("data/secrets.json", "installed secrets");
    writeOld("data/buildwarden.sqlite", "installed database");
    writeOld("data/buildwarden_dev-attachments/ab/blob", "image");
    writeOld("data/buildwarden-attachments/ab/blob", "installed image");
    writeOld("data/restore-staging-x/database.sqlite", "leftover");

    expect(await importDevelopmentData(from, to)).toBe(true);
    await old.close();

    expect(readFileSync(join(to, "Local State"), "utf8")).toBe("key");
    expect(readFileSync(join(to, "data", "secrets_dev.json"), "utf8")).toBe("dev secrets");
    expect(readFileSync(join(to, "data", "buildwarden_dev-attachments", "ab", "blob"), "utf8")).toBe("image");
    for (const name of ["secrets.json", "buildwarden.sqlite", "buildwarden-attachments", "restore-staging-x"]) {
      expect(existsSync(join(to, "data", name)), name).toBe(false);
      expect(existsSync(join(from, "data", name)), name).toBe(true);
    }
    expect(existsSync(join(to, "data-import"))).toBe(false);
    expect(existsSync(join(from, "data", DEV_DB_FILE_NAME))).toBe(true);
    const copied = new BuildWardenDatabase(join(to, "data", DEV_DB_FILE_NAME));
    await copied.init();
    expect(copied.getSettings().probe).toBe("kept");
    await copied.close();
  });

  it("starts an interrupted import over", async () => {
    const old = new BuildWardenDatabase(join(from, "data", DEV_DB_FILE_NAME));
    await old.init();
    await old.close();
    mkdirSync(join(to, "data-import"));
    writeFileSync(join(to, "data-import", "partial"), "x");

    expect(await importDevelopmentData(from, to)).toBe(true);
    expect(existsSync(join(to, "data", "partial"))).toBe(false);
  });

  it("never replaces data the new folder already has", async () => {
    const old = new BuildWardenDatabase(join(from, "data", DEV_DB_FILE_NAME));
    await old.init();
    await old.close();
    mkdirSync(join(to, "data"));

    expect(await importDevelopmentData(from, to)).toBe(false);
    expect(existsSync(join(to, "data", DEV_DB_FILE_NAME))).toBe(false);
  });

  it("starts empty when there is nothing to copy", async () => {
    expect(await importDevelopmentData(from, to)).toBe(false);
    expect(existsSync(join(to, "data"))).toBe(false);
  });
});
