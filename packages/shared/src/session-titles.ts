/** Optional fields keep older snapshots and connected hosts compatible. */
export interface SessionTitleFields {
  /** Saved display title; hidden by the host while the feature is disabled. */
  title?: string | null;
  titleGenerationEnabled?: boolean | number;
  titleGenerationPending?: boolean | number;
}

export const SESSION_TITLE_MAX_LENGTH = 120;

export const normalizeSessionTitle = (value: string): string => value.trim().replace(/\s+/gu, " ");

export const sessionTitle = (session: SessionTitleFields & { prompt: string }, fallback = "Untitled"): string => {
  if (session.title?.trim()) return session.title.trim();
  const prompt = session.prompt.trim() || fallback;
  if (!session.titleGenerationEnabled) return prompt;
  const seed = normalizeSessionTitle(prompt);
  return seed.length <= SESSION_TITLE_MAX_LENGTH ? seed : `${seed.slice(0, SESSION_TITLE_MAX_LENGTH - 1)}…`;
};

const COMMIT_SUBJECT_MAX_LENGTH = 72;

/** Commit subject for a run until the user writes one: its title, cut at a word to fit a subject line. */
export const defaultRunCommitMessage = (run: SessionTitleFields & { prompt: string }): string => {
  const subject = normalizeSessionTitle(sessionTitle(run, "Apply run changes"));
  if (subject.length <= COMMIT_SUBJECT_MAX_LENGTH) return subject;
  const cut = subject.slice(0, COMMIT_SUBJECT_MAX_LENGTH - 2);
  const lastSpace = cut.lastIndexOf(" ");
  // Without a space to cut at, the cut can fall inside an emoji; half of one is not valid text.
  const start = lastSpace > 0 ? cut.slice(0, lastSpace) : subject.slice(0, COMMIT_SUBJECT_MAX_LENGTH - 3).replace(/[\uD800-\uDBFF]$/u, "");
  return `${start.trim()}...`;
};
