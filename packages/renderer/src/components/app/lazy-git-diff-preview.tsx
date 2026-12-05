import { forwardRef, lazy, Suspense, useState, type ComponentPropsWithoutRef } from "react";
import type { GitDiffPreview as LoadedGitDiffPreviewComponent, GitDiffPreviewHandle } from "./git-diff-preview";
import { LazyPanelErrorBoundary } from "./lazy-panel-error-boundary";

type LoadedGitDiffPreview = typeof LoadedGitDiffPreviewComponent;
type GitDiffPreviewProps = ComponentPropsWithoutRef<LoadedGitDiffPreview>;

let loaded: LoadedGitDiffPreview | null = null;
let loading: Promise<LoadedGitDiffPreview> | null = null;

/** Starts loading the diff viewer ahead of its first use, for example in tests that render synchronously. */
// eslint-disable-next-line react-refresh/only-export-components
export const preloadGitDiffPreview = (): Promise<LoadedGitDiffPreview> =>
  (loading ??= import("./git-diff-preview").then((module) => {
    loaded = module.GitDiffPreview;
    return module.GitDiffPreview;
  }).catch((error: unknown) => {
    loading = null;
    throw error;
  }));

const LazyGitDiffPreview = lazy(() => preloadGitDiffPreview().then((component) => ({ default: component })));

/**
 * The diff viewer (@pierre/diffs and its renderer, about 0.35 MB) loads the first time a diff is
 * shown, instead of with every run, chat and project page that might show one. Once loaded, it
 * renders directly.
 */
export const GitDiffPreview = forwardRef<GitDiffPreviewHandle, GitDiffPreviewProps>(function GitDiffPreview(props, ref) {
  // Chosen once per mount: switching from the lazy tree to the direct one after the first load
  // would remount the viewer and reset its state, such as which files are collapsed.
  const [Loaded] = useState(() => loaded);
  if (Loaded) {
    return <Loaded ref={ref} {...props} />;
  }
  return (
    <LazyPanelErrorBoundary label="diff viewer">
      <Suspense fallback={null}>
        <LazyGitDiffPreview ref={ref} {...props} />
      </Suspense>
    </LazyPanelErrorBoundary>
  );
});
