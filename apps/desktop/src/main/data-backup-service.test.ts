import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BuildWardenDatabase, getAttachmentBlobDirectory } from "@buildwarden/db";
import { afterEach, describe, expect, it } from "vitest";
import { applyPendingDataRestore, DataBackupService, writePendingDataRestore } from "./data-backup-service";

const temporaryDirectories: string[] = [];

const createFixture = async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-backup-test-"));
  temporaryDirectories.push(dataDirectory);
  const database = new BuildWardenDatabase(join(dataDirectory, "buildwarden.sqlite"));
  await database.init();
  database.setSetting("portable-setting", "kept");
  const secrets = {
    "provider:test": "api-key-value",
    "project:forge-token:project-1": "github-token-value",
  };
  const secretStore = {
    exportSecrets: async () => ({ ...secrets }),
    writeEncryptedCopy: async (targetFilePath: string, values: Readonly<Record<string, string>>) => {
      await writeFile(targetFilePath, JSON.stringify(values), "utf8");
    },
  };
  const service = new DataBackupService({
    database,
    secretStore,
    dataDirectory,
    appVersion: "test-version",
  });
  return { dataDirectory, database, secrets, service };
};

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("DataBackupService", () => {
  it("rebases managed artifact paths when data is restored on another machine", async () => {
    const fixture = await createFixture();
    const wave = fixture.database.createOrchestrationWave(
      "orchestration-1",
      "/source/buildwarden/data/orchestrations/orchestration-1/baseline",
    );

    fixture.database.rebaseManagedArtifactPaths("/source/buildwarden/data", fixture.dataDirectory);

    expect(fixture.database.getOrchestrationWave(wave.id).baselinePath)
      .toBe(join(fixture.dataDirectory, "orchestrations", "orchestration-1", "baseline"));
    await fixture.database.close();
  });

  it("round-trips database state, secrets, and managed artifacts through an encrypted backup", async () => {
    const fixture = await createFixture();
    const artifactDirectory = join(fixture.dataDirectory, "loop-ui-reviews", "review-1");
    await mkdir(artifactDirectory, { recursive: true });
    await writeFile(join(artifactDirectory, "preview.png"), Buffer.from([1, 2, 3, 4]));
    const skillDirectory = join(fixture.dataDirectory, "skill-packages", "test-package");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(skillDirectory, "SKILL.md"), "Pinned skill instructions");
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");

    const exported = await fixture.service.exportTo(backupPath, "correct horse battery staple");
    expect(exported.canceled).toBe(false);
    expect(existsSync(backupPath)).toBe(true);
    expect((await fixture.service.inspect(backupPath)).appVersion).toBe("test-version");

    const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
    const restoredDatabase = new BuildWardenDatabase(join(staged.stagingDirectory, "database.sqlite"));
    await restoredDatabase.init();
    expect(restoredDatabase.getSettings()["portable-setting"]).toBe("kept");
    await restoredDatabase.close();
    expect(JSON.parse(await readFile(join(staged.stagingDirectory, "restored-secrets.json"), "utf8"))).toEqual(fixture.secrets);
    expect(await readFile(join(staged.stagingDirectory, "artifacts", "loop-ui-reviews", "review-1", "preview.png")))
      .toEqual(Buffer.from([1, 2, 3, 4]));
    expect(await readFile(join(staged.stagingDirectory, "artifacts", "skill-packages", "test-package", "SKILL.md"), "utf8"))
      .toBe("Pinned skill instructions");

    await fixture.database.close();
  });

  it("carries stored attachment files through a backup and restores them beside the database", async () => {
    const fixture = await createFixture();
    const provider = fixture.database.addProviderAccount({ providerType: "claude-code", label: "Claude", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
    const model = fixture.database.addModel({ providerAccountId: provider.id, modelId: "claude", displayName: "Claude", config: {}, capabilities: {}, enabled: true });
    const chat = fixture.database.createChat(provider.id, model.id, "Prompt");
    const image = Buffer.alloc(48 * 1024, 7);
    const step = fixture.database.appendChatEvent(chat.id, "output", "Image", "", {
      attachments: [{ fileName: "image.png", mimeType: "image/png", dataBase64: image.toString("base64") }],
    });
    const blobId = (JSON.parse(step.metadataJson) as { attachments: Array<{ blobId: string }> }).attachments[0]!.blobId;
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");

    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
    expect(await readFile(join(staged.stagingDirectory, "attachments", blobId.slice(0, 2), blobId))).toEqual(image);
    await fixture.database.close();

    await writePendingDataRestore(join(fixture.dataDirectory, "pending-restore.json"), staged.stagingDirectory);
    await rm(fixture.database.getAttachmentBlobDirectory(), { recursive: true, force: true });
    await applyPendingDataRestore({
      markerPath: join(fixture.dataDirectory, "pending-restore.json"),
      dataDirectory: fixture.dataDirectory,
      databaseFileName: "buildwarden.sqlite",
      secretsFileName: "secrets.json",
    });
    const restored = new BuildWardenDatabase(join(fixture.dataDirectory, "buildwarden.sqlite"));
    await restored.init();
    expect(restored.getAttachmentBlob(blobId)?.dataBase64).toBe(image.toString("base64"));
    await restored.close();
  });

  it("keeps only the newest rollback copy across restores", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const restore = async () => {
      const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
      await writePendingDataRestore(join(fixture.dataDirectory, "pending-restore.json"), staged.stagingDirectory);
      await applyPendingDataRestore({
        markerPath: join(fixture.dataDirectory, "pending-restore.json"),
        dataDirectory: fixture.dataDirectory,
        databaseFileName: "buildwarden.sqlite",
        secretsFileName: "secrets.json",
      });
    };
    await fixture.database.close();
    const rollbacks = async () => (await readdir(fixture.dataDirectory)).filter((name) => name.startsWith("restore-rollback-"));
    await restore();
    const first = await rollbacks();
    expect(first).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await restore();

    const left = await rollbacks();
    expect(left).toHaveLength(1);
    expect(left).not.toContain(first[0]);
    expect((await readdir(join(fixture.dataDirectory, left[0]!))).length).toBeGreaterThan(1);
  });

  // A folder name holds the time it was made; the clock may have gone back since.
  it.each([
    ["", -60_000],
    [" when the clock went back since", 60_000],
  ])("keeps the first rollback copy after a folder from an earlier version%s", async (_, legacyOffsetMs) => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const restore = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
      await writePendingDataRestore(join(fixture.dataDirectory, "pending-restore.json"), staged.stagingDirectory);
      await applyPendingDataRestore({
        markerPath: join(fixture.dataDirectory, "pending-restore.json"),
        dataDirectory: fixture.dataDirectory,
        databaseFileName: "buildwarden.sqlite",
        secretsFileName: "secrets.json",
      });
    };
    await fixture.database.close();
    // A restore of an earlier version failed and could not move its attachments back; its database
    // went back and is live now, so the next restore moves it into the first marked folder.
    const legacyName = `restore-rollback-${(Date.now() + legacyOffsetMs).toString(36)}`;
    const rollbacks = async () => (await readdir(fixture.dataDirectory))
      .filter((name) => name.startsWith("restore-rollback-") && name !== legacyName);
    const legacy = join(fixture.dataDirectory, legacyName);
    await mkdir(join(legacy, "attachments"), { recursive: true });
    await writeFile(join(legacy, "attachments", "only-copy.png"), "image", "utf8");
    await restore();
    const first = await rollbacks();
    expect(first).toHaveLength(1);
    await restore();
    const second = (await rollbacks()).filter((name) => !first.includes(name));
    expect(second).toHaveLength(1);
    await restore();

    const left = await rollbacks();
    expect(left).toHaveLength(2);
    expect(left).toContain(first[0]);
    expect(left).not.toContain(second[0]);
    expect(existsSync(join(fixture.dataDirectory, first[0]!, "buildwarden.sqlite"))).toBe(true);
    expect(await readFile(join(legacy, "attachments", "only-copy.png"), "utf8")).toBe("image");
  });

  it("removes no rollback folder while an earlier restore is unresolved", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const restore = async () => {
      const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
      await writePendingDataRestore(join(fixture.dataDirectory, "pending-restore.json"), staged.stagingDirectory);
      await applyPendingDataRestore({
        markerPath: join(fixture.dataDirectory, "pending-restore.json"),
        dataDirectory: fixture.dataDirectory,
        databaseFileName: "buildwarden.sqlite",
        secretsFileName: "secrets.json",
      });
    };
    await fixture.database.close();
    // A restore failed and could not move its database back; its secrets did go back, so they are
    // live now and belong with that database.
    const failed = join(fixture.dataDirectory, "restore-rollback-failed");
    await mkdir(failed, { recursive: true });
    await writeFile(join(failed, ".restore-incomplete"), "", "utf8");
    await writeFile(join(failed, "buildwarden.sqlite"), "old-database", "utf8");
    await writeFile(join(fixture.dataDirectory, "secrets.json"), "old-secrets", "utf8");
    await restore();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await restore();

    const rollbacks = (await readdir(fixture.dataDirectory)).filter((name) => name.startsWith("restore-rollback-"));
    expect(rollbacks).toHaveLength(3);
    const secretCopies = await Promise.all(rollbacks.map(async (name) =>
      existsSync(join(fixture.dataDirectory, name, "secrets.json"))
        ? readFile(join(fixture.dataDirectory, name, "secrets.json"), "utf8")
        : null));
    expect(secretCopies).toContain("old-secrets");
    expect(await readFile(join(failed, "buildwarden.sqlite"), "utf8")).toBe("old-database");
  });

  it("removes the rollback folder of a failed restore once everything moved back", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-restore-test-"));
    temporaryDirectories.push(dataDirectory);
    const stagingDirectory = join(dataDirectory, "restore-staging-test");
    await mkdir(stagingDirectory, { recursive: true });
    await writeFile(join(dataDirectory, "active.sqlite"), "old-database");
    await writeFile(join(dataDirectory, "active-secrets.json"), "old-secrets");
    // No staged database, so the restore fails after it moved the current data aside.
    await writeFile(join(stagingDirectory, "restored-secrets.json"), "new-secrets");
    const markerPath = join(dataDirectory, "pending-restore.json");
    await writePendingDataRestore(markerPath, stagingDirectory);

    await expect(applyPendingDataRestore({
      markerPath,
      dataDirectory,
      databaseFileName: "active.sqlite",
      secretsFileName: "active-secrets.json",
    })).rejects.toThrow(/missing its database/);

    expect(await readFile(join(dataDirectory, "active.sqlite"), "utf8")).toBe("old-database");
    expect((await readdir(dataDirectory)).some((name) => name.startsWith("restore-rollback-"))).toBe(false);
  });

  it("keeps the rollback copy of a restore that stopped before it activated the backup", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
    const markerPath = join(fixture.dataDirectory, "pending-restore.json");
    await writePendingDataRestore(markerPath, staged.stagingDirectory);
    await fixture.database.close();
    await writeFile(join(fixture.dataDirectory, "secrets.json"), "{}", "utf8");
    // The first attempt moved the current data aside, then the app stopped.
    const interrupted = join(fixture.dataDirectory, "restore-rollback-interrupted");
    await mkdir(interrupted, { recursive: true });
    for (const name of ["buildwarden.sqlite", "secrets.json"]) {
      await rename(join(fixture.dataDirectory, name), join(interrupted, name));
    }

    await expect(applyPendingDataRestore({
      markerPath,
      dataDirectory: fixture.dataDirectory,
      databaseFileName: "buildwarden.sqlite",
      secretsFileName: "secrets.json",
    })).resolves.toBe(true);

    // The only copy of the data from before the restore.
    expect((await readdir(interrupted)).sort()).toEqual(["buildwarden.sqlite", "secrets.json"]);
    expect(existsSync(join(fixture.dataDirectory, "buildwarden.sqlite"))).toBe(true);
  });

  it("keeps the rest of an interrupted restore's old data through later restores", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");
    const markerPath = join(fixture.dataDirectory, "pending-restore.json");
    const restore = async () => {
      const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
      await writePendingDataRestore(markerPath, staged.stagingDirectory);
      await applyPendingDataRestore({
        markerPath,
        dataDirectory: fixture.dataDirectory,
        databaseFileName: "buildwarden.sqlite",
        secretsFileName: "secrets.json",
      });
    };
    const staged = await fixture.service.stageImport(backupPath, "correct horse battery staple");
    await writePendingDataRestore(markerPath, staged.stagingDirectory);
    await fixture.database.close();
    await writeFile(join(fixture.dataDirectory, "secrets.json"), "{}", "utf8");
    const attachments = getAttachmentBlobDirectory(join(fixture.dataDirectory, "buildwarden.sqlite"));
    await mkdir(attachments, { recursive: true });
    await writeFile(join(attachments, "old-blob"), "image", "utf8");
    // The first attempt moved the database and secret store aside, then the app stopped before it
    // moved the attachments.
    const interrupted = join(fixture.dataDirectory, "restore-rollback-interrupted");
    await mkdir(interrupted, { recursive: true });
    await writeFile(join(interrupted, ".restore-incomplete"), "", "utf8");
    for (const name of ["buildwarden.sqlite", "secrets.json"]) {
      await rename(join(fixture.dataDirectory, name), join(interrupted, name));
    }
    await applyPendingDataRestore({ markerPath, dataDirectory: fixture.dataDirectory, databaseFileName: "buildwarden.sqlite", secretsFileName: "secrets.json" });
    const resumed = (await readdir(fixture.dataDirectory))
      .filter((name) => name.startsWith("restore-rollback-") && name !== "restore-rollback-interrupted");
    expect(resumed).toHaveLength(1);
    const oldBlob = join(fixture.dataDirectory, resumed[0]!, basename(attachments), "old-blob");
    expect(await readFile(oldBlob, "utf8")).toBe("image");

    await new Promise((resolve) => setTimeout(resolve, 5));
    await restore();

    expect(await readFile(oldBlob, "utf8")).toBe("image");
    expect((await readdir(interrupted)).sort()).toEqual([".restore-incomplete", "buildwarden.sqlite", "secrets.json"]);
  });

  it("rejects an incorrect password without leaving staged plaintext data", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");

    await expect(fixture.service.stageImport(backupPath, "incorrect password"))
      .rejects.toThrow(/password is incorrect|damaged/i);
    expect((await readdir(fixture.dataDirectory)).some((name) => name.startsWith("restore-staging-"))).toBe(false);

    await fixture.database.close();
  });

  it("marks welcome setup complete when restoring from the first-run dialog", async () => {
    const fixture = await createFixture();
    const backupPath = join(fixture.dataDirectory, "portable.bwarden");
    await fixture.service.exportTo(backupPath, "correct horse battery staple");

    const staged = await fixture.service.stageImport(
      backupPath,
      "correct horse battery staple",
      { skipWelcome: true },
    );
    const restoredDatabase = new BuildWardenDatabase(join(staged.stagingDirectory, "database.sqlite"));
    await restoredDatabase.init();
    expect(JSON.parse(restoredDatabase.getSettings()["welcomeCompletedCheckIds"] ?? "[]"))
      .toEqual(["project", "provider-models"]);
    await restoredDatabase.close();
    await fixture.database.close();
  });

  it("applies a staged restore on startup and retains the previous data as a rollback", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-restore-test-"));
    temporaryDirectories.push(dataDirectory);
    const stagingDirectory = join(dataDirectory, "restore-staging-test");
    await mkdir(join(stagingDirectory, "artifacts", "loop-ui-reviews"), { recursive: true });
    await writeFile(join(dataDirectory, "active.sqlite"), "old-database");
    await writeFile(join(dataDirectory, "active-secrets.json"), "old-secrets");
    await mkdir(join(dataDirectory, "loop-ui-reviews"), { recursive: true });
    await writeFile(join(dataDirectory, "loop-ui-reviews", "old.png"), "old-image");
    await writeFile(join(stagingDirectory, "database.sqlite"), "new-database");
    await writeFile(join(stagingDirectory, "restored-secrets.json"), "new-secrets");
    await writeFile(join(stagingDirectory, "artifacts", "loop-ui-reviews", "new.png"), "new-image");
    const markerPath = join(dataDirectory, "pending-restore.json");
    await writePendingDataRestore(markerPath, stagingDirectory);

    await expect(applyPendingDataRestore({
      markerPath,
      dataDirectory,
      databaseFileName: "active.sqlite",
      secretsFileName: "active-secrets.json",
    })).resolves.toBe(true);

    expect(await readFile(join(dataDirectory, "active.sqlite"), "utf8")).toBe("new-database");
    expect(await readFile(join(dataDirectory, "active-secrets.json"), "utf8")).toBe("new-secrets");
    expect(await readFile(join(dataDirectory, "loop-ui-reviews", "new.png"), "utf8")).toBe("new-image");
    const rollbackName = (await readdir(dataDirectory)).find((name) => name.startsWith("restore-rollback-"));
    expect(rollbackName).toBeTruthy();
    expect(await readFile(join(dataDirectory, rollbackName!, "active.sqlite"), "utf8")).toBe("old-database");
    expect(await readFile(join(dataDirectory, rollbackName!, "active-secrets.json"), "utf8")).toBe("old-secrets");
    expect(await readFile(join(dataDirectory, rollbackName!, "loop-ui-reviews", "old.png"), "utf8")).toBe("old-image");
    expect(existsSync(markerPath)).toBe(false);
  });

  it("removes staged data when the pending restore marker cannot be written", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-marker-test-"));
    temporaryDirectories.push(dataDirectory);
    const stagingDirectory = join(dataDirectory, "restore-staging-test");
    await mkdir(stagingDirectory, { recursive: true });
    await writeFile(join(stagingDirectory, "database.sqlite"), "staged-database");

    await expect(writePendingDataRestore(
      join(dataDirectory, "missing-parent", "pending-restore.json"),
      stagingDirectory,
    )).rejects.toThrow();

    expect(existsSync(stagingDirectory)).toBe(false);
  });

  it("does not publish a partial pending restore marker when its atomic write fails", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-atomic-marker-test-"));
    temporaryDirectories.push(dataDirectory);
    const stagingDirectory = join(dataDirectory, "restore-staging-test");
    const markerPath = join(dataDirectory, "pending-restore.json");
    await mkdir(stagingDirectory, { recursive: true });
    await writeFile(join(stagingDirectory, "database.sqlite"), "staged-database");

    await expect(writePendingDataRestore(markerPath, stagingDirectory, {
      write: async (temporaryMarkerPath) => {
        await writeFile(temporaryMarkerPath, '{"version":1');
        throw new Error("Injected partial marker write failure");
      },
      move: async () => {
        throw new Error("The partial marker must not be published");
      },
    })).rejects.toThrow(/partial marker write failure/i);

    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(stagingDirectory)).toBe(false);
    expect((await readdir(dataDirectory)).some((name) => name.startsWith("pending-restore.json.tmp-"))).toBe(false);
    await expect(applyPendingDataRestore({
      markerPath,
      dataDirectory,
      databaseFileName: "active.sqlite",
      secretsFileName: "active-secrets.json",
    })).resolves.toBe(false);
  });

  it("removes a pending restore marker whose JSON is not an object", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "buildwarden-invalid-marker-test-"));
    temporaryDirectories.push(dataDirectory);
    const markerPath = join(dataDirectory, "pending-restore.json");
    await writeFile(markerPath, "null");

    await expect(applyPendingDataRestore({
      markerPath,
      dataDirectory,
      databaseFileName: "active.sqlite",
      secretsFileName: "active-secrets.json",
    })).rejects.toThrow("The pending data restore marker is invalid.");

    expect(existsSync(markerPath)).toBe(false);
  });
});
