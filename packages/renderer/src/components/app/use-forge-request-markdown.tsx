import { absolutizeForgeIssueUploads, type ProjectForgeRequestSummary } from "@buildwarden/shared";
import { useMemo } from "react";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { ResponseImage, type MarkdownImage } from "../ui/response-image";
import { ProjectIssueImage, type IssueImageHost } from "./ProjectIssueImage";
import { createIssueImageLoader } from "./project-issue-images";

/** Keep one bounded attachment cache per project panel, shared by the description and comments. */
export const useForgeRequestMarkdown = (
  client: BuildWardenClient,
  projectId: string,
  request: ProjectForgeRequestSummary | undefined,
) => {
  const load = useMemo(() => createIssueImageLoader(async (url, issueNumber) =>
    (await client.getProjectForgeIssueImage(projectId, { url, issueNumber })).dataUrl,
  ), [client, projectId]);
  const provider = request?.provider;
  const number = request?.number;
  const webBaseUrl = request?.url.replace(/\/-\/merge_requests\/\d+.*$/, "");
  return useMemo(() => {
    const host: IssueImageHost | null = provider && webBaseUrl && number && client.capabilities.gitMutations
      ? { provider, webBaseUrl, load: (url) => load(url, number) }
      : null;
    return {
      markdown: (body: string) => provider && webBaseUrl ? absolutizeForgeIssueUploads(body, provider, webBaseUrl) : body,
      renderImage: (image: MarkdownImage) => host
        ? <ProjectIssueImage {...image} host={host} forgeRequest />
        : <ResponseImage {...image} forgeRequest />,
    };
  }, [client.capabilities.gitMutations, load, number, provider, webBaseUrl]);
};
