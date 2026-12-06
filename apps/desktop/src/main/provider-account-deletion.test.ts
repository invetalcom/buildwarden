import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppController } from "./app-controller";
import { HostEventBus } from "./host-events";

const tracked: Array<{ db: BuildWardenDatabase; directory: string }> = [];

type ControllerSecrets = ConstructorParameters<typeof AppController>[1];
type ControllerDesktop = ConstructorParameters<typeof AppController>[3];

const makeDesktopStub = (): ControllerDesktop => ({
  pickProjectDirectory: async () => null,
  pickIdeExecutable: async () => null,
  openPathInFileManager: async () => ({ ok: true }),
  openExternalUrl: async () => ({ ok: true }),
  launchIdeWithFolder: async () => undefined,
});

const makeHarness = async () => {
  const directory = await mkdtemp(join(tmpdir(), "buildwarden-provider-delete-"));
  const db = new BuildWardenDatabase(join(directory, "state.sqlite"));
  await db.init();
  tracked.push({ db, directory });

  const secretsMap = new Map<string, string>();
  const deleteSecret = vi.fn(async (ref: string) => {
    secretsMap.delete(ref);
  });
  const secrets: ControllerSecrets = {
    readSecret: vi.fn(async (ref: string) => secretsMap.get(ref) ?? null),
    saveSecret: vi.fn(async (ref: string, value: string) => {
      secretsMap.set(ref, value);
    }),
    deleteSecret,
  };

  const controller = new AppController(
    db,
    secrets,
    directory,
    makeDesktopStub(),
    { killForRunId: () => undefined },
    new HostEventBus(),
  );
  const project = db.addProject({ repoPath: join(directory, "repo"), baseBranch: "main", resolvedName: "Repo" });
  const provider = db.addProviderAccount({
    providerType: "ai-sdk",
    label: "OpenAI",
    apiBaseUrl: null,
    apiKeyRef: "provider:test-key",
    configJson: "{}",
  });
  secretsMap.set(provider.apiKeyRef, "sk-live-secret");
  const model = db.addModel({ providerAccountId: provider.id, modelId: "gpt-5", displayName: "GPT-5", enabled: true });

  return { db, controller, secrets, deleteSecret, secretsMap, project, provider, model };
};

afterEach(async () => {
  for (const entry of tracked.splice(0)) {
    await entry.db.close();
    await rm(entry.directory, { recursive: true, force: true });
  }
});

describe("provider account deletion reference checks", () => {
  it("counts chat references and refuses to delete the provider or its secret", async () => {
    const { db, controller, deleteSecret, secretsMap, provider, model } = await makeHarness();
    db.createChat(provider.id, model.id, "Hello");

    expect(db.countProviderAccountReferences(provider.id)).toBe(1);
    await expect(controller.deleteProviderAccount(provider.id)).rejects.toThrow("cannot be deleted");
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(secretsMap.get(provider.apiKeyRef)).toBe("sk-live-secret");
  });

  it("counts project insight and Lab thread references", async () => {
    const { db, project, provider, model } = await makeHarness();
    db.upsertProjectInsight({
      projectId: project.id,
      kind: "activity",
      title: "Activity",
      summary: "Summary",
      dataJson: "{}",
      modelId: model.id,
    });
    expect(db.countProviderAccountReferences(provider.id)).toBe(1);

    db.createProjectLabThread({
      projectId: project.id,
      kind: "implementation",
      mode: "new-feature",
      status: "queued",
      origin: "manual",
      title: "Idea",
      summary: "Summary",
      implementationModelId: model.id,
    });
    expect(db.countProviderAccountReferences(provider.id)).toBe(2);
  });

  it("preserves the secret if database deletion fails unexpectedly", async () => {
    const { db, controller, deleteSecret, secretsMap, provider } = await makeHarness();
    vi.spyOn(db, "deleteProviderAccount").mockImplementation(() => {
      throw new Error("FOREIGN KEY constraint failed");
    });

    await expect(controller.deleteProviderAccount(provider.id)).rejects.toThrow("FOREIGN KEY constraint failed");
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(secretsMap.get(provider.apiKeyRef)).toBe("sk-live-secret");
  });

  it("deletes DB rows before removing the secret when unreferenced", async () => {
    const { db, controller, deleteSecret, secretsMap, provider } = await makeHarness();
    const order: string[] = [];
    const originalDelete = db.deleteProviderAccount.bind(db);
    vi.spyOn(db, "deleteProviderAccount").mockImplementation((id) => {
      order.push("db");
      originalDelete(id);
    });
    deleteSecret.mockImplementation(async (ref: string) => {
      order.push("secret");
      secretsMap.delete(ref);
    });

    await controller.deleteProviderAccount(provider.id);

    expect(order).toEqual(["db", "secret"]);
    expect(db.listProviderAccounts()).toHaveLength(0);
    expect(secretsMap.has(provider.apiKeyRef)).toBe(false);
  });
});
