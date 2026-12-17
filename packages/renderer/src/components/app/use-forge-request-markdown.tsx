import { absolutizeForgeIssueUploads, type ProjectForgeRequestSummary } from "@buildwarden/shared";
import { useMemo } from "react";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { ResponseImage, type MarkdownImage } from "../ui/response-image";
import { ProjectIssueImage, type IssueImageHost } from "./ProjectIssueImage";
import { createIssueImageLoader } from "./project-issue-images";

/** Keep signed lookups scoped to the request whose description and comments contain the image. */
export const useForgeRequestMarkdown = (
  client: BuildWardenClient,
  projectId: string,
  request: ProjectForgeRequestSummary | undefined,
) => {
  const provider = request?.provider;
  const number = request?.number;
  const webBaseUrl = request?.url.replace(/\/-\/merge_requests\/\d+.*$/, "");
  return useMemo(() => {
    const load = createIssueImageLoader(async (url, issueNumber) =>
      (await client.getProjectForgeIssueImage(projectId, {
        url, issueNumber, includeReviews: provider === "github",
      })).dataUrl,
    );
    const host: IssueImageHost | null = provider && webBaseUrl && number && client.capabilities.gitMutations
      ? { provider, webBaseUrl, load: (url, signal) => load(url, number, signal) }
      : null;
    return {
      markdown: (body: string) => provider && webBaseUrl ? absolutizeForgeIssueUploads(body, provider, webBaseUrl) : body,
      renderImage: (image: MarkdownImage) => host
        ? <ProjectIssueImage {...image} host={host} forgeRequest />
        : <ResponseImage {...image} forgeRequest />,
    };
  }, [client, projectId, number, provider, webBaseUrl]);
};
