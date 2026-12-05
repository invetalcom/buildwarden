import { Component, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "../ui/button";

/**
 * Contains a failed load of a code-split panel, such as the terminal or the diff viewer, so it does
 * not take the rest of the window with it. A lazy component keeps its rejected load, so the way
 * back is reloading the window.
 */
export class LazyPanelErrorBoundary extends Component<{
  children: ReactNode;
  fallback?: ReactNode;
  label: string;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div role="alert" className="flex h-full min-h-24 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-[var(--ec-muted)]">
        <span>The {this.props.label} could not be loaded.</span>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5" onClick={() => window.location.reload()}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          Reload BuildWarden
        </Button>
      </div>
    );
  }
}
