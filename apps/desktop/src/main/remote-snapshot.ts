import { createHash } from "node:crypto";
import { APP_SETTING_KEYS, type AppSnapshot, type ProjectSnapshot, type RemoteProjectSnapshot, type RemoteSnapshotUpdate } from "@buildwarden/shared";

/** Settings only the host reads: the theme and Home layout an agent replaced, kept for its undo. */
const HOST_ONLY_SETTINGS: readonly string[] = [APP_SETTING_KEYS.designSchemePrevious, APP_SETTING_KEYS.homeLayoutPrevious];

/**
 * The snapshot for a remote poll. It leaves out the run lists clients derive from `runs` and the
 * settings only the host reads, and it leaves out the whole body while the client already has it:
 * most polls while an agent works find nothing new.
 */
export const remoteSnapshotUpdate = (snapshot: AppSnapshot, knownRevision: string | null): RemoteSnapshotUpdate => {
  const settings = { ...snapshot.settings };
  for (const key of HOST_ONLY_SETTINGS) delete settings[key];
  const compact = {
    ...snapshot,
    settings,
    projects: snapshot.projects.map((project): RemoteProjectSnapshot => {
      const compactProject: Partial<ProjectSnapshot> = { ...project };
      delete compactProject.activeRuns;
      delete compactProject.recentRuns;
      return compactProject as RemoteProjectSnapshot;
    }),
  };
  const revision = createHash("sha256").update(JSON.stringify(compact)).digest("base64url");
  return { revision, snapshot: revision === knownRevision ? null : compact };
};
