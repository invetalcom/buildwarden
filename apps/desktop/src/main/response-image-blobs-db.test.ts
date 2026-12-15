import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BuildWardenDatabase, RESPONSE_IMAGE_MIGRATION } from "@buildwarden/db";
import { getResponseSourceText } from "@buildwarden/shared";
import { afterEach, describe, expect, it } from "vitest";
import { backfillAttachmentBlobRefs, migrateResponseImages } from "./attachment-storage-maintenance";

const tempDirs: string[] = [];
const dbs: BuildWardenDatabase[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeFixture = async () => {
  const dir = mkdtempSync(join(tmpdir(), "buildwarden-response-images-"));
  tempDirs.push(dir);
  const db = new BuildWardenDatabase(join(dir, "buildwarden.sqlite"));
  await db.init();
  dbs.push(db);
  const project = db.addProject({ repoPath: "C:\\repo", baseBranch: "main", resolvedName: "Repo" });
  const provider = db.addProviderAccount({ providerType: "claude-code", label: "Claude", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "claude-sonnet", displayName: "Claude", config: {}, capabilities: {}, enabled: true });
  const run = db.createRun({
    projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "claude-code", mode: "code",
    workspaceType: "worktree", prompt: "Initial prompt", branchName: "main", worktreePath: "C:\\repo",
  });
  return { db, run, chat: db.createChat(provider.id, model.id, "Initial prompt") };
};

const dataUrl = (seed: number, mimeType = "image/png", size = 64 * 1024): string =>
  `data:${mimeType};base64,${Buffer.from(Array.from({ length: size }, (_, index) => (index * seed) % 251)).toString("base64")}`;
const image = (seed: number): string => `![Image](${dataUrl(seed)})`;
const later = () => Date.now() + 2 * 60 * 60 * 1000;

const blobFiles = (db: BuildWardenDatabase): string[] => {
  const directory = db.getAttachmentBlobDirectory();
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
};

const withRaw = <T>(db: BuildWardenDatabase, operation: (raw: DatabaseSync) => T): T => {
  const raw = new DatabaseSync(db.getFilePath());
  try {
    return operation(raw);
  } finally {
    raw.close();
  }
};
const storedStep = (db: BuildWardenDatabase, table: string, id: string) => withRaw(db, (raw) =>
  raw.prepare(`select content, metadata_json as metadataJson from ${table} where id = ?`).get(id) as { content: string; metadataJson: string });

describe("images in responses", () => {
  it("keeps them in files and gives the text back unchanged", async () => {
    const { db, run, chat } = await makeFixture();
    const text = `Before ${image(3)} between ![Two](${dataUrl(5, "image/svg+xml")} "Title") after`;

    const runStep = db.appendRunStep(run.id, "output", "Reply", text, JSON.stringify({ assistantKind: "text" }));
    const chatStep = db.appendChatEvent(chat.id, "output", "Reply", text, { assistantKind: "text" });

    expect(runStep.content).toBe(text);
    expect(chatStep.content).toBe(text);
    for (const [table, id] of [["run_steps", runStep.id], ["chat_steps", chatStep.id]] as const) {
      const stored = storedStep(db, table, id);
      expect(stored.content.length).toBeLessThan(300);
      expect(JSON.parse(stored.metadataJson)).toMatchObject({ assistantKind: "text" });
      expect(getResponseSourceText(stored)).toBe('Before ![Image]([embedded image]) between ![Two]([embedded image] "Title") after');
    }
    expect(blobFiles(db)).toHaveLength(2);
    expect(db.getRunSteps(run.id).at(-1)?.content).toBe(text);
    expect(db.getRunStep(run.id, runStep.id)?.content).toBe(text);
    expect(db.getStepContent("run", runStep.id)).toBe(text);
    expect(db.getChatSteps(chat.id).at(-1)?.content).toBe(text);
    expect(db.getInitialChatHistory(chat.id).steps.at(-1)?.content).toBe(text);
  });

  it("lets metadata readers skip loading the images of a chat", async () => {
    const { db, chat } = await makeFixture();
    const text = `Chart ${image(7)}`;
    const step = db.appendChatEvent(chat.id, "output", "Reply", text, { assistantKind: "text" });

    const stored = db.getStoredChatSteps(chat.id).find((entry) => entry.id === step.id);
    expect(stored?.content).not.toContain("data:image");
    expect(stored?.content.length).toBeLessThan(300);
    expect(stored?.metadataJson).toBe(db.getChatSteps(chat.id).find((entry) => entry.id === step.id)?.metadataJson);
    expect(db.getChatSteps(chat.id).find((entry) => entry.id === step.id)?.content).toBe(text);
  });

  it("leaves small images, unfinished ones and text that only looks like a reference alone", async () => {
    const { db, run } = await makeFixture();
    const texts = [
      `![Small](${dataUrl(3, "image/png", 100)})`,
      `![Streaming](${dataUrl(3)}`,
      `![Broken](data:image/png;base64,${"a*".repeat(40_000)})`,
      // Reading back would write the header in lower case.
      `![Upper](${dataUrl(3).replace(";base64,", ";BASE64,")})`,
      `![Reference](buildwarden-image:${"a".repeat(64)})`,
    ];
    for (const text of texts) {
      const step = db.appendRunStep(run.id, "output", "Reply", text);
      expect(storedStep(db, "run_steps", step.id)).toEqual({ content: text, metadataJson: "{}" });
      expect(db.getRunStep(run.id, step.id)?.content).toBe(text);
    }
    expect(blobFiles(db)).toHaveLength(0);
  });

  it("gives back each image with its own type when the same bytes come under two", async () => {
    const { db, run } = await makeFixture();
    const text = `![A](${dataUrl(3, "image/png")}) ![B](${dataUrl(3, "image/PNG")}) ![C](${dataUrl(3, "image/png")})`;
    const step = db.appendRunStep(run.id, "output", "Reply", text);

    expect(db.getRunStep(run.id, step.id)?.content).toBe(text);
    // The second one stays in the text, as the reference can name one type only.
    expect(storedStep(db, "run_steps", step.id).content.length).toBeGreaterThan(64 * 1024);
    expect(storedStep(db, "run_steps", step.id).content.length).toBeLessThan(100 * 1024);
    expect(blobFiles(db)).toHaveLength(1);
  });

  it("leaves an image inline when the text already shows its reference as text", async () => {
    const { db, run } = await makeFixture();
    const url = dataUrl(3);
    const hash = createHash("sha256").update(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")).digest("hex");
    const text = `Stored as \`buildwarden-image:${hash}\`: ![Image](${url}) and ![Other](${dataUrl(5)})`;
    const step = db.appendRunStep(run.id, "output", "Reply", text);

    expect(db.getRunStep(run.id, step.id)?.content).toBe(text);
    expect(storedStep(db, "run_steps", step.id).content).toContain(url);
    expect(blobFiles(db)).toHaveLength(1);
  });

  it("keeps quoted reference text when an update brings the image of a file the step already lists", async () => {
    const { db, run } = await makeFixture();
    const url = dataUrl(3);
    const hash = createHash("sha256").update(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")).digest("hex");
    const step = db.appendRunStep(run.id, "output", "Reply", `![Image](${url})`);
    expect(JSON.parse(storedStep(db, "run_steps", step.id).metadataJson)).toHaveProperty("responseImages");

    const text = `Stored as \`buildwarden-image:${hash}\`: ![Image](${url})`;
    db.updateRunStep(step.id, { content: text });
    expect(db.getRunStep(run.id, step.id)?.content).toBe(text);
    expect(storedStep(db, "run_steps", step.id).content).toContain(url);
  });

  it("keeps quoted reference text when an update brings back the image of a file that is gone", async () => {
    const { db, run } = await makeFixture();
    const url = dataUrl(3);
    const hash = createHash("sha256").update(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")).digest("hex");
    const step = db.appendRunStep(run.id, "output", "Reply", `![Image](${url})`);
    rmSync(db.getAttachmentBlobDirectory(), { recursive: true });
    expect(db.getRunStep(run.id, step.id)?.content).toBe(`![Image](buildwarden-image:${hash})`);

    const text = `Stored as \`buildwarden-image:${hash}\`: ![Image](${url})`;
    db.updateRunStep(step.id, { content: text });
    expect(db.getRunStep(run.id, step.id)?.content).toBe(text);
    expect(blobFiles(db)).toHaveLength(0);
  });

  it("reads text full of image markers in one pass", async () => {
    const { db, run } = await makeFixture();
    const adjacent = `${image(3)}${image(5)}`;
    const step = db.appendRunStep(run.id, "output", "Reply", adjacent);
    expect(storedStep(db, "run_steps", step.id).content.length).toBeLessThan(300);
    expect(db.getRunStep(run.id, step.id)?.content).toBe(adjacent);

    // Each of these took seconds when every marker searched to the end of the text.
    const texts = [
      "](data:image/".repeat(300_000),
      `${"](data:image/png;base64,AAAA".repeat(150_000)})`,
      `${"](data:image/png;base64,AAAA ".repeat(150_000)})`,
    ];
    for (const text of texts) {
      const startedAt = performance.now();
      const written = db.appendRunStep(run.id, "output", "Reply", text);
      db.updateRunStep(written.id, { content: `${text} ` });
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(storedStep(db, "run_steps", written.id).content).toBe(`${text} `);
    }
  });

  it("follows a reply that streams, and metadata that arrives on its own", async () => {
    const { db, run, chat } = await makeFixture();
    const runStep = db.appendRunStep(run.id, "output", "Reply", "Start");
    const chatStep = db.appendChatEvent(chat.id, "output", "Reply", "Start");
    const text = `Start ${image(3)}`;

    expect(db.updateRunStep(runStep.id, { content: text }).content).toBe(text);
    expect(db.updateChatStep(chatStep.id, { content: text }).content).toBe(text);
    expect(db.updateRunStep(runStep.id, { metadataJson: JSON.stringify({ done: true }) }).content).toBe(text);
    expect(db.updateChatStep(chatStep.id, { title: "Done", metadataJson: JSON.stringify({ done: true }) }).content).toBe(text);
    expect(db.getRunStep(run.id, runStep.id)).toMatchObject({ content: text });
    expect(JSON.parse(db.getRunStep(run.id, runStep.id)!.metadataJson)).toMatchObject({ done: true });
    expect(db.getChatSteps(chat.id).at(-1)).toMatchObject({ title: "Done", content: text });

    // The final text of a reply replaces the streamed one, and its image with it.
    const final = `Done ${image(5)}`;
    db.updateRunStep(runStep.id, { content: final, metadataJson: JSON.stringify({ done: true }) });
    expect(db.getRunStep(run.id, runStep.id)?.content).toBe(final);
    db.updateRunStep(runStep.id, { content: "No image" });
    expect(storedStep(db, "run_steps", runStep.id)).toEqual({ content: "No image", metadataJson: JSON.stringify({ done: true }) });
  });

  it("shares the files with bookmarks and copies, and removes them once nothing shows them", async () => {
    const { db, run, chat } = await makeFixture();
    await backfillAttachmentBlobRefs(db);
    const text = `Reply ${image(3)}`;
    db.appendChatEvent(chat.id, "output", "Reply", text);
    db.addChatBookmark(chat.id);
    db.copyRunSteps(run.id, [{ ...db.getChatSteps(chat.id).at(-1)!, runId: run.id }]);
    expect(blobFiles(db)).toHaveLength(1);

    db.deleteChat(chat.id);
    db.collectUnreferencedAttachmentBlobs(60 * 60 * 1000, later());
    expect(db.getRunSteps(run.id).at(-1)?.content).toBe(text);
    const bookmark = db.listBookmarkEntries()[0]!;
    expect(db.getBookmarkWithSteps(bookmark.id)?.steps.at(-1)?.content).toBe(text);

    db.removeBookmarkById(bookmark.id);
    db.removeChatBookmark(chat.id);
    db.deleteRun(run.id);
    expect(db.collectUnreferencedAttachmentBlobs(60 * 60 * 1000, later()).removed).toBe(1);
  });

  it("moves the images of earlier versions once", async () => {
    const { db, run } = await makeFixture();
    await backfillAttachmentBlobRefs(db);
    const text = `Reply ${image(3)}`;
    withRaw(db, (raw) => {
      const insert = raw.prepare("insert into run_steps (id, run_id, event_type, title, content, metadata_json, created_at) values (?, ?, 'output', 'Reply', ?, ?, ?)");
      for (let index = 0; index < 6; index += 1) insert.run(`old-${String(index)}`, run.id, text, JSON.stringify({ index }), new Date().toISOString());
      // Cleanup could not know about a file that this step would refer to.
      insert.run("broken", run.id, text, "not json", new Date().toISOString());
    });

    expect(await migrateResponseImages(db, async () => {})).toEqual({ moved: 6, skipped: false });
    expect(await migrateResponseImages(db, async () => {})).toEqual({ moved: 0, skipped: true });
    expect(db.isDataMigrationComplete(RESPONSE_IMAGE_MIGRATION)).toBe(true);
    expect(storedStep(db, "run_steps", "old-5").content.length).toBeLessThan(200);
    expect(storedStep(db, "run_steps", "broken").content).toBe(text);
    expect(db.collectUnreferencedAttachmentBlobs(60 * 60 * 1000, later()).removed).toBe(0);
    for (const step of db.getRunSteps(run.id)) if (step.title === "Reply") expect(step.content).toBe(text);
  });

  it("keeps the reference of a file that is gone", async () => {
    const { db, run } = await makeFixture();
    const step = db.appendRunStep(run.id, "output", "Reply", `Reply ${image(3)}`);
    rmSync(db.getAttachmentBlobDirectory(), { recursive: true });

    const read = db.getRunStep(run.id, step.id)!;
    expect(read.content).toMatch(/^Reply !\[Image\]\(buildwarden-image:[a-f0-9]{64}\)$/);
    db.updateRunStep(step.id, { content: read.content });
    expect(JSON.parse(storedStep(db, "run_steps", step.id).metadataJson)).toHaveProperty("responseImages");
  });
});
