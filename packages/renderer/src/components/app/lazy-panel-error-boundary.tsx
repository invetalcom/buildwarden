import { Component, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "../ui/button";

/**
 * Contains a failed load of a code-split panel, such as the terminal or the diff viewer, so it does
 * not take the rest of the window with it. A lazy component keeps its rejected load, so the way
 * back is reloading the window. A dialog has no place of its own in the page, so with `floating`
 * the message floats over the window instead.
 */
export interface LazyPanelErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
  floating?: boolean;
  label: string;
  /** Offers a Close action next to Reload, for an overlay whose own close control did not load. */
  onDismiss?: () => void;
  /** Clears a caught error when the caller navigates without remounting healthy subtrees. */
  resetKey?: string;
}

export class LazyPanelErrorBoundary extends Component<LazyPanelErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prevProps: Readonly<LazyPanelErrorBoundaryProps>) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div
        role="alert"
        className={this.props.floating
          ? "fixed bottom-6 left-1/2 z-[65] flex max-w-[min(90vw,24rem)] -translate-x-1/2 flex-col items-center gap-2 rounded-lg bg-[var(--ec-panel)] px-4 py-3 text-center text-xs text-[var(--ec-muted)] shadow-lg backdrop-blur"
          : "flex h-full min-h-24 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-[var(--ec-muted)]"}
      >
        <span>The {this.props.label} could not be loaded.</span>
        <div className="flex items-center gap-1.5">
          {this.props.onDismiss ? (
            <Button type="button" variant="ghost" size="sm" className="h-7" onClick={this.props.onDismiss}>
              Close
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5" onClick={() => window.location.reload()}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            Reload BuildWarden
          </Button>
        </div>
      </div>
    );
  }
}
