import type {
  CreateProjectForgeIssueInput,
  ListProjectForgeIssuesInput,
  ProjectForgeIssueDetails,
  ProjectForgeIssueLabel,
  ProjectForgeIssueLinkedRequest,
  ProjectForgeIssueMilestone,
  ProjectForgeIssueSubIssue,
  ProjectForgeIssueTimelineItem,
  ProjectForgeUserSummary,
  UpdateProjectForgeIssueInput,
} from "@buildwarden/shared";

export const FORGE_ISSUE_PAGE_SIZE = 50;
/** Timeline pages of 100 entries read for one issue before the rest is cut off. */
export const FORGE_ISSUE_TIMELINE_MAX_PAGES = 3;

/** What the saved token may do with issues. Only resolved when a token exists. */
export interface ForgeIssueTokenAccess {
  canWrite: boolean;
  canTriage: boolean;
  viewer: string | null;
  /** False when the repository has its issue tracker switched off. */
  issuesEnabled: boolean;
}

export interface ForgeIssueListPage {
  /** Full issues including the description, so opening one can skip a second request. */
  items: ProjectForgeIssueDetails[];
  hasMore: boolean;
}

export interface ForgeIssueThread {
  issue: ProjectForgeIssueDetails;
  timeline: ProjectForgeIssueTimelineItem[];
  linkedRequests: ProjectForgeIssueLinkedRequest[];
  subIssues: ProjectForgeIssueSubIssue[];
  warnings: string[];
}

export interface ForgeIssueRepositoryMetadata {
  labels: ProjectForgeIssueLabel[];
  milestones: ProjectForgeIssueMilestone[];
  assignees: ProjectForgeUserSummary[];
  warnings: string[];
}

export interface ForgeIssueListQuery extends Omit<ListProjectForgeIssuesInput, "refresh"> {
  /** Username `@me` resolves to; `null` without a token. */
  viewer: string | null;
}

export interface ForgeIssueProvider {
  resolveTokenAccess(): Promise<ForgeIssueTokenAccess>;
  listIssues(query: ForgeIssueListQuery): Promise<ForgeIssueListPage>;
  /**
   * @param known A recently listed copy of the issue. When given, the provider does not fetch the issue again.
   */
  getIssueThread(issueNumber: number, known?: ProjectForgeIssueDetails | null): Promise<ForgeIssueThread>;
  /** The issue alone, without its conversation. */
  getIssue(issueNumber: number): Promise<ProjectForgeIssueDetails>;
  getMetadata(): Promise<ForgeIssueRepositoryMetadata>;
  createIssue(input: CreateProjectForgeIssueInput): Promise<ProjectForgeIssueDetails>;
  updateIssue(input: UpdateProjectForgeIssueInput): Promise<ProjectForgeIssueDetails>;
  addComment(issueNumber: number, body: string): Promise<{ url: string | null }>;
  /**
   * Short-lived download addresses of the attachments shown in an issue and its comments, by attachment id.
   * Only hosts that hide attachments behind signed addresses implement this.
   */
  discoverSignedImages?(issueNumber: number, includeReviews: boolean, signal: AbortSignal, found: (assetId: string, url: string) => void): Promise<void>;
}

export const forgeIssueBodyPreview = (body: string): string =>
  body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~[\]()!|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);

export const sortForgeIssueTimeline = (items: ProjectForgeIssueTimelineItem[]): ProjectForgeIssueTimelineItem[] =>
  [...items].sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""));

/**
 * Keeps the strongest relation when the same request is both mentioned and closing.
 * Requests are told apart by their address: two repositories can each have a request with the same number.
 */
export const mergeForgeIssueLinkedRequests = (requests: ProjectForgeIssueLinkedRequest[]): ProjectForgeIssueLinkedRequest[] => {
  const byUrl = new Map<string, ProjectForgeIssueLinkedRequest>();
  for (const request of requests) {
    const current = byUrl.get(request.url);
    if (!current || (current.relation === "mentions" && request.relation === "closes")) {
      byUrl.set(request.url, current ? { ...current, ...request } : request);
    }
  }
  return [...byUrl.values()].sort((left, right) => right.number - left.number);
};
