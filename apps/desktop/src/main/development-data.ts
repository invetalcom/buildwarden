import { BuildWardenDatabase } from "@buildwarden/db";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

export const PROD_DB_FILE_NAME = "buildwarden.sqlite";
export const DEV_DB_FILE_NAME = "buildwarden_dev.sqlite";
export const PROD_SECRETS_FILE_NAME = "secrets.json";
export const DEV_SECRETS_FILE_NAME = "secrets_dev.json";

/** Hold the keys that decrypt the secrets, so a copy without them is of no use. */
const SECRET_KEY_FILES = ["Local State", "secret.key"];
/** What the window remembers. Chromium may be writing it, and it can do without. */
const WINDOW_STATE = ["window-theme.json", "renderer-origin-migrated", "renderer-origin-local-storage-migrated", "Local Storage", "IndexedDB"];
const STAGING_DIRECTORY = "data-import";
/** Files of the installed app, and leftovers of an interrupted backup or restore. The database is copied on its own. */
const NOT_COPIED = /^(buildwarden(_dev)?\.sqlite|buildwarden-attachments$|secrets\.json|backup-export-|restore-staging-|restore-rollback-)/;

const copy = (from: string, to: string): void => {
  if (!existsSync(from)) return;
  // Creating a link needs extra rights on Windows, and an agent's link may lead anywhere.
  cpSync(from, to, { recursive: true, filter: (path) => !lstatSync(path).isSymbolicLink() });
};

/**
 * Copies the data of a development build out of the folder it once shared with the installed app. The old
 * folder stays as it is, and another app may have it open. Does nothing once the new folder has data.
 */
export const importDevelopmentData = async (from: string, to: string): Promise<boolean> => {
  const oldData = join(from, "data");
  const newData = join(to, "data");
  const oldDatabase = join(oldData, DEV_DB_FILE_NAME);
  if (existsSync(newData) || !existsSync(oldDatabase)) return false;

  // Renamed at the very end, so an interrupted import starts over.
  const staging = join(to, STAGING_DIRECTORY);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const name of SECRET_KEY_FILES) copy(join(from, name), join(to, name));
  for (const name of WINDOW_STATE) {
    try {
      copy(join(from, name), join(to, name));
    } catch (error) {
      rmSync(join(to, name), { recursive: true, force: true });
      console.warn(`[buildwarden:warn] Could not copy ${name} into the development data folder.`, error);
    }
  }
  // The database first: files that an app still running adds later are copied without rows that refer to
  // them, never the other way round. A file of the snapshot is gone before its copy only if that app deleted
  // what referred to it in the meantime, so the copy lacks it only for history the user had just removed.
  const stagedDatabase = join(staging, DEV_DB_FILE_NAME);
  const source = new DatabaseSync(oldDatabase, { readOnly: true });
  try {
    await backup(source, stagedDatabase, { rate: 1_000_000 });
  } finally {
    source.close();
  }
  for (const name of readdirSync(oldData)) {
    if (!NOT_COPIED.test(name)) copy(join(oldData, name), join(staging, name));
  }
  const database = new BuildWardenDatabase(stagedDatabase);
  await database.init();
  try {
    database.rebaseManagedArtifactPaths(oldData, newData);
  } finally {
    await database.close();
  }
  renameSync(staging, newData);
  return true;
};
