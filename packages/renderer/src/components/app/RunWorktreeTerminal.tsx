import { useEffect, useRef, useState, type RefObject } from "react";
import type { RunTerminalDataPayload, RunTerminalExitPayload } from "@buildwarden/shared";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { cn } from "../../lib/cn";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { useLatestRef } from "../../lib/use-latest-ref";
import { Button } from "../ui/button";
import { runWorktreeTerminalSessionId } from "./run-worktree-terminal-session";
import { observeTerminalThemeChanges, readTerminalFont, readTerminalTheme } from "./run-worktree-terminal-theme";
import { writeClipboardText } from "../../lib/clipboard";

const MIN_START_PX = 48;
const MIN_COLS = 20;
const MIN_ROWS = 5;

export type RunWorktreeTerminalProps = {
  runId: string;
  sessionId?: string;
  cwd: string;
  disabled?: boolean;
  /** When false, PTY/xterm stay mounted but the panel is hidden (off-screen); refit when this becomes true. */
  uiActive?: boolean;
  openLinksInApp?: boolean;
  onOpenUrlInApp?: (url: string) => void;
  className?: string;
};

const TerminalSurface = ({ disabled, error, cwd, containerRef, className }: Pick<RunWorktreeTerminalProps, "disabled" | "cwd" | "className"> & {
  error: string | null;
  containerRef: RefObject<HTMLDivElement | null>;
}) => {
  const buildwarden = useBuildWardenClient();
  if (disabled) {
    return (
      <div className={cn("rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] p-4 text-sm text-[var(--ec-muted)]", className)}>
        Workspace path is not available. Open the project folder in your system terminal instead.
      </div>
    );
  }

  return (
    <div data-ui="terminal" className={cn("flex min-h-0 flex-col overflow-hidden rounded-md bg-[var(--ec-terminal-bg)]", className)}>
      {error && (
        <div className="flex flex-col gap-2 border-b border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)] px-3 py-2">
          <p className="text-xs text-[var(--ec-danger)]">{error}</p>
          <Button type="button" variant="secondary" size="sm" className="self-start" onClick={() => void buildwarden.openSystemTerminalAtPath(cwd)}>
            Open system terminal here
          </Button>
        </div>
      )}
      <div ref={containerRef} className="min-h-0 min-w-0 flex-1 overflow-hidden p-1" />
    </div>
  );
};

const configureTerminalClipboard = (term: Terminal, isDisposed: () => boolean): void => {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") {
      return true;
    }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "c" && term.hasSelection()) {
      void writeClipboardText(term.getSelection());
      return false;
    }
    const pasteFromClipboard = (event.shiftKey && event.key === "Insert" && !mod) || (mod && event.key.toLowerCase() === "v");
    if (pasteFromClipboard) {
      void navigator.clipboard.readText()
        .then((text) => {
          if (text && !isDisposed()) {
            term.paste(text);
          }
        })
        .catch(() => undefined);
      return false;
    }
    return true;
  });
};

export const RunWorktreeTerminal = ({
  runId,
  sessionId: suppliedSessionId,
  cwd,
  disabled,
  uiActive = true,
  openLinksInApp = false,
  onOpenUrlInApp,
  className,
}: RunWorktreeTerminalProps) => {
  const buildwarden = useBuildWardenClient();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  // Run updates recreate the link callback. Keep link behavior current without tearing down
  // xterm, its focus/scrollback, or the in-flight PTY attachment on each streamed update.
  const linkOptionsRef = useLatestRef({ openLinksInApp, onOpenUrlInApp });
  const sessionId = suppliedSessionId ?? runWorktreeTerminalSessionId(runId);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (disabled || !cwd.trim()) {
      return;
    }

    const el = containerRef.current;
    if (!el) {
      return;
    }

    let cancelled = false;
    let ptyStarted = false;
    let startFailed = false;
    let startPromise: Promise<void> | null = null;
    let starting = false;
    let attached = false;
    let lastSequence = -1;
    let generation: number | undefined;
    const pending: Array<RunTerminalDataPayload | RunTerminalExitPayload> = [];
    setError(null);

    const term = new Terminal({
      cursorBlink: true,
      ...readTerminalFont(el),
      theme: readTerminalTheme(el),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const webLinks = new WebLinksAddon((_event, uri) => {
      const { openLinksInApp, onOpenUrlInApp } = linkOptionsRef.current;
      if (openLinksInApp && onOpenUrlInApp) {
        onOpenUrlInApp(uri);
        return;
      }
      void buildwarden.openExternalUrl(uri);
    });
    term.loadAddon(webLinks);
    term.open(el);
    termRef.current = term;
    fitRef.current = fit;

    let tornDown = false;
    let mountFrameId = 0;
    let resizeFrameId = 0;
    let lastSentCols = -1;
    let lastSentRows = -1;

    configureTerminalClipboard(term, () => cancelled || tornDown);

    const dataSub = term.onData((data) => {
      if (!ptyStarted) {
        return;
      }
      void buildwarden.runTerminalWrite({ sessionId, data });
    });

    const applyEvent = (payload: RunTerminalDataPayload | RunTerminalExitPayload) => {
      if (generation !== undefined && payload.generation !== generation) return;
      if ("exitCode" in payload) {
        ptyStarted = false;
        startFailed = true;
        term.write(`\r\n\x1b[33m[Shell exited with code ${String(payload.exitCode)}]\x1b[0m\r\n`);
      } else if (payload.sequence === undefined || payload.sequence > lastSequence) {
        term.write(payload.data);
        lastSequence = payload.sequence ?? lastSequence;
      }
    };
    const receiveEvent = (payload: RunTerminalDataPayload | RunTerminalExitPayload) => {
      if (cancelled || payload.sessionId !== sessionId) return;
      if (attached) applyEvent(payload);
      // Before attachment the host snapshot owns scrollback. Retain only events
      // that can race an in-flight snapshot, including its otherwise missing exit code.
      else if (starting && !startFailed) pending.push(payload);
    };
    const unsubData = buildwarden.onRunTerminalData(receiveEvent);
    const unsubExit = buildwarden.onRunTerminalExit(receiveEvent);

    const pushSize = (force = false) => {
      if (cancelled || tornDown) {
        return;
      }
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
      const dims = fit.proposeDimensions();
      const cols = Math.max(MIN_COLS, dims?.cols ?? 80);
      const rows = Math.max(MIN_ROWS, dims?.rows ?? 24);
      if (ptyStarted && (force || cols !== lastSentCols || rows !== lastSentRows)) {
        lastSentCols = cols;
        lastSentRows = rows;
        void buildwarden.runTerminalResize({ sessionId, cols, rows });
      }
    };

    // A new font changes the cell size: fit the grid to the panel again and tell the shell its new size.
    const themeObserver = observeTerminalThemeChanges(el, term, () => pushSize(true));
    let ro: ResizeObserver | null = null;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      if (mountFrameId) {
        cancelAnimationFrame(mountFrameId);
        mountFrameId = 0;
      }
      if (resizeFrameId) {
        cancelAnimationFrame(resizeFrameId);
        resizeFrameId = 0;
      }
      pending.length = 0;
      ro?.disconnect();
      themeObserver.disconnect();
      dataSub.dispose();
      unsubData();
      unsubExit();
      /** Keep PTY alive so switching runs and returning preserves the shell (see `killRunTerminalForRunId`). */
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };

    const ensurePtyStarted = async () => {
      if (cancelled || tornDown || ptyStarted || startPromise || startFailed) {
        return;
      }
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w < MIN_START_PX || h < MIN_START_PX) {
        return;
      }

      starting = true;
      startPromise = (async () => {
        pushSize();
        const result = await buildwarden.runTerminalStart({ sessionId, cwd });
        if (cancelled || tornDown) {
          return;
        }
        if (!result.ok) {
          startFailed = true;
          setError(result.error ?? "Could not start terminal.");
          teardown();
          return;
        }
        generation = result.generation;
        ptyStarted = result.status !== "exited";
        startFailed = !ptyStarted;
        if (result.scrollback) term.write(result.scrollback);
        lastSequence = result.sequence ?? -1;
        for (const payload of pending) applyEvent(payload);
        pending.length = 0;
        attached = true;
        if (!ptyStarted) term.writeln("\r\n[Shell exited. Use Restart to start a new shell.]");
        pushSize(true);
      })();

      try {
        await startPromise;
      } catch (error) {
        startFailed = true;
        teardown();
        if (!cancelled) setError(String(error));
      } finally {
        starting = false;
        startPromise = null;
      }
    };

    ro = new ResizeObserver(() => {
      void ensurePtyStarted();
      if (resizeFrameId) return;
      resizeFrameId = requestAnimationFrame(() => {
        resizeFrameId = 0;
        if (cancelled || tornDown) return;
        pushSize();
      });
    });
    ro.observe(el);

    mountFrameId = requestAnimationFrame(() => {
      mountFrameId = 0;
      if (cancelled || tornDown) return;
      pushSize();
      void ensurePtyStarted();
    });

    return () => {
      cancelled = true;
      teardown();
    };
  }, [buildwarden, runId, cwd, disabled, linkOptionsRef, sessionId]);

  /** After the panel becomes visible again, refit + focus (layout swaps break xterm). */
  useEffect(() => {
    if (!uiActive || disabled) {
      return;
    }
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) {
      return;
    }

    let active = true;
    let t0Nested = 0;
    const sid = sessionId;
    const pushSizeAndFocus = () => {
      if (!active || termRef.current !== term || fitRef.current !== fit) return;
      try {
        fit.fit();
        const dims = fit.proposeDimensions();
        const cols = Math.max(MIN_COLS, dims?.cols ?? 80);
        const rows = Math.max(MIN_ROWS, dims?.rows ?? 24);
        void buildwarden.runTerminalResize({ sessionId: sid, cols, rows });
        term.focus();
      } catch {
        /* ignore */
      }
    };

    const t0 = requestAnimationFrame(() => {
      pushSizeAndFocus();
      if (active) t0Nested = requestAnimationFrame(pushSizeAndFocus);
    });
    const t1 = window.setTimeout(pushSizeAndFocus, 80);

    return () => {
      active = false;
      cancelAnimationFrame(t0);
      if (t0Nested) cancelAnimationFrame(t0Nested);
      window.clearTimeout(t1);
    };
  }, [buildwarden, uiActive, disabled, sessionId]);

  return <TerminalSurface disabled={disabled} error={error} cwd={cwd} containerRef={containerRef} className={className} />;
};
