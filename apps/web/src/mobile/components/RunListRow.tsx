import { memo, useLayoutEffect, useRef } from "react";
import { ProviderBrandIcon } from "@buildwarden/renderer/icons";
import { InstanceBadge } from "@buildwarden/renderer";
import { GitBranch, GitPullRequest, MessageCircleQuestion } from "lucide-react";
import type { RunListItem } from "../data/selectors";
import { needsAttention } from "../data/selectors";
import { relativeTime, runTitle } from "../lib/format";
import { RunStatusPill } from "./StatusPill";
import { mobileForgeColor } from "../lib/forge";

/** The age label each run's row last showed, so a snapshot still refreshes "5m ago" labels. */
const rowAge = new WeakMap<RunListItem["run"], string>();

const RunListRowView = ({
  item,
  showProject = true,
  onOpen,
}: {
  item: RunListItem;
  showProject?: boolean;
  onOpen: (runId: string) => void;
}) => {
  const { run, project } = item;
  const attention = needsAttention(run);
  const age = relativeTime(run.lastUserInputAt ?? run.updatedAt);
  rowAge.set(run, age);
  // Screens pass a new handler every render; the row reads the latest one when tapped.
  const openRef = useRef(onOpen);
  useLayoutEffect(() => { openRef.current = onOpen; });

  return (
    <button
      type="button"
      onClick={() => openRef.current(run.id)}
      className="m-tap flex w-full flex-col gap-1 border-b border-[var(--ec-border)] px-4 py-2.5 text-left transition active:bg-[var(--ec-hover)]"
    >
      <div className="flex items-start gap-2">
        <span className="m-wrap-anywhere line-clamp-2 min-w-0 flex-1 text-[13.5px] font-medium leading-5">
          {runTitle(run)}
        </span>
        <span className="shrink-0 pt-0.5 text-[11px] text-[var(--ec-faint)]">
          {age}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <InstanceBadge entityId={run.id} />
        {/* Rides the meta line at the same size as the icons already there, so rows keep their height. */}
        <ProviderBrandIcon harnessType={run.harnessType} className="size-3.5 shrink-0" />
        <RunStatusPill run={run} />
        {run.forgeRequest ? (
          <span
            className="inline-flex items-center"
            style={{ color: mobileForgeColor[run.forgeRequest.readiness] }}
            aria-label={`${run.forgeRequest.provider === "github" ? "PR" : "MR"} #${String(run.forgeRequest.number)} ${run.forgeRequest.readiness}`}
          >
            <GitPullRequest className="size-3.5" />
          </span>
        ) : null}
        {attention ? (
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ec-warning)]">
            <MessageCircleQuestion className="size-3" />
            Needs you
          </span>
        ) : null}
        {showProject ? <span className="truncate text-[11px] text-[var(--ec-muted)]">{project.project.name}</span> : null}
        {run.branchName ? (
          <span className="m-mono inline-flex min-w-0 items-center gap-1 text-[11px] text-[var(--ec-faint)]">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate">{run.branchName}</span>
          </span>
        ) : null}
      </div>
    </button>
  );
};

/**
 * Lists are rebuilt for every snapshot, with a new item per run. A row re-renders only when its run
 * record (kept by identity when unchanged), the project name it shows, or its age label changes.
 */
export const RunListRow = memo(RunListRowView, (previous, next) =>
  previous.item.run === next.item.run
  && relativeTime(previous.item.run.lastUserInputAt ?? previous.item.run.updatedAt) === rowAge.get(previous.item.run)
  && previous.showProject === next.showProject
  // Screens that leave showProject out get the default, which shows the name.
  && (next.showProject === false || previous.item.project.project.name === next.item.project.project.name));
